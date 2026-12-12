'use strict';
// The old selection format stores IDs and built-in groups. Only the live
// monitor folds those keys by display name. Exact-ID replay stays available.
const raw = require('./buff-selection.cjs');
const {buffs} = require('../config/overlay-buffs.json');

const byName = new Map(), byKey = new Map();
for (const [key, name] of Object.entries(raw.groups)) {
  byName.set(name, {key, name, ids:[]});
}
for (const id of new Set([...Object.keys(raw.names), ...Object.keys(buffs)])) {
  const name = buffs[id]?.name || raw.names[id];
  if (!name) continue;
  if (!byName.has(name)) byName.set(name, {key:id, name, ids:[]});
  const group = byName.get(name);
  group.ids.push(id);
  byKey.set(id, group);
}
const catalog = [...byName.values()];
for (const group of catalog) byKey.set(group.key, group);

const keyOf = item => typeof item === 'string' ? item : item.key;
const scope = (item, key) => item.target === 'boss' ? {target:'boss',key} : key;
const encode = item => item.target === 'boss' ? 'boss:'+item.key : keyOf(item);
function canonical(item) {
  const key = keyOf(item);
  return scope(item, byKey.get(key)?.key ?? key);
}
function compact(selection) {
  raw.definitions(selection); // validate targets, supported group keys and duplicate raw IDs
  return [...new Map(selection.map(item => {
    const entry = canonical(item);
    return [encode(entry),entry];
  })).values()];
}

function definitions(selection) {
  const expanded = [], display = new Map();
  for (const [order,item] of compact(selection).entries()) {
    const key = keyOf(item);
    for (const id of byKey.get(key)?.ids ?? [key]) {
      const exact = scope(item,id);
      expanded.push(exact);
      display.set(encode(exact), {monitorKey:encode(item),order});
    }
  }
  // Keep each ID's stack limit, condition, style and variant. The feed already
  // picks the longest known active effect per monitorKey and handles removal.
  const result = raw.definitions(expanded);
  for (const spec of Object.values(result)) {
    for (const row of [spec,...spec.monitors]) Object.assign(row,display.get(row.monitorKey));
  }
  return result;
}

function saveSelection(root, selection) {
  const kept = new Map();
  // Retain the original IDs of existing groups for users switching back.
  for (const item of raw.readSelection(root)) {
    const key = encode(canonical(item));
    if (!kept.has(key)) kept.set(key,[]);
    kept.get(key).push(item);
  }
  raw.saveSelection(root,compact(selection).flatMap(item => kept.get(encode(item)) ?? [item]));
}

module.exports = {catalog, compact, definitions, saveSelection,
  readSelection:root=>compact(raw.readSelection(root))};
