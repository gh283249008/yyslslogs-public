'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { createGzip, createGunzip, gunzipSync } = require('node:zlib');
const formatLimits = require('../../config/upload-format.json');
const schemas = require('../../config/schema-profiles.json');
const { resolveEncounterDisplayIdentity } = require('../domain/encounter-display-name.cjs');
const { battleDifficulty, difficultyName } = require('../domain/encounter-difficulty.cjs');
const { createUploadPackage } = require('./upload-package.cjs');
const { findBattleCapture, canRecover } = require('./recover-statistics.cjs');
const { requiresSchemaRepair, replayCapture } = require('./repair-capture.cjs');

const DUNGEON_COMPLETED_NEEDLE = Buffer.from('dungeon-completed', 'utf8');
const ESCAPE_U = Buffer.from('\\u', 'utf8');

let cachedEncounters = null;
function loadBuiltinEncounters() {
  if (cachedEncounters) return cachedEncounters;
  try {
    const scoped = require('../../evidence/p1/encounter-retest/scoped-catalog.json');
    cachedEncounters = Array.isArray(scoped?.encounters) ? scoped.encounters : [];
  } catch {
    cachedEncounters = [];
  }
  return cachedEncounters;
}
const validPresets = new Set(Object.values(schemas.profiles || {}).map(p => p.count));

function resolveBattleName(battle) {
  const ctx = battle?.clock?.identityContext ?? null;
  const npcNo = battle?.clock?.npcNo ?? battle?.statistics?.npcNo ?? null;
  const gameData = battle?.source?.gameData;
  let identity = null;
  if (ctx && validPresets.has(ctx.preset)) {
    const display = resolveEncounterDisplayIdentity(ctx, npcNo, gameData);
    if (display) identity = { name: display.bossName || display.name, difficulty: display.difficulty || null };
  }
  const diff = battleDifficulty(battle, identity);
  return {
    name: difficultyName(identity?.name ?? (npcNo != null ? `未命名首领 · npcNo ${npcNo}` : '未命名首领'), diff),
    difficultyMode: diff?.mode === 'challenge' ? 'challenge' : 'normal',
  };
}

function computeOutcomes(battles, outcomeEvents) {
  const map = new Map();
  for (const battle of battles) {
    const ctx = battle.clock?.identityContext;
    const start = Date.parse(battle.clock?.startObservedAt);
    const next = Math.min(
      ...battles
        .filter(b => b.clock?.spaceHash === battle.clock?.spaceHash && Date.parse(b.clock?.startObservedAt) > start)
        .map(b => Date.parse(b.clock.startObservedAt))
    );
    const completion = outcomeEvents.find(e =>
      e.source?.sessionId === battle.source?.sessionId &&
      e.spaceHash === battle.clock?.spaceHash &&
      e.identityContext?.dungeonSid === ctx?.dungeonSid &&
      e.identityContext?.dungeonGameId === ctx?.dungeonGameId &&
      Date.parse(e.observedAt) >= start &&
      Date.parse(e.observedAt) < next
    );
    if (completion) {
      map.set(battle.id, {
        outcome: { result: 'kill', basis: 'server-dungeon-completed', observedAt: completion.observedAt, transportRecordOrdinal: completion.transportRecordOrdinal },
        completionEvent: completion,
      });
    } else {
      map.set(battle.id, {
        outcome: { result: 'wipe', basis: 'no-kill-evidence-binary-policy' },
        completionEvent: null,
      });
    }
  }
  return map;
}

