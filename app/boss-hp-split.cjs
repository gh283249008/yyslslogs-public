'use strict';

// Presentation only. The existing scoped catalog owns the real NPC and its name.
const { resolveEncounterIdentity } = require('../modules/domain/encounter-catalog.cjs');
const { entries } = require('../evidence/p1/encounter-retest/scoped-catalog.json');
const { splitHp } = require('../config/encounter-display-names.json');
const npcKeys = ['npcTemplateNo', 'customValueId', 'serialId', 'dungeonSerialId'];
const scopeKeys = ['dungeonSid', 'dungeonGameId', 'statisticNpcNo'];
const positive = value => Number.isSafeInteger(value) && value > 0;

function validateSplitHp(rules) {
  if (!Array.isArray(rules)) throw Error('invalid_split_hp');
  const seen = new Set();
  for (const rule of rules) {
    const parents = entries.filter(e => scopeKeys.every(k => e.match[k] === rule?.[k]));
    if (parents.length !== 1 || !scopeKeys.every(k => positive(rule[k])) ||
        !npcKeys.every(k => positive(rule.fake?.[k])) ||
        parents[0].match.npcTemplateNo === rule.fake.npcTemplateNo || seen.has(parents[0])) {
      throw Error('invalid_split_hp_pair');
    }
    seen.add(parents[0]);
  }
}
validateSplitHp(splitHp);

function hpReading(actor) {
  if (!actor) return null;
  const { hp, hpMax, observedAt } = actor.state;
  const value = Math.min(hpMax, Math.max(0, hp));
  return { bossActorHash: actor.actorHash, hp: value, hpMax, percent: value / hpMax * 100,
    observedAt: observedAt || null };
}

const { resolveEncounterDisplayIdentity } = require('../modules/domain/encounter-display-name.cjs');
const { normalizeGameData } = require('../modules/domain/game-data-version.cjs');
const { profiles } = require('../config/encounter-display-names.json');
function splitReading(space, statNpcNo, pick, gameData) {
  let rule = splitHp.find(r => r.dungeonSid === space.dungeonSid && r.dungeonGameId === space.dungeonGameId &&
    (statNpcNo === null || statNpcNo === r.statisticNpcNo));
  let display = null;
  if (!rule) {
    const p = profiles[normalizeGameData(gameData)?.manifestSha256];
    const rows = p?.entries.filter(e => e.splitPeer && e.match.dungeonSid === space.dungeonSid &&
      e.match.dungeonGameId === space.dungeonGameId && (statNpcNo === null || e.match.statisticNpcNo === statNpcNo));
    if (rows?.length !== 1) return null;
    const [e] = rows;
    if (e.match.npcTemplateNo === e.splitPeer.npcTemplateNo || !npcKeys.every(k => positive(e.splitPeer[k]))) return null;
    display = resolveEncounterDisplayIdentity(space, e.match.statisticNpcNo, gameData);
    if (!display?.displayOnly || !display.displayActorHash) return null;
    rule = { ...e.match, fake: e.splitPeer };
  }

  // Use the same validated preset and unique full match as the ordinary boss.
  // Before the first statistic, require its exact pre-pull dungeon membership.
  const identity = display || resolveEncounterIdentity(space, rule.statisticNpcNo);
  const main = display ? display.displayActorHash : identity?.bossActorHash;
  if (!main) return null;
  const peers = space.npcs.filter(n => n.actorHash && n.actorHash !== main &&
    (!n.entityClass || n.entityClass === 'Npc') && npcKeys.every(k => n[k] === rule.fake[k]));
  const real = hpReading(pick(main));
  const fake = space.battleActive && peers.length === 1 ? hpReading(pick(peers[0].actorHash)) : null;
  // Keep the primary fields compatible. Missing measurements never inherit the other side.
  return { bossName: identity.bossName, bossActorHash: main, hp: real?.hp ?? null,
    hpMax: real?.hpMax ?? null, percent: real?.percent ?? null, observedAt: real?.observedAt ?? null,
    split: { real, fake } };
}

module.exports = { hpReading, splitReading, validateSplitHp };
