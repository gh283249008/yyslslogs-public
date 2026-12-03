'use strict';
const fs = require('node:fs'), path = require('node:path');
const { findBattleCapture, canRecover } = require('../modules/storage/recover-statistics.cjs');

function estimateCaptureBytes(dir) {
  let total = 0;
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isSymbolicLink()) continue;
      const p = path.join(dir, e.name);
      if (e.isFile() && (e.name.endsWith('.jsonl') || e.name.endsWith('.json'))) {
        total += fs.statSync(p).size;
      }
    }
  } catch {}
  return total;
}

function countIndexLines(capture) {
  try {
    const idx = path.join(capture, 'battles/index.jsonl');
    if (!fs.existsSync(idx)) return null;
    const raw = fs.readFileSync(idx, 'utf8');
    return raw.split(/\r?\n/).filter(l => l.trim()).length;
  } catch {
    return null;
  }
}

function scanSessions(root) {
  let entries = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return []; }
  return entries.filter(e => e.isDirectory() && !e.isSymbolicLink()).flatMap(e => {
    const sessionDir = path.join(root, e.name);
    const original = path.join(sessionDir, 'capture'), indexed = findBattleCapture(original);
    const statisticsOnly = indexed !== original;
    if (!indexed && !canRecover(original)) return [];
    const capture = indexed || original;
    const stamp = e.name.match(/^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z/);
    const date = stamp ? new Date(`${stamp[1]}T${stamp[2]}:${stamp[3]}:${stamp[4]}.${stamp[5]}Z`) : fs.statSync(capture).mtime;
    const day = [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
    const rawBytes = estimateCaptureBytes(original);
    const battleCount = indexed ? countIndexLines(indexed) : null;
    return [{
      id: e.name,
      sessionDir,
      date: day,
      time: date.toLocaleTimeString('zh-CN', { hour12: false }),
      capture,
      originalCapture: original,
      statisticsOnly,
      needsRecovery: !indexed,
      interrupted: !fs.existsSync(path.join(original, 'completion.json')),
      rawBytes,
      battleCount,
    }];
  }).sort((a, b) => b.id.localeCompare(a.id));
}
module.exports = { scanSessions };