async function scanJsonlStream(input, visit, { rawIncludes = null, recoverTail = false, fileLabel = '', warnings = null } = {}) {
  const needle = rawIncludes ? Buffer.from(rawIncludes, 'utf8') : null;
  const maxLine = /(?:^|[/\\])parsed[/\\]fights[/\\][1-9]\d{0,3}\.jsonl(?:\.gz)?$/.test(fileLabel)
    ? Math.min(formatLimits.jsonBytes, Math.max(formatLimits.jsonlLineBytes, 32 * 1024 * 1024))
    : formatLimits.jsonlLineBytes;
  const carryChunks = [];
  let carryBytes = 0;
  let stopped = false;
  const handleLine = async (buf, start, end, isTail = false) => {
    let s = start, e = end;
    while (s < e && buf[s] <= 32) s++;
    while (e > s && buf[e - 1] <= 32) e--;
    if (s >= e) return true;
    if (e - s > maxLine) {
      if (isTail && recoverTail) {
        warnings?.push({ file: fileLabel, discardedIncompleteTailBytes: e - s });
        return true;
      }
      throw Error('日志单行过大：' + fileLabel);
    }
    if (needle) {
      const sub = buf.subarray(s, e);
      if (!sub.includes(needle) && !sub.includes(ESCAPE_U)) return true;
    }
    const text = buf.toString('utf8', s, e);
    let row;
    try {
      row = JSON.parse(text);
    } catch (err) {
      if (isTail && recoverTail) {
        warnings?.push({ file: fileLabel, discardedIncompleteTailBytes: e - start });
        return true;
      }
      throw Error('记录中段损坏：' + fileLabel + ' ' + err.message);
    }
    const res = visit(row, text);
    const out = res && typeof res.then === 'function' ? await res : res;
    return out !== false;
  };
  try {
    for await (const chunk of input) {
      let start = 0;
      if (carryBytes > 0) {
        const nl = chunk.indexOf(10);
        if (nl < 0) {
          carryBytes += chunk.length;
          if (carryBytes > maxLine + 16) throw Error('日志单行过大：' + fileLabel);
          carryChunks.push(chunk);
          continue;
        }
        if (nl > 0) {
          carryChunks.push(chunk.subarray(0, nl));
          carryBytes += nl;
        }
        const full = carryChunks.length === 1 ? carryChunks[0] : Buffer.concat(carryChunks, carryBytes);
        carryChunks.length = 0;
        carryBytes = 0;
        let end = full.length;
        if (end > 0 && full[end - 1] === 13) end--;
        if (!(await handleLine(full, 0, end, false))) { stopped = true; break; }
        start = nl + 1;
      }
      while (start < chunk.length) {
        const nl = chunk.indexOf(10, start);
        if (nl < 0) {
          const rem = chunk.subarray(start);
          if (rem.length > maxLine + 16) throw Error('日志单行过大：' + fileLabel);
          carryChunks.push(rem);
          carryBytes = rem.length;
          break;
        }
        let end = nl;
        if (end > start && chunk[end - 1] === 13) end--;
        if (!(await handleLine(chunk, start, end, false))) { stopped = true; break; }
        start = nl + 1;
      }
      if (stopped) break;
    }
    if (!stopped && carryBytes > 0) {
      const full = carryChunks.length === 1 ? carryChunks[0] : Buffer.concat(carryChunks, carryBytes);
      carryChunks.length = 0;
      carryBytes = 0;
      let end = full.length;
      if (end > 0 && full[end - 1] === 13) end--;
      await handleLine(full, 0, end, true);
    }
  } finally {
    input.destroy();
  }
}

async function openPackageIndex(file) {
  const { analysisFile, parsedAnalysisFile, PARSED_MODE, assertMemberSizes } = await import('../contracts/import-format.mjs');
  const h = await fs.promises.open(file, 'r');
  try {
    const stat = await h.stat();
    const prefix = Buffer.alloc(12);
    await h.read(prefix, 0, 12, 0);
    if (prefix.subarray(0, 8).toString() !== 'YYLOGS1\n') throw Error('不是有效的 yylogs 压缩包');
    const length = prefix.readUInt32LE(8);
    if (length === 0 || length > formatLimits.manifestBytes || 12 + length > stat.size) throw Error('压缩包清单无效');
    const header = Buffer.alloc(length);
    await h.read(header, 0, length, 12);
    const m = JSON.parse(header.toString('utf8'));
    const isParsed = m.mode === PARSED_MODE;
    if (m.format !== 'yysls-upload' || m.version !== 1 || (m.mode !== undefined && !isParsed) || !Array.isArray(m.files) || !m.files.length || m.files.length > formatLimits.fileCount) {
      throw Error('压缩包版本无效');
    }
    const payloadOffset = 12 + length;
    let cursor = payloadOffset;
    const byPath = new Map();
    for (const f of m.files) {
      const validPath = isParsed ? parsedAnalysisFile(f.path) : analysisFile(f.path);
      if (!f || typeof f.path !== 'string' || !validPath || byPath.has(f.path.toLowerCase()) || f.encoding !== 'gzip' || !/^[a-f0-9]{64}$/.test(f.sha256)) {
        throw Error('压缩包文件清单无效');
      }
      assertMemberSizes(f, formatLimits);
      byPath.set(f.path, { ...f, offset: cursor });
      cursor += f.size;
    }
    if (!byPath.has('battles/index.jsonl') || cursor !== stat.size) throw Error('压缩包不完整');
    return { file, stat, manifest: m, mode: m.mode || 'raw-v1', payloadOffset, byPath };
  } finally {
    await h.close();
  }
}

