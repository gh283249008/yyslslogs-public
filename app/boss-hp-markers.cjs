'use strict';
// Persistent user markers on the Boss HP bar for mechanic threshold tracking.
// Pure presentation preference stored in dataRoot/boss-hp-markers.json.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const SCHEMA_VERSION = 1;
const MAX_MARKERS = 16;
const MIN_PERCENT = 0.1;
const MAX_PERCENT = 99.9;
const ID_PATTERN = /^[a-zA-Z0-9_-]{1,32}$/;

function roundPercent(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) throw Error('标记百分比必须是有效数字');
  const clamped = Math.min(MAX_PERCENT, Math.max(MIN_PERCENT, num));
  return Math.round(clamped * 10) / 10;
}

function normalizeMarkers(input) {
  if (!Array.isArray(input)) throw Error('标记列表格式无效');
  if (input.length > MAX_MARKERS) throw Error(`最多可添加 ${MAX_MARKERS} 个压机制标记`);
  const seenIds = new Set();
  const normalized = input.map(item => {
    if (!item || typeof item !== 'object') throw Error('标记项格式无效');
    const id = typeof item.id === 'string' && ID_PATTERN.test(item.id)
      ? item.id
      : 'm_' + crypto.randomBytes(6).toString('hex');
    if (seenIds.has(id)) throw Error('存在重复的标记 ID');
    seenIds.add(id);
    const percent = roundPercent(item.percent);
    return { id, percent };
  });
  normalized.sort((a, b) => b.percent - a.percent || a.id.localeCompare(b.id));
  return normalized;
}

function markersFilePath(dataRoot) {
  return path.join(path.resolve(dataRoot), 'boss-hp-markers.json');
}

function readMarkers(dataRoot) {
  const file = markersFilePath(dataRoot);
  if (!fs.existsSync(file)) return [];
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (doc?.schemaVersion !== SCHEMA_VERSION || !Array.isArray(doc.markers)) return [];
    return normalizeMarkers(doc.markers);
  } catch {
    return [];
  }
}

function saveMarkers(dataRoot, markers) {
  const normalized = normalizeMarkers(markers);
  const file = markersFilePath(dataRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ schemaVersion: SCHEMA_VERSION, markers: normalized }, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
  return normalized;
}

function addMarker(existing, percent) {
  const list = normalizeMarkers(existing || []);
  if (list.length >= MAX_MARKERS) throw Error(`最多可添加 ${MAX_MARKERS} 个压机制标记，请先右键删除旧标记`);
  const p = roundPercent(percent);
  const id = 'm_' + crypto.randomBytes(6).toString('hex');
  return normalizeMarkers([...list, { id, percent: p }]);
}

function updateMarker(existing, id, percent) {
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) throw Error('无效的标记 ID');
  const list = normalizeMarkers(existing || []);
  const idx = list.findIndex(m => m.id === id);
  if (idx < 0) throw Error('未找到对应标记');
  const next = list.slice();
  next[idx] = { id, percent: roundPercent(percent) };
  return normalizeMarkers(next);
}

function removeMarker(existing, id) {
  const list = normalizeMarkers(existing || []);
  return list.filter(m => m.id !== id);
}

module.exports = {
  SCHEMA_VERSION,
  MAX_MARKERS,
  MIN_PERCENT,
  MAX_PERCENT,
  roundPercent,
  normalizeMarkers,
  readMarkers,
  saveMarkers,
  addMarker,
  updateMarker,
  removeMarker,
};
