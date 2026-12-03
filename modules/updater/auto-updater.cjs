'use strict';
// Ed25519-signed incremental client auto-updater shared by Collector and Uploader.
// Never loads or executes unsigned code; enforces strict relative path whitelisting and atomic rollback.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');

const UPDATE_DOMAIN = 'yysls-client-update-v1';
const MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const ALLOWED_RESOURCE_DIRS = new Set(['app', 'modules', 'tools', 'config', 'scripts', 'evidence', 'package-generator', 'vendor']);
const FORBIDDEN_SUFFIXES = new Set(['.exe', '.dll', '.sys', '.sqlite', '.pcap', '.pcapng', '.yylogs', '.key', '.pem']);

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sha256FileSync(file) {
  return sha256(fs.readFileSync(file));
}

function parseSemver(v) {
  if (typeof v !== 'string') return null;
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v.trim());
  if (!m) return null;
  const nums = [Number(m[1]), Number(m[2]), Number(m[3])];
  return nums.every(n => Number.isSafeInteger(n) && n >= 0) ? nums : null;
}

function compareSemver(a, b) {
  const pa = parseSemver(a), pb = parseSemver(b);
  if (!pa || !pb) throw Error(`无效版本号: ${a} vs ${b}`);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

function isAllowedUpdatePath(relPath) {
  if (typeof relPath !== 'string' || !relPath || relPath.length > 240) return false;
  if (relPath.includes('\0') || relPath.includes('\\') || relPath.startsWith('/') || relPath.endsWith('/')) return false;
  const parts = relPath.split('/');
  if (parts.some(p => !p || p === '.' || p === '..')) return false;
  const baseName = parts[parts.length - 1];
  if (baseName.includes('.private.')) return false;
  const ext = path.posix.extname(baseName).toLowerCase();
  if (FORBIDDEN_SUFFIXES.has(ext)) return false;

  if (parts.length === 1) {
    return ext === '.txt';
  }
  if (parts[0] !== 'resources' || parts.length < 3) return false;
  const sub = parts[1];
  if (!ALLOWED_RESOURCE_DIRS.has(sub)) return false;
  if (parts.includes('node_modules') || parts.includes('runtime') || parts.includes('__pycache__')) return false;
  return true;
}

function safeResolveInside(rootDir, relPosix) {
  if (!isAllowedUpdatePath(relPosix)) throw Error('不允许的更新路径: ' + relPosix);
  const absRoot = path.resolve(rootDir);
  const target = path.resolve(absRoot, ...relPosix.split('/'));
  const rel = path.relative(absRoot, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw Error('更新路径越界: ' + relPosix);
  return target;
}

function signUpdatePayload(payloadObj, privateKeyPem) {
  const payload = typeof payloadObj === 'string' ? payloadObj : JSON.stringify(payloadObj);
  const message = Buffer.from(UPDATE_DOMAIN + '\n' + payload, 'utf8');
  const signature = crypto.sign(null, message, privateKeyPem).toString('base64');
  return {
    schemaVersion: 1,
    domain: UPDATE_DOMAIN,
    payload,
    signature,
  };
}

function verifyUpdateEnvelope(envelope, publicKeyPem) {
  if (!envelope || typeof envelope !== 'object' || envelope.schemaVersion !== 1 || envelope.domain !== UPDATE_DOMAIN) {
    throw Error('更新清单信封格式不受支持');
  }
  if (typeof envelope.payload !== 'string' || !envelope.payload.length || Buffer.byteLength(envelope.payload) > MAX_PAYLOAD_BYTES) {
    throw Error('更新清单大小超出安全上限');
  }
  if (typeof envelope.signature !== 'string' || !envelope.signature.length) {
    throw Error('更新清单缺少数字签名');
  }
  const message = Buffer.from(UPDATE_DOMAIN + '\n' + envelope.payload, 'utf8');
  const validSig = crypto.verify(null, message, publicKeyPem, Buffer.from(envelope.signature, 'base64'));
  if (!validSig) throw Error('更新清单数字签名校验失败');

  let manifest;
  try { manifest = JSON.parse(envelope.payload); } catch { throw Error('更新清单 JSON 无效'); }
  if (!manifest || typeof manifest !== 'object' || manifest.schemaVersion !== 1) throw Error('更新清单版本不支持');
  if (!parseSemver(manifest.version)) throw Error('更新清单目标版本号无效');
  if (typeof manifest.publishedAt !== 'string' || typeof manifest.title !== 'string' || !Array.isArray(manifest.notes)) {
    throw Error('更新清单说明字段无效');
  }
  if (!Array.isArray(manifest.files) || manifest.files.length < 5 || manifest.files.length > 2000) {
    throw Error('更新清单文件列表异常');
  }
  const seen = new Set();
  for (const f of manifest.files) {
    if (!f || typeof f !== 'object' || !isAllowedUpdatePath(f.path) || seen.has(f.path)) {
      throw Error('更新清单包含非法或重复路径: ' + (f && f.path));
    }
    seen.add(f.path);
    if (!Number.isSafeInteger(f.bytes) || f.bytes < 0 || f.bytes > MAX_FILE_BYTES || !/^[a-f0-9]{64}$/.test(f.sha256)) {
      throw Error('更新文件元数据无效: ' + f.path);
    }
    if (!Number.isSafeInteger(f.gzBytes) || f.gzBytes <= 0 || f.gzBytes > MAX_FILE_BYTES || !/^[a-f0-9]{64}$/.test(f.gzSha256)) {
      throw Error('更新压缩块元数据无效: ' + f.path);
    }
  }
  if (!seen.has('resources/app/package.json')) throw Error('更新清单缺少核心版本描述文件');

  const removed = manifest.removedPaths || [];
  if (!Array.isArray(removed) || removed.length > 500) throw Error('清理路径列表无效');
  for (const rp of removed) {
    if (!isAllowedUpdatePath(rp) || seen.has(rp)) throw Error('清理路径不合法: ' + rp);
  }
  if (manifest.requiredRuntimeFiles !== undefined) {
    if (!Array.isArray(manifest.requiredRuntimeFiles)) throw Error('运行库校验列表无效');
    for (const rf of manifest.requiredRuntimeFiles) {
      if (!rf || typeof rf.path !== 'string' || rf.path.includes('..') || !Number.isSafeInteger(rf.minBytes) || rf.minBytes < 0) {
        throw Error('运行库校验项无效');
      }
    }
  }
  return manifest;
}

function readInstalledVersionSync(productDir) {
  const pkgFile = path.join(productDir, 'resources/app/package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
  if (!parseSemver(pkg.version)) throw Error('本地版本号无效');
  return pkg.version;
}

function readChannelConfigSync(productDir, customChannelFile = null) {
  const file = customChannelFile || path.join(productDir, 'resources/config/update-channel.json');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function resolveInstallContext({ productDir, dataRoot } = {}) {
  let resolvedProduct = productDir;
  if (!resolvedProduct) {
    if (process.env.YYSLS_UPDATE_TEST_PRODUCT) {
      resolvedProduct = path.resolve(process.env.YYSLS_UPDATE_TEST_PRODUCT);
    } else {
      const exeDir = path.dirname(process.execPath);
      resolvedProduct = fs.existsSync(path.join(exeDir, 'resources/app/package.json'))
        ? exeDir
        : path.resolve(__dirname, '../../..');
    }
  }
  let realKey = path.resolve(resolvedProduct);
  try { realKey = fs.realpathSync(realKey); } catch {}
  const installId = sha256(Buffer.from(realKey.toLowerCase(), 'utf8')).slice(0, 16);
  const baseData = dataRoot || process.env.YYSLS_DATA_ROOT || path.join(process.env.APPDATA || '', 'YyslsLogs');
  const updatesRoot = path.join(baseData, 'updates', installId);
  return { productDir: path.resolve(resolvedProduct), dataRoot: path.resolve(baseData), installId, updatesRoot };
}

function atomicWriteJsonSync(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function registerProcessPid(updatesRoot, role, pid = process.pid) {
  try {
    atomicWriteJsonSync(path.join(updatesRoot, `${role}.pid`), {
      role,
      pid,
      exe: process.execPath,
      startedAt: new Date().toISOString(),
    });
  } catch {}
}

function unregisterProcessPid(updatesRoot, role, pid = process.pid) {
  try {
    const f = path.join(updatesRoot, `${role}.pid`);
    if (!fs.existsSync(f)) return;
    const cur = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (cur?.pid === pid) fs.rmSync(f, { force: true });
  } catch {}
}

function getActiveProcesses(updatesRoot, dataRoot, excludePids = []) {
  const excluded = new Set(excludePids.filter(n => Number.isSafeInteger(n)));
  const readRolePid = role => {
    try {
      const d = JSON.parse(fs.readFileSync(path.join(updatesRoot, `${role}.pid`), 'utf8'));
      return Number.isSafeInteger(d?.pid) && !excluded.has(d.pid) && isPidAlive(d.pid) ? d.pid : null;
    } catch { return null; }
  };
  let servicePid = null;
  let captureActive = false;
  try {
    const s = JSON.parse(fs.readFileSync(path.join(dataRoot, 'service.json'), 'utf8'));
    if (Number.isSafeInteger(s?.pid) && !excluded.has(s.pid) && isPidAlive(s.pid)) {
      servicePid = s.pid;
      captureActive = Boolean(s.captureActive);
    }
  } catch {}
  const collectorPid = readRolePid('collector');
  const uploaderPid = readRolePid('uploader');
  const pids = [...new Set([collectorPid, uploaderPid, servicePid].filter(Boolean))];
  return {
    collectorAlive: Boolean(collectorPid),
    uploaderAlive: Boolean(uploaderPid),
    serviceAlive: Boolean(servicePid),
    captureActive,
    collectorPid,
    uploaderPid,
    servicePid,
    pids,
  };
}

function checkRequiredRuntime(productDir, manifest) {
  for (const rf of manifest.requiredRuntimeFiles || []) {
    const p = path.resolve(productDir, ...rf.path.split('/'));
    if (!p.startsWith(path.resolve(productDir) + path.sep)) return false;
    try {
      const st = fs.statSync(p);
      if (!st.isFile() || st.size < rf.minBytes) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function computeLocalDiffSync(productDir, manifest) {
  const changed = [];
  for (const f of manifest.files) {
    const localFile = safeResolveInside(productDir, f.path);
    let matches = false;
    try {
      const st = fs.statSync(localFile);
      if (st.isFile() && st.size === f.bytes && sha256FileSync(localFile) === f.sha256) {
        matches = true;
      }
    } catch {}
    if (!matches) changed.push(f);
  }
  const removals = (manifest.removedPaths || []).filter(rp => {
    try { return fs.existsSync(safeResolveInside(productDir, rp)); } catch { return false; }
  });
  return { changed, removals };
}

function applyVerifiedStageSync({ productDir, updatesRoot, pending, customChannelFile = null }) {
  const currentVersion = readInstalledVersionSync(productDir);
  if (!pending || compareSemver(pending.targetVersion, currentVersion) <= 0) {
    try { fs.rmSync(path.join(updatesRoot, 'pending-ready.json'), { force: true }); } catch {}
    return { applied: false, reason: 'already-at-or-newer' };
  }
  const channel = readChannelConfigSync(productDir, customChannelFile);
  const stageDir = pending.stageDir;
  const envelope = JSON.parse(fs.readFileSync(path.join(stageDir, 'envelope.json'), 'utf8'));
  const manifest = verifyUpdateEnvelope(envelope, channel.publicKey);
  if (manifest.version !== pending.targetVersion) throw Error('暂存版本与签名清单不一致');
  if (!checkRequiredRuntime(productDir, manifest)) throw Error('当前目录缺少完整运行库，请下载完整安装包');

  // Verify every changed file is either already up-to-date in productDir or intact in stageDir/files
  const planWrite = [];
  for (const f of manifest.files) {
    const destFile = safeResolveInside(productDir, f.path);
    let alreadySame = false;
    try {
      const st = fs.statSync(destFile);
      if (st.isFile() && st.size === f.bytes && sha256FileSync(destFile) === f.sha256) alreadySame = true;
    } catch {}
    if (alreadySame) continue;
    const stagedFile = safeResolveInside(path.join(stageDir, 'files'), f.path);
    const data = fs.readFileSync(stagedFile);
    if (data.length !== f.bytes || sha256(data) !== f.sha256) {
      throw Error('暂存增量文件校验不匹配: ' + f.path);
    }
    if (f.path === 'resources/app/package.json') {
      const nextPkg = JSON.parse(data.toString('utf8'));
      if (nextPkg.version !== manifest.version) throw Error('目标 package.json 版本号不一致');
    }
    planWrite.push({ rel: f.path, destFile, data, bytes: f.bytes, sha256: f.sha256 });
  }

  const planRemove = [];
  for (const rp of manifest.removedPaths || []) {
    const destFile = safeResolveInside(productDir, rp);
    if (fs.existsSync(destFile)) planRemove.push({ rel: rp, destFile });
  }

  // Probe write permission in productDir before starting transaction
  const probeFile = path.join(productDir, `.yylogs-write-probe-${process.pid}.tmp`);
  fs.writeFileSync(probeFile, 'ok');
  fs.rmSync(probeFile, { force: true });

  // Prepare rollback backup
  const backupDir = path.join(updatesRoot, `backup-${currentVersion}-${Date.now()}`);
  fs.mkdirSync(backupDir, { recursive: true });
  const backupEntries = [];
  const snapshotTarget = (rel, destFile) => {
    if (fs.existsSync(destFile)) {
      const bFile = path.join(backupDir, 'files', ...rel.split('/'));
      fs.mkdirSync(path.dirname(bFile), { recursive: true });
      fs.copyFileSync(destFile, bFile);
      backupEntries.push({ rel, destFile, existed: true, bFile });
    } else {
      backupEntries.push({ rel, destFile, existed: false, bFile: null });
    }
  };
  for (const item of planWrite) snapshotTarget(item.rel, item.destFile);
  for (const item of planRemove) snapshotTarget(item.rel, item.destFile);

  const buildManifestPath = path.join(productDir, 'build-manifest.json');
  const buildManifestBackup = path.join(backupDir, 'build-manifest.json');
  const hadBuildManifest = fs.existsSync(buildManifestPath);
  if (hadBuildManifest) fs.copyFileSync(buildManifestPath, buildManifestBackup);

  try {
    for (const item of planWrite) {
      fs.mkdirSync(path.dirname(item.destFile), { recursive: true });
      const tmp = `${item.destFile}.upd-${process.pid}.tmp`;
      fs.writeFileSync(tmp, item.data);
      fs.renameSync(tmp, item.destFile);
    }
    for (const item of planRemove) {
      fs.rmSync(item.destFile, { force: true });
    }
    if (hadBuildManifest) {
      try {
        const bm = JSON.parse(fs.readFileSync(buildManifestPath, 'utf8'));
        const byPath = new Map((bm.files || []).map(x => [x.path, x]));
        for (const f of manifest.files) byPath.set(f.path, { path: f.path, bytes: f.bytes, sha256: f.sha256 });
        for (const rp of manifest.removedPaths || []) byPath.delete(rp);
        bm.version = manifest.version;
        bm.releaseLabel = `${manifest.version}-public`;
        bm.files = [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
        atomicWriteJsonSync(buildManifestPath, bm);
      } catch {}
    }
  } catch (err) {
    // Full atomic rollback
    for (const b of backupEntries.reverse()) {
      try {
        if (b.existed) {
          fs.mkdirSync(path.dirname(b.destFile), { recursive: true });
          fs.copyFileSync(b.bFile, b.destFile);
        } else {
          fs.rmSync(b.destFile, { force: true });
        }
      } catch {}
    }
    if (hadBuildManifest) {
      try { fs.copyFileSync(buildManifestBackup, buildManifestPath); } catch {}
    }
    throw err;
  }

  // Cleanup staged files and prune older backups (keep only the latest 1 backup)
  try { fs.rmSync(path.join(updatesRoot, 'pending-ready.json'), { force: true }); } catch {}
  try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch {}
  try {
    const backups = fs.readdirSync(updatesRoot)
      .filter(n => n.startsWith('backup-'))
      .sort()
      .reverse();
    for (const oldB of backups.slice(1)) {
      fs.rmSync(path.join(updatesRoot, oldB), { recursive: true, force: true });
    }
  } catch {}

  const appliedRecord = {
    fromVersion: currentVersion,
    version: manifest.version,
    changedFiles: planWrite.length,
    removedFiles: planRemove.length,
    appliedAt: new Date().toISOString(),
  };
  atomicWriteJsonSync(path.join(updatesRoot, 'last-applied.json'), appliedRecord);
  return { applied: true, ...appliedRecord };
}

function tryApplyPendingUpdateOnBoot({ role, dataRoot, productDir, customChannelFile = null, respawn = true } = {}) {
  if (process.env.YYSLS_BOOT_UPDATED === '1') return { applied: false, reason: 'just-respawned' };
  try {
    const ctx = resolveInstallContext({ productDir, dataRoot });
    const pendingFile = path.join(ctx.updatesRoot, 'pending-ready.json');
    if (!fs.existsSync(pendingFile)) return { applied: false, reason: 'none' };
    const pending = JSON.parse(fs.readFileSync(pendingFile, 'utf8'));
    const active = getActiveProcesses(ctx.updatesRoot, ctx.dataRoot, [process.pid]);
    if (active.pids.length > 0) {
      return { applied: false, reason: 'sibling-active', active };
    }
    const res = applyVerifiedStageSync({
      productDir: ctx.productDir,
      updatesRoot: ctx.updatesRoot,
      pending,
      customChannelFile,
    });
    if (!res.applied) return res;
    if (!respawn) return { applied: true, respawned: false, role, ...res };

    // Respawn fresh process so Electron loads updated resources/app/package.json and clean require cache
    const env = { ...process.env, YYSLS_BOOT_UPDATED: '1' };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(process.execPath, process.argv.slice(1), {
      cwd: process.cwd(),
      env,
      detached: true,
      windowsHide: false,
      stdio: 'ignore',
    });
    child.unref();
    return { applied: true, respawned: true, role, ...res };
  } catch (err) {
    return { applied: false, reason: 'error', error: err.message };
  }
}

async function fetchBoundedBuffer(url, maxBytes, fetchImpl = fetch, timeoutMs = 30000) {
  const res = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw Object.assign(Error(`更新请求返回 HTTP ${res.status}`), { status: res.status });
  const chunks = [];
  let total = 0;
  for await (const chunk of res.body) {
    total += chunk.length;
    if (total > maxBytes) throw Error('下载分块超过安全上限');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

class AutoUpdateController {
  constructor({ role, productDir, dataRoot, customChannelFile = null, fetchImpl = fetch, allowHttpTest = false } = {}) {
    this.role = role;
    this.ctx = resolveInstallContext({ productDir, dataRoot });
    this.customChannelFile = customChannelFile;
    this.fetchImpl = fetchImpl;
    this.allowHttpTest = allowHttpTest;
    this.listeners = new Set();
    this.busy = false;
    this.timer = null;
    this.currentVersion = readInstalledVersionSync(this.ctx.productDir);
    this.state = {
      status: 'idle',
      currentVersion: this.currentVersion,
      targetVersion: null,
      changedFiles: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      title: '',
      notes: [],
      fullDownloadUrl: null,
      error: null,
    };
    this._restoreExistingReadyState();
  }

  _restoreExistingReadyState() {
    try {
      const pf = path.join(this.ctx.updatesRoot, 'pending-ready.json');
      if (!fs.existsSync(pf)) return;
      const pending = JSON.parse(fs.readFileSync(pf, 'utf8'));
      if (compareSemver(pending.targetVersion, this.currentVersion) > 0 && fs.existsSync(path.join(pending.stageDir || '', 'envelope.json'))) {
        this.state = {
          status: 'ready',
          currentVersion: this.currentVersion,
          targetVersion: pending.targetVersion,
          changedFiles: pending.changedFiles || 0,
          downloadedBytes: pending.downloadedBytes || 0,
          totalBytes: pending.downloadedBytes || 0,
          title: pending.title || '',
          notes: Array.isArray(pending.notes) ? pending.notes : [],
          publishedAt: pending.publishedAt || '',
          fullDownloadUrl: pending.fullDownloadUrl || null,
          error: null,
        };
      } else {
        fs.rmSync(pf, { force: true });
      }
    } catch {}
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  _emit(patch) {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) {
      try { fn(this.snapshot()); } catch {}
    }
  }

  snapshot() {
    return { ...this.state };
  }

  startBackgroundSchedule(initialDelayMs = 3500) {
    const channel = readChannelConfigSync(this.ctx.productDir, this.customChannelFile);
    const interval = Math.max(60000, Number(channel.checkIntervalMs) || 1800000);
    const bootTimer = setTimeout(() => { void this.checkAndStage().catch(() => {}); }, initialDelayMs);
    bootTimer.unref?.();
    this.timer = setInterval(() => { void this.checkAndStage().catch(() => {}); }, interval);
    this.timer.unref?.();
  }

  stopSchedule() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async checkAndStage() {
    if (this.busy) return this.snapshot();
    this.busy = true;
    try {
      const channel = readChannelConfigSync(this.ctx.productDir, this.customChannelFile);
      const mUrl = new URL(channel.manifestUrl);
      const bUrl = new URL(channel.blobsBaseUrl);
      if (!this.allowHttpTest && (mUrl.protocol !== 'https:' || bUrl.protocol !== 'https:')) {
        throw Error('更新通道必须使用 HTTPS');
      }
      if (this.state.status !== 'ready') {
        this._emit({ status: 'checking', error: null });
      }
      let envBuf;
      try {
        envBuf = await fetchBoundedBuffer(mUrl.href, MAX_PAYLOAD_BYTES + 16384, this.fetchImpl, 15000);
      } catch (err) {
        if (err.status === 404) {
          this._emit({ status: 'up-to-date', error: null });
          return this.snapshot();
        }
        throw err;
      }
      const envelope = JSON.parse(envBuf.toString('utf8'));
      const manifest = verifyUpdateEnvelope(envelope, channel.publicKey);
      this.currentVersion = readInstalledVersionSync(this.ctx.productDir);

      if (compareSemver(manifest.version, this.currentVersion) <= 0) {
        try { fs.rmSync(path.join(this.ctx.updatesRoot, 'pending-ready.json'), { force: true }); } catch {}
        this._emit({
          status: 'up-to-date',
          currentVersion: this.currentVersion,
          targetVersion: manifest.version,
          error: null,
        });
        return this.snapshot();
      }

      if (!checkRequiredRuntime(this.ctx.productDir, manifest)) {
        this._emit({
          status: 'manual-full-required',
          targetVersion: manifest.version,
          title: manifest.title,
          notes: manifest.notes,
          fullDownloadUrl: manifest.fullDownloadUrl || 'https://yylogs.dreemurr.net/',
          error: null,
        });
        return this.snapshot();
      }

      // If already staged for this exact version, verify envelope matches and skip re-downloading
      if (this.state.status === 'ready' && this.state.targetVersion === manifest.version) {
        return this.snapshot();
      }

      const { changed, removals } = computeLocalDiffSync(this.ctx.productDir, manifest);
      const stageDir = path.join(this.ctx.updatesRoot, `staging-${manifest.version}`);
      fs.mkdirSync(path.join(stageDir, 'files'), { recursive: true });

      const totalGzBytes = changed.reduce((n, f) => n + f.gzBytes, 0);
      let downloadedBytes = 0;
      this._emit({
        status: 'downloading',
        targetVersion: manifest.version,
        changedFiles: changed.length + removals.length,
        downloadedBytes: 0,
        totalBytes: totalGzBytes,
        title: manifest.title,
        notes: manifest.notes,
        fullDownloadUrl: manifest.fullDownloadUrl || null,
        error: null,
      });

      let cursor = 0;
      const workerCount = Math.min(4, Math.max(1, changed.length));
      const workers = Array.from({ length: workerCount }, async () => {
        while (true) {
          const idx = cursor++;
          if (idx >= changed.length) break;
          const f = changed[idx];
          const destStaged = safeResolveInside(path.join(stageDir, 'files'), f.path);
          let cachedOk = false;
          try {
            const st = fs.statSync(destStaged);
            if (st.isFile() && st.size === f.bytes && sha256FileSync(destStaged) === f.sha256) {
              cachedOk = true;
            }
          } catch {}
          if (!cachedOk) {
            const blobHref = new URL(f.gzSha256 + '.gz', bUrl).href;
            let lastErr = null;
            let raw = null;
            for (let attempt = 0; attempt < 3; attempt++) {
              try {
                const gzBuf = await fetchBoundedBuffer(blobHref, f.gzBytes, this.fetchImpl, 30000);
                if (gzBuf.length !== f.gzBytes || sha256(gzBuf) !== f.gzSha256) {
                  throw Error('增量分块压缩摘要不匹配: ' + f.path);
                }
                const unzipped = zlib.gunzipSync(gzBuf, { maxOutputLength: f.bytes });
                if (unzipped.length !== f.bytes || sha256(unzipped) !== f.sha256) {
                  throw Error('增量分块解压摘要不匹配: ' + f.path);
                }
                raw = unzipped;
                break;
              } catch (e) {
                lastErr = e;
              }
            }
            if (!raw) throw lastErr || Error('下载增量分块失败: ' + f.path);
            fs.mkdirSync(path.dirname(destStaged), { recursive: true });
            const tmp = `${destStaged}.${process.pid}.${idx}.tmp`;
            fs.writeFileSync(tmp, raw);
            fs.renameSync(tmp, destStaged);
          }
          downloadedBytes += f.gzBytes;
          this._emit({ downloadedBytes });
        }
      });
      await Promise.all(workers);

      atomicWriteJsonSync(path.join(stageDir, 'envelope.json'), envelope);
      const pendingDoc = {
        schemaVersion: 1,
        targetVersion: manifest.version,
        fromVersion: this.currentVersion,
        productDir: this.ctx.productDir,
        stageDir,
        changedFiles: changed.length + removals.length,
        downloadedBytes: totalGzBytes,
        title: manifest.title,
        notes: manifest.notes,
        publishedAt: manifest.publishedAt,
        fullDownloadUrl: manifest.fullDownloadUrl || null,
        stagedAt: new Date().toISOString(),
      };
      atomicWriteJsonSync(path.join(this.ctx.updatesRoot, 'pending-ready.json'), pendingDoc);
      this._emit({
        status: 'ready',
        targetVersion: manifest.version,
        changedFiles: pendingDoc.changedFiles,
        downloadedBytes: totalGzBytes,
        totalBytes: totalGzBytes,
        title: manifest.title,
        notes: manifest.notes,
        publishedAt: manifest.publishedAt,
        error: null,
      });
      return this.snapshot();
    } catch (err) {
      if (this.state.status !== 'ready') {
        this._emit({ status: 'error', error: err.message });
      }
      throw err;
    } finally {
      this.busy = false;
    }
  }

  getActiveSiblings(excludePids = [process.pid]) {
    return getActiveProcesses(this.ctx.updatesRoot, this.ctx.dataRoot, excludePids);
  }

  launchDetachedApplyAndRestart({ waitPids = [process.pid], relaunchExe = process.execPath, relaunchArgs = [] } = {}) {
    const pendingFile = path.join(this.ctx.updatesRoot, 'pending-ready.json');
    if (!fs.existsSync(pendingFile)) throw Error('尚未准备好可安装的更新包');
    const runnerDir = path.join(this.ctx.updatesRoot, `runner-${Date.now()}-${process.pid}`);
    fs.mkdirSync(runnerDir, { recursive: true });
    fs.copyFileSync(__filename, path.join(runnerDir, 'auto-updater.cjs'));
    const applySrc = path.join(this.ctx.productDir, 'resources/tools/apply-auto-update.cjs');
    fs.copyFileSync(applySrc, path.join(runnerDir, 'apply-auto-update.cjs'));

    const jobFile = path.join(runnerDir, 'job.json');
    atomicWriteJsonSync(jobFile, {
      productDir: this.ctx.productDir,
      dataRoot: this.ctx.dataRoot,
      updatesRoot: this.ctx.updatesRoot,
      customChannelFile: this.customChannelFile,
      waitPids: [...new Set(waitPids.filter(n => Number.isSafeInteger(n) && n > 0))],
      relaunchExe,
      relaunchArgs,
    });

    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
    delete env.NODE_OPTIONS;
    const child = spawn(process.execPath, [path.join(runnerDir, 'apply-auto-update.cjs'), jobFile], {
      cwd: runnerDir,
      env,
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
    });
    child.unref();
    return { launched: true, runnerDir };
  }
}

module.exports = {
  UPDATE_DOMAIN,
  parseSemver,
  compareSemver,
  isAllowedUpdatePath,
  safeResolveInside,
  signUpdatePayload,
  verifyUpdateEnvelope,
  readInstalledVersionSync,
  resolveInstallContext,
  registerProcessPid,
  unregisterProcessPid,
  getActiveProcesses,
  computeLocalDiffSync,
  applyVerifiedStageSync,
  tryApplyPendingUpdateOnBoot,
  AutoUpdateController,
};