async function openSourceReader(source, { recoverTail = false, warnings = [] } = {}) {
  if (typeof source === 'string' && source.toLowerCase().endsWith('.yylogs') && fs.statSync(source).isFile()) {
    const pkg = await openPackageIndex(source);
    return {
      kind: 'package',
      mode: pkg.mode,
      packageInfo: pkg,
      has(rel) { return pkg.byPath.has(rel); },
      listPaths() { return [...pkg.byPath.keys()]; },
      async readJson(rel, fallback = null) {
        const entry = pkg.byPath.get(rel);
        if (!entry) return fallback;
        const h = await fs.promises.open(pkg.file, 'r');
        try {
          const compressed = Buffer.alloc(entry.size);
          let done = 0;
          while (done < entry.size) {
            const r = await h.read(compressed, done, entry.size - done, entry.offset + done);
            if (!r.bytesRead) throw Error('压缩包读取不完整');
            done += r.bytesRead;
          }
          const raw = gunzipSync(compressed, { maxOutputLength: Math.max(1024, entry.rawSize || formatLimits.jsonBytes) });
          return JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''));
        } finally {
          await h.close();
        }
      },
      async eachJsonl(rel, visit, opts = {}) {
        const entry = pkg.byPath.get(rel);
        if (!entry || entry.size === 0) return;
        const stream = fs.createReadStream(pkg.file, { start: entry.offset, end: entry.offset + entry.size - 1 }).pipe(createGunzip());
        await scanJsonlStream(stream, visit, { ...opts, recoverTail: false, fileLabel: rel, warnings });
      },
      rawCompressedSlice(rel) {
        return pkg.byPath.get(rel) || null;
      },
      assertUnchanged() {
        const now = fs.statSync(pkg.file);
        if (now.size !== pkg.stat.size || now.mtimeMs !== pkg.stat.mtimeMs) throw Error('压缩包发生变化，请重新选择');
      }
    };
  }

  const captureDir = path.resolve(typeof source === 'string' ? source : source.capture);
  const trackedStats = new Map();
  const resolveFile = rel => {
    for (const cand of [path.join(captureDir, rel), path.join(captureDir, rel + '.gz')]) {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand;
    }
    return null;
  };
  const pinStat = (rel, full) => {
    if (!trackedStats.has(full)) trackedStats.set(full, fs.statSync(full));
  };
  return {
    kind: 'capture',
    mode: 'raw-v1',
    captureDir,
    has(rel) { return resolveFile(rel) !== null; },
    listPaths() {
      const out = [];
      const walk = dir => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          if (e.isSymbolicLink()) continue;
          const p = path.join(dir, e.name);
          if (e.isDirectory()) walk(p);
          else out.push(path.relative(captureDir, p).replaceAll('\\', '/').replace(/\.gz$/, ''));
        }
      };
      if (fs.existsSync(captureDir)) walk(captureDir);
      return [...new Set(out)].sort();
    },
    async readJson(rel, fallback = null) {
      const full = resolveFile(rel);
      if (!full) return fallback;
      pinStat(rel, full);
      const raw = full.endsWith('.gz')
        ? gunzipSync(await fs.promises.readFile(full), { maxOutputLength: formatLimits.jsonBytes })
        : await fs.promises.readFile(full);
      if (raw.length > formatLimits.jsonBytes) throw Error('JSON文件过大：' + rel);
      try {
        return JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''));
      } catch {
        if (fallback !== null) return fallback;
        throw Error('元数据不完整：' + rel);
      }
    },
    async eachJsonl(rel, visit, opts = {}) {
      const full = resolveFile(rel);
      if (!full) return;
      pinStat(rel, full);
      const baseStream = fs.createReadStream(full);
      const stream = full.endsWith('.gz') ? baseStream.pipe(createGunzip()) : baseStream;
      await scanJsonlStream(stream, visit, { ...opts, recoverTail: !full.endsWith('.gz') && recoverTail, fileLabel: rel, warnings });
    },
    assertUnchanged() {
      for (const [full, before] of trackedStats) {
        const after = fs.statSync(full);
        if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
          throw Error('记录仍在变化，请停止采集后重试。');
        }
      }
    }
  };
}

