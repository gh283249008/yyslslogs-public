'use strict';
// Keep the original module graph and its historical policy fingerprints intact.
// A fight never changes its graph in response to a date, preset or another stream.
const { gameDataKey } = require('./game-data-version.cjs');
const route = require('../../config/rdps-20261225/route.json');
const isCurrent = gameData => gameDataKey(gameData) === route.manifestSha256;
const display = require('../../config/rdps-20261225/display.json');
const cache = new Map();
function forGameData(gameData) {
  const current = isCurrent(gameData);
  if (!cache.has(current)) {
    const context = current ? require('../rdps-20261225/context.cjs') : require('./context.cjs');
    const hit = current ? require('../rdps-20261225/hit-credit.cjs') : require('./hit-credit.cjs');
    const stream = current ? require('../rdps-20261225/combat-attribution.cjs') : require('./combat-attribution.cjs');
    const tracker = current ? require('../rdps-20261225/recorded-damage.cjs') : require('./recorded-damage.cjs');
    if (current && (context.policySha256!==route.policySha256 || context.POLICY.manifestSha256!==route.manifestSha256 ||
        display.manifestSha256!==route.manifestSha256)) throw Error('rdps_manifest_policy_mismatch');
    cache.set(current,Object.freeze({...context,...hit,...stream,...tracker,current}));
  }
  return cache.get(current);
}
function compatible(gameData,snapshot) {
  const v = forGameData(gameData);
  if (!snapshot) return true;
  return v.current ? snapshot.model===v.POLICY.id && snapshot.policySha256===v.policySha256 &&
    isCurrent(snapshot.source?.gameData) :
    snapshot.model!==route.policyId && snapshot.policySha256!==route.policySha256 && !isCurrent(snapshot.source?.gameData);
}
// undefined delegates to the existing display logic. null means known shared,
// conflicting or unverified evidence where the old prefix fallback is unsafe.
function displaySchool(gameData,skill,point,kungfu) {
  if (!isCurrent(gameData)) return undefined;
  const s = display.skills[skill], c = display.calcpoints[point];
  if (!s && !c) {
    if (display.kungfu[kungfu]) return display.kungfu[kungfu];
    return display.skills[Math.floor(point/100)] ? null : undefined;
  }
  const ids = s && c ? s.kungfuIds.filter(id=>c.kungfuIds.includes(id)) : (s||c).kungfuIds;
  const key = ids.length===1 ? ids[0] : ids.includes(kungfu) ? kungfu : null;
  return key==null ? null : display.kungfu[key] || {id:key};
}
module.exports = {isCurrent,forGameData,compatible,displaySchool,display,route};
