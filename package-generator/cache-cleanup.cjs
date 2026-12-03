'use strict';
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_SETTINGS = {
  schemaVersion: 1,
  localPreparse: false,
  uploadPreparse: false,
  autoCleanPackages: false,
  autoCleanSessions: false,
};

function settingsPath(userDataDir) {
  return path.join(userDataDir, 'uploader-settings.json');
}

function lineagePath(userDataDir) {
  return path.join(userDataDir, 'package-lineage.json');
}

function writeAtomicJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function readUploaderSettings(userDataDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(settingsPath(userDataDir), 'utf8'));
    if (raw?.schemaVersion !== 1) return { ...DEFAULT_SETTINGS };
    return {
      schemaVersion: 1,
      localPreparse: Boolean(raw.localPreparse),
      uploadPreparse: Boolean(raw.uploadPreparse),
      autoCleanPackages: Boolean(raw.autoCleanPackages),
      autoCleanSessions: Boolean(raw.autoCleanSessions),
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveUploaderSettings(userDataDir, patch) {
  const cur = readUploaderSettings(userDataDir);
  const next = {
    schemaVersion: 1,
    localPreparse: patch?.localPreparse !== undefined ? Boolean(patch.localPreparse) : cur.localPreparse,
    uploadPreparse: patch?.uploadPreparse !== undefined ? Boolean(patch.uploadPreparse) : cur.uploadPreparse,
    autoCleanPackages: patch?.autoCleanPackages !== undefined ? Boolean(patch.autoCleanPackages) : cur.autoCleanPackages,
    autoCleanSessions: patch?.autoCleanSessions !== undefined ? Boolean(patch.autoCleanSessions) : cur.autoCleanSessions,
  };
  if (!next.autoCleanPackages) next.autoCleanSessions = false;
  writeAtomicJson(settingsPath(userDataDir), next);
  return next;
}

function normalizeKey(file) {
  return path.resolve(file).toLowerCase();
}

function readLineageStore(userDataDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(lineagePath(userDataDir), 'utf8'));
    if (raw?.schemaVersion !== 1 || !raw.entries || typeof raw.entries !== 'object') return {};
    return raw.entries;
  } catch {
    return {};
  }
}

function recordPackageLineage(userDataDir, pkgFile, meta) {
  try {
    const st = fs.statSync(pkgFile);
    const entries = readLineageStore(userDataDir);
    const keys = Object.keys(entries);
    if (keys.length > 500) {
      for (const k of keys.slice(0, keys.length - 400)) delete entries[k];
    }
    entries[normalizeKey(pkgFile)] = {
      sessionId: meta.sessionId,
      sessionDir: path.resolve(meta.sessionDir),
      originalCapture: path.resolve(meta.originalCapture),
      fullSession: Boolean(meta.fullSession),
      size: st.size,
      mtimeMs: st.mtimeMs,
      recordedAt: Date.now(),
    };
    writeAtomicJson(lineagePath(userDataDir), { schemaVersion: 1, entries });
  } catch {}
}

function lookupPackageLineage(userDataDir, pkgFile) {
  try {
    const st = fs.lstatSync(pkgFile);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    const entry = readLineageStore(userDataDir)[normalizeKey(pkgFile)];
    if (!entry) return null;
    if (entry.size !== st.size || Math.abs(entry.mtimeMs - st.mtimeMs) > 2) return null;
    return entry;
  } catch {
    return null;
  }
}

function removePackageLineage(userDataDir, pkgFile) {
  try {
    const entries = readLineageStore(userDataDir);
    const k = normalizeKey(pkgFile);
    if (Object.hasOwn(entries, k)) {
      delete entries[k];
      writeAtomicJson(lineagePath(userDataDir), { schemaVersion: 1, entries });
    }
  } catch {}
}

function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function isSubPath(parentDir, childPath) {
  const p = path.resolve(parentDir).toLowerCase();
  const c = path.resolve(childPath).toLowerCase();
  return c === p || c.startsWith(p + path.sep);
}