function summarizeBattle(battle, pathKey, idx, outcomeInfo) {
  const { name, difficultyMode } = resolveBattleName(battle);
  const startMs = Date.parse(battle.clock?.startObservedAt);
  const endMs = Date.parse(battle.clock?.endObservedAt || battle.statistics?.observedAt);
  const serverSec = battle.statistics?.timeCostSeconds > 0 ? battle.statistics.timeCostSeconds : null;
  const receptionSec = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs ? (endMs - startMs) / 1000 : 0;
  const durationSec = serverSec ?? receptionSec;
  const players = Array.isArray(battle.statistics?.actors) ? battle.statistics.actors.length : 0;
  const startClock = Number.isFinite(startMs) ? new Date(startMs).toLocaleTimeString('zh-CN', { hour12: false }) : '--:--:--';
  return {
    index: idx + 1,
    id: battle.id,
    path: pathKey,
    name,
    difficultyMode,
    outcome: outcomeInfo?.outcome?.result === 'kill' ? 'kill' : 'wipe',
    durationSec: Math.max(0, Math.round(durationSec)),
    startObservedAt: battle.clock?.startObservedAt || null,
    startTimeText: startClock,
    players,
  };
}

async function inspectReaderBattles(reader) {
  const { battleKey, PARSED_MODE, PARSED_META_FILE } = await import('../contracts/import-format.mjs');
  if (reader.mode === PARSED_MODE && reader.has(PARSED_META_FILE)) {
    const meta = await reader.readJson(PARSED_META_FILE);
    const entries = [];
    await reader.eachJsonl('battles/index.jsonl', r => { entries.push(r); });
    const battles = (meta?.fights || []).map((f, i) => ({
      index: i + 1,
      id: f.battleId || entries[i]?.id || String(i + 1),
      path: entries[i]?.path || String(i + 1),
      name: f.name || '未命名首领',
      difficultyMode: f.difficulty?.mode === 'challenge' ? 'challenge' : 'normal',
      outcome: f.outcome?.result === 'kill' ? 'kill' : 'wipe',
      durationSec: Math.max(0, Math.round(f.serverDurationSec ?? ((f.endTime - f.startTime) / 1000))),
      startObservedAt: f.startIso || entries[i]?.startObservedAt || null,
      startTimeText: f.startIso ? new Date(Date.parse(f.startIso)).toLocaleTimeString('zh-CN', { hour12: false }) : '--:--:--',
      players: Array.isArray(f.players) ? f.players.length : Number(f.players) || 0,
    }));
    return { mode: PARSED_MODE, totalBattles: battles.length, battles };
  }

  const entries = [];
  await reader.eachJsonl('battles/index.jsonl', r => { entries.push(r); });
  const loaded = [];
  for (const e of entries) {
    if (!battleKey(e.path)) continue;
    const b = await reader.readJson(`battles/${e.path}/battle.json`);
    if (b?.clock) loaded.push({ entry: e, battle: b });
  }
  const outcomeEvents = [];
  const outcomeFiles = reader.kind === 'package' && reader.has('fight-outcome-events.jsonl')
    ? ['fight-outcome-events.jsonl', ...(reader.has('encounter-events.jsonl') ? ['encounter-events.jsonl'] : [])]
    : ['fight-outcome-events.jsonl', 'encounter-events.jsonl'];
  for (const file of outcomeFiles) {
    if (!reader.has(file)) continue;
    await reader.eachJsonl(file, e => {
      if (e.kind === 'dungeon-completed' && e.initial === false && e.spaceHash && e.observedAt) outcomeEvents.push(e);
    }, { rawIncludes: 'dungeon-completed' });
  }
  const allBattles = loaded.map(x => x.battle);
  const outcomes = computeOutcomes(allBattles, outcomeEvents);
  const battles = loaded.map((x, idx) => summarizeBattle(x.battle, x.entry.path, idx, outcomes.get(x.battle.id)));
  return { mode: reader.mode || 'raw-v1', totalBattles: battles.length, battles, _loaded: loaded, _outcomes: outcomes };
}

async function inspectRecoveredStatisticsBattles(captureDir) {
  const input = path.join(captureDir, 'statistics.jsonl');
  if (!fs.existsSync(input)) return { mode: 'statistics-only', totalBattles: 0, battles: [] };
  const rows = [];
  let pending = null;
  const flush = () => {
    if (!pending) return;
    const { row, first } = pending;
    pending = null;
    const id = 'statistics-' + first.sequence;
    const startObservedAt = new Date(Date.parse(first.observedAt) - first.timeCostSeconds * 1000).toISOString();
    const battle = {
      schemaVersion: 1,
      id,
      source: row.source,
      clock: { startObservedAt, endObservedAt: null, npcNo: row.npcNo, timingBasis: 'estimated-from-settled-statistics' },
      statistics: { observedAt: row.observedAt, npcNo: row.npcNo, timeCostSeconds: row.timeCostSeconds, actors: row.actors, sequence: row.sequence },
      status: 'interrupted',
    };
    rows.push(battle);
  };
  await scanJsonlStream(fs.createReadStream(input), row => {
    const valid = Number.isSafeInteger(row.sequence) && Number.isSafeInteger(row.npcNo) &&
      row.npcNo > 0 && Number.isFinite(Date.parse(row.observedAt)) &&
      Number.isFinite(row.timeCostSeconds) && row.timeCostSeconds > 0 &&
      row.source?.sessionId && Array.isArray(row.actors) && row.actors.some(a => a.damage > 0);
    if (!valid) { flush(); return; }
    if (pending && (row.source.sessionId !== pending.first.source.sessionId ||
        row.npcNo !== pending.first.npcNo || row.timeCostSeconds !== pending.first.timeCostSeconds ||
        row.sequence !== pending.row.sequence + 1)) flush();
    pending = { first: pending?.first ?? row, row };
  }, { recoverTail: true, fileLabel: 'statistics.jsonl' });
  flush();
  const battles = rows.map((b, idx) => summarizeBattle(b, b.id, idx, { outcome: { result: 'wipe' } }));
  return { mode: 'statistics-only', totalBattles: battles.length, battles };
}

async function inspectSessionBattles(session) {
  const original = session.originalCapture || session.capture;
  const indexed = findBattleCapture(original);
  if (indexed) {
    const reader = await openSourceReader(indexed, { recoverTail: true });
    const res = await inspectReaderBattles(reader);
    return {
      mode: res.mode,
      totalBattles: res.totalBattles,
      battles: res.battles,
      requiresRepair: requiresSchemaRepair(original),
    };
  }
  if (canRecover(original)) {
    return await inspectRecoveredStatisticsBattles(original);
  }
  return { mode: 'raw-v1', totalBattles: 0, battles: [] };
}

async function inspectPackageBattles(file) {
  const reader = await openSourceReader(file);
  const res = await inspectReaderBattles(reader);
  return { mode: res.mode, totalBattles: res.totalBattles, battles: res.battles };
}

function inRanges(ms, ranges) {
  for (let i = 0; i < ranges.length; i++) {
    if (ms >= ranges[i][0] && ms <= ranges[i][1]) return true;
  }
  return false;
}

function overlapsRanges(startMs, endMs, ranges) {
  for (let i = 0; i < ranges.length; i++) {
    if (startMs <= ranges[i][1] && endMs >= ranges[i][0]) return true;
  }
  return false;
}

function mergeIntervals(intervals) {
  if (!intervals.length) return [];
  const sorted = [...intervals].sort((a, b) => a[0] - b[0]);
  const out = [sorted[0].slice()];
  for (let i = 1; i < sorted.length; i++) {
    const last = out[out.length - 1];
    if (sorted[i][0] <= last[1]) last[1] = Math.max(last[1], sorted[i][1]);
    else out.push(sorted[i].slice());
  }
  return out;
}

async function writeGzipMember(workDir, payloadPath, relPath, producerFn) {
  const { assertMemberSizes } = await import('../contracts/import-format.mjs');
  const hash = crypto.createHash('sha256');
  let rawSize = 0;
  const compressedFile = path.join(workDir, 'member.gz');
  const gzip = createGzip({ level: 6 });
  const out = fs.createWriteStream(compressedFile, { flags: 'wx' });
  const donePromise = pipeline(gzip, out);
  const emit = chunk => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    if (!buf.length) return true;
    rawSize += buf.length;
    hash.update(buf);
    return gzip.write(buf);
  };
  await producerFn(async chunk => {
    if (!emit(chunk)) await new Promise(resolve => gzip.once('drain', resolve));
  });
  gzip.end();
  await donePromise;
  const size = fs.statSync(compressedFile).size;
  const entry = { path: relPath, size, rawSize, encoding: 'gzip', sha256: hash.digest('hex') };
  assertMemberSizes(entry, formatLimits);
  await pipeline(fs.createReadStream(compressedFile), fs.createWriteStream(payloadPath, { flags: 'a' }));
  await fs.promises.unlink(compressedFile);
  return entry;
}