function isSessionActiveInCollector(dataHome, sessionDir, originalCapture) {
  if (!sessionDir || !originalCapture) return true;
  if (!fs.existsSync(path.join(originalCapture, 'completion.json'))) return true;
  try {
    const svcPath = path.join(dataHome, 'service.json');
    if (fs.existsSync(svcPath)) {
      const svc = JSON.parse(fs.readFileSync(svcPath, 'utf8'));
      if (isProcessAlive(svc?.pid)) {
        if (typeof svc.latestPath === 'string' && svc.latestPath && isSubPath(sessionDir, svc.latestPath)) {
          return true;
        }
      }
    }
  } catch {
    return true;
  }
  return false;
}

function safeDeletePackageFile(file) {
  const resolved = path.resolve(file);
  if (!resolved.toLowerCase().endsWith('.yylogs')) return false;
  if (!fs.existsSync(resolved)) return false;
  const st = fs.lstatSync(resolved);
  if (!st.isFile() || st.isSymbolicLink()) return false;
  fs.unlinkSync(resolved);
  return true;
}

function hasSymlinkInside(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isSymbolicLink()) return true;
    if (e.isDirectory() && hasSymlinkInside(path.join(dir, e.name))) return true;
  }
  return false;
}

function safeDeleteSessionDir(sessionDir, roots) {
  const resolved = path.resolve(sessionDir);
  if (!fs.existsSync(resolved)) return false;
  const st = fs.lstatSync(resolved);
  if (!st.isDirectory() || st.isSymbolicLink()) return false;
  const parentNorm = path.dirname(resolved).toLowerCase();
  const validRoot = (roots || []).some(r => path.resolve(r).toLowerCase() === parentNorm);
  if (!validRoot) return false;
  if (!fs.existsSync(path.join(resolved, 'capture'))) return false;
  if (hasSymlinkInside(resolved)) return false;
  fs.rmSync(resolved, { recursive: true, force: false });
  return true;
}

function cleanupAfterCompletedUpload({ file, partialPackageOverride = false, userDataDir, dataHome, roots, settings }) {
  const outcome = { packageDeleted: false, sessionDeleted: false, note: null };
  if (!settings?.autoCleanPackages) return outcome;
  const lineage = lookupPackageLineage(userDataDir, file);
  if (partialPackageOverride) {
    outcome.note = '仅上传部分场次，已保留原完整包与本地记录';
    return outcome;
  }
  try {
    outcome.packageDeleted = safeDeletePackageFile(file);
    if (outcome.packageDeleted) removePackageLineage(userDataDir, file);
  } catch (err) {
    outcome.note = '删除本地上传包失败：' + err.message;
    return outcome;
  }

  if (settings.autoCleanSessions && lineage?.sessionDir) {
    if (!lineage.fullSession) {
      outcome.note = '已清理上传包；因生成时仅勾选部分场次，保留原始会话';
      return outcome;
    }
    if (isSessionActiveInCollector(dataHome, lineage.sessionDir, lineage.originalCapture)) {
      outcome.note = '已清理上传包；原始会话仍在采集或未结束，已自动保护';
      return outcome;
    }
    try {
      outcome.sessionDeleted = safeDeleteSessionDir(lineage.sessionDir, roots);
      outcome.note = outcome.sessionDeleted ? '已自动清理本地上传包与对应原始会话' : '已自动清理本地上传包';
    } catch (err) {
      outcome.note = '已清理上传包；清理原始会话失败：' + err.message;
    }
  } else if (outcome.packageDeleted) {
    outcome.note = '已自动清理本地上传包缓存';
  }
  return outcome;
}

module.exports = {
  readUploaderSettings,
  saveUploaderSettings,
  recordPackageLineage,
  lookupPackageLineage,
  isSessionActiveInCollector,
  cleanupAfterCompletedUpload,
};