async function exportFilteredReaderToPackage(reader, destination, { selectedPaths, onProgress = () => {}, warnings = [] } = {}) {
  const { SIDECARS } = await import('../contracts/import-format.mjs');
  if (reader.mode === 'parsed-v1') throw Error('预解析报告包已完成打包，可直接上传；如需重选场次请从原始记录或原始 .yylogs 包生成。');
  destination = path.resolve(destination);
  if (fs.existsSync(destination)) throw Error('Destination already exists');

  const inspected = await inspectReaderBattles(reader);
  const allLoaded = inspected._loaded || [];
  const outcomes = inspected._outcomes || new Map();
  if (!allLoaded.length) throw Error('没有找到可导出的战斗场次');

  const requestedSet = Array.isArray(selectedPaths) && selectedPaths.length ? new Set(selectedPaths) : null;
  const chosen = requestedSet ? allLoaded.filter(x => requestedSet.has(x.entry.path)) : allLoaded;
  if (!chosen.length) throw Error('请至少勾选一场战斗');
  if (requestedSet && chosen.length !== requestedSet.size) throw Error('部分所选战斗不存在，请刷新场次列表');

  const chosenPathSet = new Set(chosen.map(x => x.entry.path));
  const chosenBattleIds = new Set(chosen.map(x => x.battle.id));
  const chosenStartAnchors = new Set(chosen.map(x => `${x.battle.clock.startObservedAt}|${x.battle.clock.npcNo}`));
  const chosenStartIsos = new Set(chosen.map(x => x.battle.clock.startObservedAt));
  const chosenCompletionEvents = [];
  const chosenCompletionKeys = new Set();
  for (const x of chosen) {
    const comp = outcomes.get(x.battle.id)?.completionEvent;
    if (comp) {
      chosenCompletionEvents.push(comp);
      chosenCompletionKeys.add(`${comp.observedAt}|${comp.spaceHash}|${comp.transportRecordOrdinal ?? ''}`);
    }
  }

  // Compute exact time windows per selected fight (including last statistics timestamp)
  const rawHitWindows = [];
  const rawBuffWindows = [];
  for (const x of chosen) {
    const startMs = Date.parse(x.battle.clock.startObservedAt);
    let maxEndMs = Math.max(
      startMs,
      Date.parse(x.battle.clock.endObservedAt || '') || 0,
      Date.parse(x.battle.statistics?.observedAt || '') || 0
    );
    await reader.eachJsonl(`battles/${x.entry.path}/statistics.jsonl`, r => {
      const t = Date.parse(r.observedAt);
      if (Number.isFinite(t) && t > maxEndMs) maxEndMs = t;
    });
    rawHitWindows.push([startMs - 10000, maxEndMs + 5000]);
    rawBuffWindows.push([startMs - 65000, maxEndMs + 5000]);
  }
  const hitWindows = mergeIntervals(rawHitWindows);
  const buffWindows = mergeIntervals(rawBuffWindows);

  await fs.promises.mkdir(path.dirname(destination), { recursive: true });
  const work = await fs.promises.mkdtemp(destination + '.work-');
  const payload = path.join(work, 'payload');
  const manifest = { format: 'yysls-upload', version: 1, files: [] };

  // Build ordered plan of members to write
  const memberPlan = [];
  memberPlan.push('battles/index.jsonl');
  for (const x of chosen) {
    for (const sub of ['battle.json', 'snapshots.jsonl', 'statistics.jsonl']) {
      const rel = `battles/${x.entry.path}/${sub}`;
      if (reader.has(rel)) memberPlan.push(rel);
    }
  }
  for (const side of SIDECARS) {
    if (side === 'fight-outcome-events.jsonl') {
      if (chosenCompletionEvents.length || reader.has(side)) memberPlan.push(side);
    } else if (reader.has(side)) {
      memberPlan.push(side);
    }
  }
  memberPlan.sort((a, b) => a.localeCompare(b));
  if (memberPlan.length > formatLimits.fileCount) throw Error('分析文件数量超过上传包上限。');

  try {
    let step = 0;
    for (const rel of memberPlan) {
      const entry = await writeGzipMember(work, payload, rel, async write => {
        if (rel === 'battles/index.jsonl') {
          for (const x of chosen) await write(JSON.stringify(x.entry) + '\n');
          return;
        }
        if (rel.startsWith('battles/')) {
          if (rel.endsWith('.json')) {
            const obj = await reader.readJson(rel);
            await write(JSON.stringify(obj));
          } else {
            await reader.eachJsonl(rel, async (_r, text) => { await write(text + '\n'); });
          }
          return;
        }
        if (rel === 'identities.json') {
          const obj = await reader.readJson(rel, { names: [] });
          await write(JSON.stringify(obj));
          return;
        }
        if (rel === 'attribution-revisions.json') {
          const obj = await reader.readJson(rel, { schemaVersion: 1, revisions: {} });
          const filtered = {
            schemaVersion: 1,
            revisions: Object.fromEntries(Object.entries(obj?.revisions || {}).filter(([id]) => chosenBattleIds.has(id))),
          };
          await write(JSON.stringify(filtered));
          return;
        }
        if (rel === 'fight-outcome-events.jsonl') {
          const sorted = [...chosenCompletionEvents].sort((a, b) => (a.transportRecordOrdinal ?? 0) - (b.transportRecordOrdinal ?? 0) || Date.parse(a.observedAt) - Date.parse(b.observedAt));
          for (const ev of sorted) await write(JSON.stringify(ev) + '\n');
          return;
        }
        if (rel === 'settlement-details.jsonl') {
          await reader.eachJsonl(rel, async (_r, text) => {
            if (_r.kind !== 'server-detailed-settlement') return;
            const key = `${_r.encounterContext?.startObservedAt || ''}|${_r.encounterContext?.npcNo}`;
            if (chosenStartAnchors.has(key)) await write(text + '\n');
          });
          return;
        }
        if (rel === 'damage-events.jsonl' || rel === 'auxiliary-number-tips.jsonl' || rel === 'resource-states.jsonl') {
          await reader.eachJsonl(rel, async (r, text) => {
            const t = Date.parse(r.observedAt);
            if (Number.isFinite(t) && inRanges(t, hitWindows)) await write(text + '\n');
          });
          return;
        }
        if (rel === 'attribute-events.jsonl') {
          const pendingAttrs = new Map();
          const flushPendingAttrs = async () => {
            if (!pendingAttrs.size) return;
            const carryRows = [...pendingAttrs.values()].sort((a, b) => a.ord - b.ord);
            pendingAttrs.clear();
            for (const item of carryRows) await write(item.text + '\n');
          };
          await reader.eachJsonl(rel, async (r, text) => {
            const t = Date.parse(r.observedAt);
            if (r.initial === true || r.status === 'invalidated') {
              await flushPendingAttrs();
              await write(text + '\n');
              return;
            }
            if (Number.isFinite(t) && inRanges(t, hitWindows)) {
              await flushPendingAttrs();
              await write(text + '\n');
            } else if (r.targetActorHash && r.attribute) {
              pendingAttrs.set(`${r.targetActorHash}:${r.attribute}`, { ord: r.transportRecordOrdinal ?? 0, text });
            }
          });
          return;
        }
        if (rel === 'encounter-events.jsonl') {
          const pendingQi = new Map();
          const flushPendingQi = async () => {
            if (!pendingQi.size) return;
            const carryQi = [...pendingQi.values()].sort((a, b) => a.ord - b.ord);
            pendingQi.clear();
            for (const item of carryQi) await write(item.text + '\n');
          };
          let activeSelectedSpace = null;
          await reader.eachJsonl(rel, async (r, text) => {
            const t = Date.parse(r.observedAt);
            if (r.kind === 'dungeon-completed') {
              const cKey = `${r.observedAt}|${r.spaceHash}|${r.transportRecordOrdinal ?? ''}`;
              if (chosenCompletionKeys.has(cKey)) {
                await flushPendingQi();
                await write(text + '\n');
              }
              return;
            }
            if (r.kind === 'boss-battle-state') {
              if (r.active && !r.initial && r.previousActive === false) {
                if (chosenStartIsos.has(r.observedAt)) {
                  activeSelectedSpace = r.spaceHash || true;
                  await flushPendingQi();
                  await write(text + '\n');
                } else {
                  activeSelectedSpace = null;
                }
                return;
              }
              if (!r.active && !r.initial && activeSelectedSpace && (!r.spaceHash || r.spaceHash === activeSelectedSpace)) {
                activeSelectedSpace = null;
                await flushPendingQi();
                await write(text + '\n');
              }
              return;
            }
            if (r.kind === 'target-qi-state') {
              if (Number.isFinite(t) && inRanges(t, hitWindows)) {
                await flushPendingQi();
                await write(text + '\n');
              } else if (r.targetActorHash) {
                pendingQi.set(r.targetActorHash, { ord: r.transportRecordOrdinal ?? 0, text });
              }
              return;
            }
            await flushPendingQi();
            await write(text + '\n');
          });
          return;
        }
        if (rel === 'buff-events.jsonl') {
          const lastTarget = new Map();
          const emittedInstances = new Set();
          await reader.eachJsonl(rel, async (r, text) => {
            if (r.targetActorHash && r.buffInstanceHash) lastTarget.set(r.buffInstanceHash, r.targetActorHash);
            const t = Date.parse(r.observedAt);
            const dur = r.durationSeconds;
            const wasEmitted = Boolean(r.buffInstanceHash && emittedInstances.has(r.buffInstanceHash));
            const keepByWindow = Number.isFinite(t) && inRanges(t, buffWindows);
            const keepBySpan = Number.isFinite(t) && (dur === -1 || (Number.isFinite(dur) && dur > 0 && overlapsRanges(t, t + dur * 1000, buffWindows)));
            const keepByClear = /clear|aoi|leave/.test(r.kind || '') || (r.kind === 'remove_candidate' && wasEmitted);
            if (keepByWindow || keepBySpan || keepByClear) {
              if (r.buffInstanceHash) emittedInstances.add(r.buffInstanceHash);
              if (!wasEmitted && !r.targetActorHash && r.buffInstanceHash && lastTarget.has(r.buffInstanceHash)) {
                const patched = { ...r, targetActorHash: lastTarget.get(r.buffInstanceHash) };
                await write(JSON.stringify(patched) + '\n');
              } else {
                await write(text + '\n');
              }
            }
          });
          return;
        }
      });
      manifest.files.push(entry);
      step++;
      onProgress({ done: step, total: memberPlan.length, file: rel });
    }

    if (manifest.files.reduce((n, f) => n + f.rawSize, 0) > formatLimits.expandedPackageBytes) {
      throw Error('分析数据超过上传包上限，请勾选更少的战斗场次。');
    }
    reader.assertUnchanged();
    const header = Buffer.from(JSON.stringify(manifest));
    if (header.length > formatLimits.manifestBytes) throw Error('Manifest too large');
    const prefix = Buffer.alloc(12);
    prefix.write('YYLOGS1\n');
    prefix.writeUInt32LE(header.length, 8);
    const assembled = path.join(work, 'package');
    await fs.promises.writeFile(assembled, Buffer.concat([prefix, header]));
    await pipeline(fs.createReadStream(payload), fs.createWriteStream(assembled, { flags: 'a' }));
    await fs.promises.link(assembled, destination);
    return {
      path: destination,
      files: manifest.files.length,
      rawBytes: manifest.files.reduce((n, f) => n + f.rawSize, 0),
      bytes: fs.statSync(destination).size,
      selectedFights: chosen.length,
      totalFights: allLoaded.length,
      manifest,
      warnings,
    };
  } finally {
    await fs.promises.rm(work, { recursive: true, force: true });
  }
}

async function exportSessionPackage(session, destination, { selectedPaths = null, recoverTail = true, onProgress = () => {} } = {}) {
  const original = session.originalCapture || session.capture;
  const warnings = [];
  if (requiresSchemaRepair(original)) {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'yylogs-reparse-'));
    try {
      onProgress({ done: 0, total: 1, file: '正在从原始日志修复字段字典，请稍候' });
      const repaired = await replayCapture(original, scratch);
      if (!selectedPaths) return await createUploadPackage(repaired, destination, { recoverTail, onProgress });
      const reader = await openSourceReader(repaired, { recoverTail, warnings });
      return await exportFilteredReaderToPackage(reader, destination, { selectedPaths, onProgress, warnings });
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }
  if (session.statisticsOnly) {
    const { packageSession } = require('./recover-statistics.cjs');
    if (!selectedPaths) return await packageSession(session, destination, { recoverTail, onProgress });
    const tmpPkg = path.join(os.tmpdir(), `yylogs-stat-full-${crypto.randomUUID()}.yylogs`);
    try {
      await packageSession(session, tmpPkg, { recoverTail, onProgress });
      const reader = await openSourceReader(tmpPkg, { warnings });
      return await exportFilteredReaderToPackage(reader, destination, { selectedPaths, onProgress, warnings });
    } finally {
      fs.rmSync(tmpPkg, { force: true });
    }
  }
  if (!selectedPaths) {
    return await createUploadPackage(session.capture, destination, { recoverTail, onProgress });
  }
  const reader = await openSourceReader(session.capture, { recoverTail, warnings });
  return await exportFilteredReaderToPackage(reader, destination, { selectedPaths, onProgress, warnings });
}

async function exportFilteredPackageFile(sourceFile, destination, { selectedPaths, onProgress = () => {} } = {}) {
  const warnings = [];
  const reader = await openSourceReader(sourceFile, { warnings });
  return await exportFilteredReaderToPackage(reader, destination, { selectedPaths, onProgress, warnings });
}

module.exports = {
  openPackageIndex,
  openSourceReader,
  inspectSessionBattles,
  inspectPackageBattles,
  inspectReaderBattles,
  exportSessionPackage,
  exportFilteredPackageFile,
  writeGzipMember,
  computeOutcomes,
  resolveBattleName,
};
