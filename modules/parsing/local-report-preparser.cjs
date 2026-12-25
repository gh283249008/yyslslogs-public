'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { serialize: v8Serialize, deserialize: v8Deserialize } = require('node:v8');
const { pipeline } = require('node:stream/promises');
const formatLimits = require('../../config/upload-format.json');
const schemas = require('../../config/schema-profiles.json');
const configuration = require('../configuration/contract.cjs');
const { SimpleRdpsStream, POLICY: RDPS_POLICY, forGameData, compatible, isCurrent } = require('../../tools/p1-simple-rdps.cjs');
const { assertSameGameData, gameDataKey } = require('../domain/game-data-version.cjs');
const { battleDifficulty, difficultyName, observedDifficulty } = require('../domain/encounter-difficulty.cjs');
const {
  openSourceReader,
  inspectReaderBattles,
  writeGzipMember,
  resolveBattleName,
} = require('../storage/battle-selection.cjs');
const { requiresSchemaRepair, replayCapture } = require('../storage/repair-capture.cjs');

const ACTIVITY_POLICY = configuration.load('config/activity-lead-ins.json', path.resolve(__dirname, '../..'));
const activityRuleIndex = new Map(ACTIVITY_POLICY.rules.map(r => [`${r.buffNo}:${r.sourceSkillId}`, r]));

const PRE_START_MS = 5000;
const POST_END_MS = 1500;
const HIT_TYPES = { 0: 'normal', 1: 'abrasion', 2: 'bash', 4: 'crit', 8: 'critHeal', 16: 'evade' };
const SPILL_FIELDS = ['series', 'attributionSeries', 'hits', 'heals', 'buffRows', 'qi', 'resources', 'attributes'];
const SECTION_CHUNK_SIZE = 256;
const MAX_SECTION_LINE_BYTES = 256 * 1024;

const ms = iso => (iso ? Date.parse(iso) : NaN);
const hitType = flags => {
  const f = Number(flags);
  return Number.isSafeInteger(f) ? (HIT_TYPES[Math.floor(f / 16777216)] ?? 'unknown') : 'unknown';
};
const ordinal = r => r.transportRecordOrdinal ?? r.transport?.recordOrdinal;
const knownGap = r => r.health?.gap || r.health?.lastGap || r.health?.recoveredGaps > 0 ||
  r.clock?.transportGaps > 0 || r.encounterClock?.transportGaps > 0 || r.attribution?.coverage?.transportGaps > 0 ||
  r.attribution?.reasons?.some(reason => reason.includes('buff_state_unknown_after_transport_gap'));

function createActivityTracker() {
  const open = new Map(), pairs = [];
  const ord = r => Number.isSafeInteger(r.transportRecordOrdinal) && r.transportRecordOrdinal >= 0 ? r.transportRecordOrdinal : null;
  const sameState = (a, b) => a.buffNo === b.buffNo && a.skill_id === b.skill_id &&
    a.targetActorHash === b.targetActorHash && a.sourceActorHash === b.sourceActorHash;
  return {
    pairs,
    observe(r) {
      if (/clear|aoi|leave|gap/.test(r.kind ?? '')) {
        const actor = r.targetActorHash ?? r.actorHash;
        for (const [key, value] of open) if (!actor || value.targetActorHash === actor) open.delete(key);
        return;
      }
      const key = [r.targetActorHash, r.bag, r.buffInstanceHash].join(':');
      const before = open.get(key);
      if (r.kind === 'apply_candidate') {
        open.delete(key);
        const rule = activityRuleIndex.get(`${r.buffNo}:${r.skill_id}`);
        if (!rule || r.initial || !r.completeFields || !r.targetActorHash || !r.buffInstanceHash ||
            r.sourceActorHash !== r.targetActorHash || !['ac_buffs', 'oc_buffs'].includes(r.bag) ||
            !Number.isFinite(Date.parse(r.observedAt)) || ord(r) === null ||
            !Number.isFinite(r.startTimestampSeconds) || !Number.isFinite(r.durationSeconds)) return;
        open.set(key, { ...r, rule });
        return;
      }
      if (!before) return;
      if (r.kind === 'snapshot' || !sameState(before, r) || r.sourceChanged ||
          (r.kind !== 'remove_candidate' && r.startTimestampSeconds !== before.startTimestampSeconds) ||
          !['update', 'field_patch', 'remove_candidate'].includes(r.kind)) {
        open.delete(key); return;
      }
      if (r.kind !== 'remove_candidate') return;
      open.delete(key);
      const start = Date.parse(before.observedAt), end = Date.parse(r.observedAt);
      if (!(end > start) || ord(r) === null || ord(r) < ord(before)) return;
      pairs.push({
        actor: before.targetActorHash, ruleId: before.rule.id, skillId: before.skill_id,
        hitSkillIds: before.rule.hitSkillIds, start, end,
        startOrdinal: ord(before), endOrdinal: ord(r), durationSeconds: before.durationSeconds,
      });
    },
  };
}

function mechanicDamageSplit(attribution, originals, providers) {
  const mechanics = attribution?.status === 'estimated' ? attribution.mechanics ?? [] : [];
  if (!Array.isArray(mechanics) || (mechanics.length && !Array.isArray(attribution.transfers))) return null;
  const damage = new Map(originals.map(a => [a.id, a.damage]));
  if (mechanics.length && (!Array.isArray(attribution.actors) || attribution.actors.length !== damage.size ||
      new Set(attribution.actors.map(a => a.id)).size !== damage.size ||
      attribution.actors.some(a => !damage.has(a.id) || !Number.isFinite(a.damage) || Math.abs(a.damage - damage.get(a.id)) > 0.01))) return null;
  const byBeneficiary = new Map(), rows = [], seen = new Set();
  for (const m of mechanics) {
    const spec = providers[m.id];
    if (!spec || seen.has(m.id) || !Number.isFinite(m.externalGiven) || m.externalGiven < 0) return null;
    seen.add(m.id);
    const transfers = (attribution.transfers ?? []).filter(t => t.providerId === m.id);
    let total = 0;
    for (const t of transfers) {
      if (!damage.has(t.beneficiaryId) || !spec.ruleIds.includes(String(t.ruleId)) || !Number.isFinite(t.creditedDamage) || t.creditedDamage < 0) return null;
      total += t.creditedDamage;
      byBeneficiary.set(t.beneficiaryId, (byBeneficiary.get(t.beneficiaryId) ?? 0) + t.creditedDamage);
    }
    if (Math.abs(total - m.externalGiven) > 1e-7 * Math.max(1, total, m.externalGiven)) return null;
    rows.push({ ...m, name: spec.name, amount: total, transfers });
  }
  for (const [id, amount] of byBeneficiary) if (!Number.isFinite(damage.get(id)) || amount > damage.get(id) + 0.01) return null;
  return { rows, byBeneficiary };
}

function settledCandidate(b, row) {
  const a = b.attribution, end = Date.parse(b.clock?.endObservedAt), at = Date.parse(row.observedAt);
  if (!Number.isFinite(end) || at < end || at > Date.parse(b.statistics?.observedAt) ||
      a?.status !== 'estimated' || a.encounterAnchor !== b.clock.startObservedAt || a.npcNo !== b.clock.npcNo ||
      a.source?.sessionId !== b.source?.sessionId || at > Date.parse(a.throughObservedAt) ||
      row.npcNo !== b.clock.npcNo || !(row.timeCostSeconds > 0) || row.timeCostSeconds !== b.statistics?.timeCostSeconds) return null;
  const expected = new Map((a.actors ?? []).map(x => [x.id, x.damage]));
  if (!expected.size || row.actors?.length !== expected.size || new Set(row.actors.map(x => x.idHash)).size !== expected.size ||
      row.actors.some(x => !expected.has(x.idHash) || x.damage !== expected.get(x.idHash))) return null;
  return { observedAt: row.observedAt, npcNo: row.npcNo, timeCostSeconds: row.timeCostSeconds, actors: row.actors, sequence: row.sequence };
}

function observedSettlementCandidate(b, row) {
  const original = b.statistics, clock = row.encounterClock;
  const at = Date.parse(row.observedAt), last = Date.parse(original?.observedAt), start = Date.parse(b.clock?.startObservedAt);
  if (![at, last, start].every(Number.isFinite) || at < start || at > last ||
      typeof b.clock?.spaceHash !== 'string' || clock?.spaceHash !== b.clock.spaceHash) return null;
  const data = b.source?.gameData?.manifestSha256;
  const presets = new Set(Object.values(schemas.byGameDataSha256?.[data] || {}).map(id => schemas.profiles[id]?.count));
  if (!presets.has(b.clock?.identityContext?.preset) || row.source?.gameData?.manifestSha256 !== data) return null;
  if (original?.timeCostSeconds !== 0 || !(row.timeCostSeconds > 0) ||
      row.npcNo !== b.clock?.npcNo || clock?.startObservedAt !== b.clock.startObservedAt ||
      clock.source?.sessionId !== b.source?.sessionId || row.source?.sessionId !== b.source?.sessionId ||
      Date.parse(row.observedAt) > Date.parse(original.observedAt)) return null;
  const expected = new Map((original.actors ?? []).map(actor => [actor.idHash, actor]));
  if (!expected.size || row.actors?.length !== expected.size || new Set(row.actors.map(a => a.idHash)).size !== expected.size ||
      row.actors.some(actor => !expected.has(actor.idHash) || ['damage', 'heal'].some(key => (actor[key] ?? 0) !== (expected.get(actor.idHash)[key] ?? 0)))) return null;
  const { observedAt, npcNo, timeCostSeconds, actors, sequence } = row;
  return { observedAt, npcNo, timeCostSeconds, actors, sequence };
}

function selectSettledStatistics(b, candidate, observedSettlement = null) {
  const original = b.statistics;
  if (observedSettlement && original?.timeCostSeconds === 0) {
    return {
      statistics: observedSettlement,
      recovery: { kind: 'observed-server-settlement', selectedAt: observedSettlement.observedAt, counterBasis: 'single-received-snapshot' },
    };
  }
  if (!candidate || Date.parse(candidate.observedAt) >= Date.parse(original?.observedAt)) return { statistics: original };
  const previous = new Map(candidate.actors.map(x => [x.idHash, x]));
  if (!original.actors?.length || original.actors.some(x => !previous.has(x.idHash) || ['damage', 'heal', 'absorbDmg'].some(k => (x[k] ?? 0) > (previous.get(x.idHash)[k] ?? 0)))) return { statistics: original };
  const reset = original.actors.length < candidate.actors.length || original.actors.some(x => ['damage', 'heal', 'absorbDmg'].some(k => (x[k] ?? 0) < (previous.get(x.idHash)[k] ?? 0)));
  return reset ? { statistics: candidate, recovery: { kind: 'post-fight-statistics-reset', selectedAt: candidate.observedAt, discardedAt: original.observedAt } } : { statistics: original };
}

function attributionRevision(battle, document, observedFinalStatistics = null) {
  const revision = document?.schemaVersion === 1 ? document.revisions?.[battle.id] : null;
  if (!revision || revision.kind !== 'saved-decoded-record-replay') return null;
  const digest = crypto.createHash('sha256').update(JSON.stringify(battle)).digest('hex');
  if (revision.battleObjectSha256 !== digest) return null;
  const finalStatistics = observedFinalStatistics
    ? selectSettledStatistics(battle, settledCandidate(battle, observedFinalStatistics)).statistics
    : battle.statistics;
  const a = revision.result;
  if (!compatible(battle.source?.gameData,a)) return null;
  if (a?.status !== 'estimated' || a.source?.sessionId !== battle.source?.sessionId ||
      gameDataKey(a.source?.gameData) !== gameDataKey(battle.source?.gameData) ||
      a.encounterAnchor !== battle.clock?.startObservedAt || a.throughObservedAt !== finalStatistics?.observedAt ||
      a.npcNo !== battle.clock?.npcNo || !a.policySha256 || !a.model || !Array.isArray(revision.series)) return null;
  const originals = new Map((finalStatistics?.actors ?? []).map(x => [x.idHash, x.damage]));
  function validActors(actors, exact, snapshot) {
    if (!Array.isArray(actors) || actors.length !== originals.size || new Set(actors.map(x => x.id)).size !== originals.size) return false;
    let given = 0, taken = 0;
    for (const row of actors) {
      if (!originals.has(row.id) || !['damage', 'externalGain', 'externalGiven'].every(k => Number.isFinite(row[k]) && row[k] >= 0)) return false;
      if (row.externalGain > row.damage + 0.01 || (exact && row.damage !== originals.get(row.id))) return false;
      given += row.externalGiven; taken += row.externalGain;
    }
    const split = mechanicDamageSplit({ ...snapshot, status: 'estimated' }, actors, RDPS_POLICY.mechanicProviders ?? {});
    if (!split) return false;
    given += split.rows.reduce((n, m) => n + m.amount, 0);
    return Math.abs(given - taken) <= 1e-7 * Math.max(1, given, taken);
  }
  if (!validActors(a.actors, true, a)) return null;
  let previous = Date.parse(a.encounterAnchor);
  for (const row of revision.series) {
    const t = Date.parse(row.observedAt);
    if (!Number.isFinite(t) || t < previous || t > Date.parse(a.throughObservedAt) ||
        row.model !== a.model || row.policySha256 !== a.policySha256 || !validActors(row.actors, false, row)) return null;
    previous = t;
  }
  if (revision.series.at(-1)?.observedAt !== a.throughObservedAt) return null;
  return revision;
}

async function computeCloudHistoricalAttribution(reader, chosenLoaded) {
  const battles = chosenLoaded.map(x => ({
    ...x.battle,
    projectionPath: x.entry.path,
    _startMs: Date.parse(x.battle.clock.startObservedAt),
    _endMs: Date.parse(x.battle.statistics.observedAt),
  }));
  assertSameGameData(battles.map(b => b.source));
  const { POLICY: RDPS_POLICY, policySha256, personalBuffs: { hasPersonalRule }, RecordedDamageTracker } = forGameData(battles[0]?.source?.gameData);
  const candidates = battles.filter(b => !compatible(b.source?.gameData,b.attribution) || b.attribution?.policySha256 !== policySha256);
  const unmatched = new Set(candidates);
  let anyObserved = false;
  let mechanicObserved = false;
  let legacyBlood = false;
  const observedRules = new Set();

  if (reader.has('buff-events.jsonl')) {
    await reader.eachJsonl('buff-events.jsonl', r => {
      observedRules.add(String(r.buffNo));
      if (RDPS_POLICY.rules[r.buffNo]?.creditProviderId) mechanicObserved = true;
      if (r.buffNo === 1870156 && !Object.hasOwn(r, 'resourceChangeSuccess')) legacyBlood = true;
      if ((hasPersonalRule(r.buffNo) || RDPS_POLICY.rules[r.buffNo] ||
           (RDPS_POLICY.recordedDamage?.enabled && (r.buffNo === RDPS_POLICY.recordedDamage.buffNo || Object.hasOwn(RDPS_POLICY.recordedDamage.seriesModels ?? {}, r.buffNo)))) &&
          r.kind !== 'remove_candidate') {
        const start = Date.parse(r.observedAt);
        if (Number.isFinite(start) && (r.durationSeconds > 0 || (r.durationSeconds === -1 && hasPersonalRule(r.buffNo)))) {
          anyObserved = true;
          const end = r.durationSeconds === -1 ? Number.MAX_SAFE_INTEGER : start + r.durationSeconds * 1000;
          for (const b of unmatched) if (start <= b._endMs && end >= b._startMs) unmatched.delete(b);
        }
      }
    });
  }

  if (!anyObserved) {
    if (!mechanicObserved) return { status: 'not-needed' };
    if (!legacyBlood) {
      const current = battles.every(b => {
        const hash = b.attribution?.policySha256;
        const added = RDPS_POLICY.compatibleWithoutRules?.[hash];
        return hash === policySha256 || (added?.length && added.every(id => !observedRules.has(id)));
      });
      if (current) return { status: 'not-needed' };
    }
    return { status: 'unavailable', message: '历史血祭缺少原始记录，无法恢复触发状态与独立伤害。' };
  }

  const affectedRaw = candidates.filter(b => !unmatched.has(b));
  if (!affectedRaw.length) return { status: 'not-needed' };

  try {
    const sessionId = battles[0].source.sessionId;
    if (battles.some(b => b.source.sessionId !== sessionId || knownGap(b))) throw Error('incomplete-projection');
    const finalStatistics = new Map();
    for (const b of battles) {
      let candidate = null;
      await reader.eachJsonl(`battles/${b.projectionPath}/statistics.jsonl`, row => {
        const next = settledCandidate(b, row); if (next) candidate = next;
      });
      finalStatistics.set(b.id, selectSettledStatistics(b, candidate));
    }
    const affected = affectedRaw.map(({ _startMs, _endMs, ...rest }) => rest);
    const targets = new Map(affected.map(b => [b.clock.startObservedAt, b]));
    const stream = new SimpleRdpsStream(battles[0].source);
    const results = new Map(), series = new Map(), invalidSeriesRoster = new Set();
    const recorded = new RecordedDamageTracker({
      ...RDPS_POLICY.recordedDamage,
      pendingMembership: { ...RDPS_POLICY.recordedDamage?.pendingMembership, enabled: !!RDPS_POLICY.recordedDamage?.pendingMembership?.enabled },
      models: Object.fromEntries(Object.entries(RDPS_POLICY.recordedDamage?.models ?? {}).map(([id, m]) => [id, m.prestart ? { ...m, prestart: { ...m.prestart, enabled: !!m.prestart.enabled } } : m])),
      wholeSource: { ...RDPS_POLICY.recordedDamage?.wholeSource, retainObservedExcluded: !!RDPS_POLICY.recordedDamage?.wholeSource?.retainObservedExcluded, enabled: !!RDPS_POLICY.recordedDamage?.wholeSource?.enabled },
      partition: { ...RDPS_POLICY.recordedDamage?.partition, enabled: !!RDPS_POLICY.recordedDamage?.partition?.enabled },
      seriesModels: RDPS_POLICY.recordedDamage?.seriesModels ?? {},
      enabled: !!RDPS_POLICY.recordedDamage?.enabled,
    });

    // Stream merge by transportRecordOrdinal across sidecars using bounded spill queues on disk?
    // Even simpler: async generator per sidecar!
    async function* sidecarGen(rel, dedupQi = false) {
      if (!reader.has(rel)) return;
      // Use async queue via temporary JSONL/chunk? No: Node fs/gunzip supports async iteration directly!
      // Let's iterate lines directly via a tiny line splitter generator!
      let previous = -1;
      const lastWeak = dedupQi ? new Map() : null;
      const rawStream = await openRawLineGenerator(reader, rel);
      for await (const line of rawStream) {
        if (!line.trim()) continue;
        const r = JSON.parse(line);
        const n = ordinal(r);
        if (!Number.isSafeInteger(n) || n < previous || r.source?.sessionId !== sessionId || (r.source?.gameData!==undefined && isCurrent(r.source.gameData)!==isCurrent(battles[0].source?.gameData))) throw Error('invalid-projection-order');
        previous = n;
        r.transportRecordOrdinal = n;
        if (dedupQi && r.kind === 'target-qi-state' && typeof r.targetActorHash === 'string' && typeof r.weak === 'boolean') {
          if (lastWeak.get(r.targetActorHash) === r.weak) continue;
          lastWeak.set(r.targetActorHash, r.weak);
        } else if (dedupQi) {
          lastWeak.clear();
        }
        yield r;
      }
    }
    async function* statsGen() {
      let previous = -1;
      for (const b of [...battles].sort((a, b) => a._startMs - b._startMs)) {
        for await (const r of sidecarGen(`battles/${b.projectionPath}/statistics.jsonl`)) {
          if (r.transportRecordOrdinal < previous) throw Error('overlapping-battle-statistics');
          previous = r.transportRecordOrdinal;
          yield r;
        }
      }
    }

    const cursors = [
      { it: sidecarGen('attribute-events.jsonl'), method: 'observeAttribute', rank: 0 },
      { it: sidecarGen('buff-events.jsonl'), method: 'observeBuff', rank: 1 },
      { it: sidecarGen('damage-events.jsonl'), method: 'observeDamage', rank: 2 },
      { it: sidecarGen('encounter-events.jsonl', true), method: 'observeEncounter', rank: 3 },
      ...(reader.has('settlement-details.jsonl') ? [{ it: sidecarGen('settlement-details.jsonl'), method: 'observeSettlement', rank: 4 }] : []),
      { it: statsGen(), method: 'observeStatistic', rank: 5 },
    ];
    try {
      for (const c of cursors) c.next = await c.it.next();
      while (true) {
        let best = null;
        for (const c of cursors) {
          if (c.next.done) continue;
          if (!best || c.next.value.transportRecordOrdinal < best.next.value.transportRecordOrdinal ||
              (c.next.value.transportRecordOrdinal === best.next.value.transportRecordOrdinal && c.rank < best.rank)) best = c;
        }
        if (!best) break;
        const row = best.next.value;
        if (best.method === 'observeStatistic' && knownGap(row)) throw Error('incomplete-projection');
        if (best.method === 'observeSettlement') recorded.observeSettlement(row);
        else {
          if (best.method === 'observeBuff') recorded.observeBuff(row);
          const prior = stream.current, count = prior?.hits.length ?? 0;
          stream[best.method](row);
          if (best.method === 'observeDamage') recorded.observeDamage(row, stream, stream.current === prior && (stream.current?.hits.length ?? 0) > count);
        }
        const b = targets.get(stream.current?.startObservedAt);
        if (best.method === 'observeStatistic' && b && Date.parse(row.observedAt) <= Date.parse(finalStatistics.get(b.id).statistics.observedAt)) {
          const current = stream.current, final = finalStatistics.get(b.id).statistics;
          if (!current.endMs && row.observedAt !== final.observedAt) {
            if (RDPS_POLICY.enabled && current.counters && current.npcNo && !stream.error && !current.overflow) {
              const roster = new Set(final.actors.map(a => a.idHash)), actors = current.counters.actors;
              if (actors.length !== roster.size || actors.some(a => !roster.has(a.idHash) || !Number.isFinite(a.damage) || a.damage < 0)) invalidSeriesRoster.add(b.id);
            }
            best.next = await best.it.next();
            continue;
          }
          const s = recorded.apply(stream, stream.snapshot());
          if (s.status === 'estimated') {
            if (!series.has(b.id)) series.set(b.id, []);
            series.get(b.id).push({ observedAt: s.throughObservedAt, status: s.status, actors: s.actors, mechanics: s.mechanics, transfers: s.transfers, model: s.model, policySha256: s.policySha256 });
            if (s.throughObservedAt === final.observedAt) results.set(b.id, s);
          }
        }
        best.next = await best.it.next();
      }
    } finally {
      for (const c of cursors) await c.it.return?.();
    }
    const document = { schemaVersion: 1, revisions: {} }, rejected = [];
    for (const item of affected) {
      const { projectionPath, ...b } = item, result = results.get(b.id);
      const revision = {
        kind: 'saved-decoded-record-replay',
        battleObjectSha256: crypto.createHash('sha256').update(JSON.stringify(b)).digest('hex'),
        result,
        series: series.get(b.id),
        statisticsRecovery: finalStatistics.get(b.id).recovery ?? null,
      };
      const candidate = { schemaVersion: 1, revisions: { [b.id]: revision } };
      if (!invalidSeriesRoster.has(b.id) && attributionRevision(b, candidate, finalStatistics.get(b.id).statistics)) {
        document.revisions[b.id] = revision;
      } else {
        rejected.push(b.id);
      }
    }
    return {
      status: rejected.length ? 'partial' : 'recovered',
      recovered: Object.keys(document.revisions).length,
      rejected,
      revisions: document,
      message: rejected.length ? '部分场次缺少完整归因截止证据，保留原记录。' : null,
    };
  } catch {
    return { status: 'unavailable', message: '破核解算缺少完整、有序的保存记录，保留原伤害；未补造机制贡献。' };
  }
}

async function* openRawLineGenerator(reader, rel) {
  const { createGunzip } = require('node:zlib');
  let input;
  if (reader.kind === 'package') {
    const entry = reader.rawCompressedSlice(rel);
    if (!entry || entry.size === 0) return;
    input = fs.createReadStream(reader.packageInfo.file, { start: entry.offset, end: entry.offset + entry.size - 1 }).pipe(createGunzip());
  } else {
    let full = null;
    for (const cand of [path.join(reader.captureDir, rel), path.join(reader.captureDir, rel + '.gz')]) {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) { full = cand; break; }
    }
    if (!full) return;
    const base = fs.createReadStream(full);
    input = full.endsWith('.gz') ? base.pipe(createGunzip()) : base;
  }
  let carry = null;
  try {
    for await (const chunk of input) {
      const buf = carry ? Buffer.concat([carry, chunk]) : chunk;
      let start = 0;
      while (start < buf.length) {
        const nl = buf.indexOf(10, start);
        if (nl < 0) break;
        let end = nl;
        if (end > start && buf[end - 1] === 13) end--;
        if (end > start) yield buf.toString('utf8', start, end);
        start = nl + 1;
      }
      carry = start < buf.length ? Buffer.from(buf.subarray(start)) : null;
    }
    if (carry && carry.length) {
      try { JSON.parse(carry.toString('utf8')); yield carry.toString('utf8'); } catch {}
    }
  } finally {
    input.destroy();
  }
}

async function buildParsedPackageFromReader(reader, destination, { selectedPaths = null, onProgress = () => {}, warnings = [] } = {}) {
  const { PARSED_MODE, PARSED_META_FILE } = await import('../contracts/import-format.mjs');
  const { REPORT_SCHEMA_VERSION } = await import('../contracts/report.mjs');
  if (reader.mode === PARSED_MODE) throw Error('所选文件已经是预解析报告包，可直接上传。');
  destination = path.resolve(destination);
  if (fs.existsSync(destination)) throw Error('Destination already exists');

  onProgress({ done: 1, total: 10, file: '正在读取战斗索引与首领结果…' });
  const inspected = await inspectReaderBattles(reader);
  const allLoaded = inspected._loaded || [];
  const outcomes = inspected._outcomes || new Map();
  if (!allLoaded.length) throw Error('没有找到可解析的战斗场次');

  const requestedSet = Array.isArray(selectedPaths) && selectedPaths.length ? new Set(selectedPaths) : null;
  const chosen = requestedSet ? allLoaded.filter(x => requestedSet.has(x.entry.path)) : allLoaded;
  if (!chosen.length) throw Error('请至少勾选一场战斗');
  if (requestedSet && chosen.length !== requestedSet.size) throw Error('部分所选战斗不存在，请刷新场次列表');

  const starts = chosen.map(x => ms(x.battle.clock.startObservedAt)).filter(Number.isFinite);
  const ends = chosen.map(x => ms(x.battle.clock.endObservedAt ?? x.battle.statistics?.observedAt)).filter(Number.isFinite);
  if (!starts.length) throw Error('战斗缺少有效开始时间');
  const t0 = Math.min(...starts);
  const endTimeReport = Math.max(...ends, ...starts);
  const rel = iso => ms(iso) - t0;

  onProgress({ done: 2, total: 10, file: '正在本地核算团辅与破核归因…' });
  let recovered = await computeCloudHistoricalAttribution(reader, chosen);
  const historicalAttributionMeta = {
    status: recovered.status,
    message: recovered.message,
    recovered: recovered.recovered,
    bloodBattles: recovered.bloodBattles,
  };
  const savedRevisions = await reader.readJson('attribution-revisions.json', null);
  let revisions = { schemaVersion: 1, revisions: { ...savedRevisions?.revisions, ...recovered.revisions?.revisions } };
  recovered = null;

  await fs.promises.mkdir(path.dirname(destination), { recursive: true });
  const work = await fs.promises.mkdtemp(destination + '.parse-');
  const spillFile = path.join(work, 'fights.spill');
  const spillFd = fs.openSync(spillFile, 'wx+');
  let spillOffset = 0;
  const buffers = new Map(), spills = new Map();

  const writeSpill = buf => {
    let done = 0;
    while (done < buf.length) {
      const n = fs.writeSync(spillFd, buf, done, buf.length - done, spillOffset + done);
      if (!n) throw Error('spill_short_write');
      done += n;
    }
    const at = spillOffset;
    spillOffset += buf.length;
    return [at, buf.length];
  };
  const readSpill = (at, len) => {
    const buf = Buffer.allocUnsafe(len);
    let done = 0;
    while (done < len) {
      const n = fs.readSync(spillFd, buf, done, len - done, at + done);
      if (!n) throw Error('spill_short_read');
      done += n;
    }
    return buf;
  };
  const initSpill = id => {
    buffers.set(id, Object.fromEntries(SPILL_FIELDS.map(k => [k, []])));
    spills.set(id, Object.fromEntries(SPILL_FIELDS.map(k => [k, []])));
  };
  const flushField = (id, field) => {
    const arr = buffers.get(id)[field];
    if (!arr.length) return;
    const raw = v8Serialize(arr);
    arr.length = 0;
    spills.get(id)[field].push(writeSpill(raw));
  };
  const pushSpill = (id, field, item) => {
    const arr = buffers.get(id)[field];
    arr.push(item);
    if (arr.length >= 4096) flushField(id, field);
  };
  const iterateSpillChunks = function* (id, field) {
    flushField(id, field);
    for (const [at, len] of spills.get(id)[field]) {
      yield v8Deserialize(readSpill(at, len));
    }
  };

  const strings = new Map();
  const intern = value => {
    if (typeof value !== 'string') return value;
    const prior = strings.get(value);
    if (prior !== undefined) return prior;
    if (strings.size < 65536) strings.set(value, value);
    return value;
  };
  const retainStrings = value => {
    if (typeof value === 'string') return intern(value);
    if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) value[i] = retainStrings(value[i]);
    } else if (Object.getPrototypeOf(value) === Object.prototype) {
      for (const key of Object.keys(value)) value[key] = retainStrings(value[key]);
    }
    return value;
  };

  try {
    onProgress({ done: 3, total: 10, file: `正在解析 ${chosen.length} 场战斗统计曲线…` });
    const gameData = chosen[0].battle.source?.gameData, currentHD = isCurrent(gameData);
    const fights = [];
    const chosenCompletionEvents = [];
    for (const x of chosen) {
      const b = x.battle;
      const comp = outcomes.get(b.id)?.completionEvent;
      if (comp) chosenCompletionEvents.push(comp);
      const fightId = fights.length + 1;
      initSpill(fightId);
      let sealedCandidate = null, observedSettlement = null, lastSeriesT = null;
      const observedDurations = new Set();
      await reader.eachJsonl(`battles/${x.entry.path}/statistics.jsonl`, r => {
        const candidate = settledCandidate(b, r); if (candidate) sealedCandidate = candidate;
        const duration = observedSettlementCandidate(b, r); if (duration !== null) { observedDurations.add(duration.timeCostSeconds); observedSettlement = duration; }
        const lat = r.lastAuthoritativeTimeCost;
        const t = rel(r.observedAt);
        lastSeriesT = t;
        pushSpill(fightId, 'series', {
          t,
          timeCost: r.timeCostSeconds,
          authoritativeTimeCost: lat && lat.npcNo === r.npcNo ? lat.seconds : null,
          actors: Object.fromEntries((r.actors ?? []).map(a => [a.idHash, [a.damage ?? 0, a.heal ?? 0, a.absorbDmg ?? 0]])),
        });
      });
      flushField(fightId, 'series');
      const selected = selectSettledStatistics(b, sealedCandidate, observedDurations.size === 1 ? observedSettlement : null);
      const finalStatistics = selected.statistics;
      const revision = attributionRevision(b, revisions, finalStatistics);
      if (revision) {
        for (const r of revision.series) pushSpill(fightId, 'attributionSeries', retainStrings({ ...r, t: rel(r.observedAt) }));
      } else if (reader.has(`battles/${x.entry.path}/snapshots.jsonl`)) {
        await reader.eachJsonl(`battles/${x.entry.path}/snapshots.jsonl`, r => {
          const a = compatible(b.source?.gameData,r.attribution) ? retainStrings(r.attribution) : null;
          if (!a) return;
          pushSpill(fightId, 'attributionSeries', {
            t: rel(r.statistics?.observedAt ?? a.publishedAt),
            status: a.status,
            reasons: a.reasons ?? [],
            actors: a.actors ?? null,
            transfers: a.transfers ?? null,
            mechanics: a.mechanics ?? [],
          });
        });
      }
      flushField(fightId, 'attributionSeries');
      const ctx = b.clock.identityContext ?? null;
      const startTime = rel(b.clock.startObservedAt);
      const lastSeen = lastSeriesT !== null ? lastSeriesT : startTime;
      const endTime = b.clock.endObservedAt ? rel(b.clock.endObservedAt) : lastSeen;
      const { name: previewName } = resolveBattleName(b);
      fights.push({
        id: fightId,
        battlePath: x.entry.path,
        battleId: b.id,
        status: b.status,
        outcome: outcomes.get(b.id)?.outcome ?? { result: 'wipe', basis: 'no-kill-evidence-binary-policy' },
        npcNo: b.clock.npcNo,
        dungeonSid: ctx?.dungeonSid ?? null,
        dungeonGameId: ctx?.dungeonGameId ?? null,
        difficulty: battleDifficulty(b, null),
        name: previewName,
        startTime,
        endTime,
        receptionDurationMs: endTime - startTime,
        serverDurationSec: finalStatistics?.timeCostSeconds > 0 ? finalStatistics.timeCostSeconds : null,
        timingBasis: b.clock.timingBasis,
        ended: !!b.clock.endObservedAt,
        startIso: b.clock.startObservedAt,
        npcs: (ctx?.npcs ?? []).map(n => ({ hash: n.actorHash, npcTemplateNo: n.npcTemplateNo ?? null, serialId: n.serialId ?? n.dungeonSerialId ?? null })),
        players: (finalStatistics?.actors ?? []).map(a => a.idHash),
        finalStatistics: finalStatistics ?? null,
        statisticsRecovery: selected.recovery ?? null,
        finalAttribution: retainStrings(revision?.result ?? (compatible(b.source?.gameData,b.attribution) ? b.attribution : null) ?? null),
        settlement: null,
        activityStates: [],
        rdpsBuffIntervals: [],
        preStartHits: 0,
      });
    }
    revisions = null;
    global.gc?.();

    const maxEndBefore = new Array(fights.length).fill(-Infinity);
    for (let i = 1; i < fights.length; i++) maxEndBefore[i] = Math.max(maxEndBefore[i - 1], fights[i - 1].endTime);
    let hintIdx = 0;
    const fightAt = (t, pre = PRE_START_MS) => {
      if (fights.length) {
        const fh = fights[hintIdx];
        if (t >= fh.startTime - pre && t <= fh.endTime + POST_END_MS && maxEndBefore[hintIdx] + POST_END_MS < t) return fh;
        if (hintIdx + 1 < fights.length) {
          const fn = fights[hintIdx + 1];
          if (t >= fn.startTime - pre && t <= fn.endTime + POST_END_MS && maxEndBefore[hintIdx + 1] + POST_END_MS < t) { hintIdx++; return fn; }
        }
      }
      for (let i = 0; i < fights.length; i++) {
        const f = fights[i];
        if (t >= f.startTime - pre && t <= f.endTime + POST_END_MS) { hintIdx = i; return f; }
      }
      return undefined;
    };

    if (reader.has('settlement-details.jsonl')) {
      await reader.eachJsonl('settlement-details.jsonl', r => {
        if (r.kind !== 'server-detailed-settlement') return;
        const anchor = r.encounterContext?.startObservedAt;
        const f = fights.find(x => x.startIso === anchor && x.npcNo === r.encounterContext?.npcNo);
        if (f) {
          f.settlement = {
            observedAt: rel(r.observedAt),
            timeCostSeconds: r.timeCostSeconds,
            actors: r.actors,
            limits: r.limits,
            association: r.encounterContext?.association ?? null,
            payloadSha256: r.payloadSha256,
          };
        }
      });
    }

    onProgress({ done: 5, total: 10, file: '正在本地聚合逐击伤害与治疗事件…' });
    hintIdx = 0;
    if (reader.has('damage-events.jsonl')) {
      await reader.eachJsonl('damage-events.jsonl', r => {
        const t = rel(r.observedAt);
        const f = fightAt(t);
        if (!f) return;
        if (t < f.startTime) {
          f.preStartHits++;
          const own = f.npcs.some(n => n.hash === r.targetActorHash || n.hash === r.sourceActorHash);
          if (!own) return;
        }
        pushSpill(f.id, 'hits', {
          t,
          s: intern(r.sourceActorHash),
          d: intern(r.targetActorHash),
          a: Number(r.rawSkillId),
          cp: r.rawCalcpointId != null ? Number(r.rawCalcpointId) : null,
          ...(currentHD&&Number.isSafeInteger(r.currentKungfu)?{currentKungfu:r.currentKungfu}:{}),
          amt: r.amount,
          hurt: r.hurt,
          ht: hitType(r.damageFlags),
          buffDmg: Number.isSafeInteger(Number(r.damageFlags)) ? !!(Number(r.damageFlags) & 524288) : null,
          seq: r.sequence,
          ord: r.transportRecordOrdinal,
        });
      });
    }

    hintIdx = 0;
    if (reader.has('auxiliary-number-tips.jsonl')) {
      await reader.eachJsonl('auxiliary-number-tips.jsonl', r => {
        if (r.resource !== 'hp' || !/heal/.test(r.kind)) return;
        const t = rel(r.observedAt), f = fightAt(t, 0);
        if (f) pushSpill(f.id, 'heals', { t, s: intern(r.sourceActorHash), d: intern(r.targetActorHash), a: Number(r.rawSkillId), amt: r.amount });
      }, { rawIncludes: 'heal' });
    }

    onProgress({ done: 7, total: 10, file: '正在本地计算增益覆盖与活跃区间…' });
    const sessionId = chosen[0].battle.source?.sessionId ?? null;
    const lastTarget = new Map();
    const { POLICY: RDPS_POLICY } = forGameData(gameData);
    const rdpsTimeline = new SimpleRdpsStream({ sessionId, gameData });
    const activityTracker = createActivityTracker();
    hintIdx = 0;
    if (reader.has('buff-events.jsonl')) {
      await reader.eachJsonl('buff-events.jsonl', r => {
        activityTracker.observe(r);
        if (RDPS_POLICY.rules[r.buffNo] || r.kind === 'remove_candidate' || /clear|aoi|leave/.test(r.kind ?? '')) rdpsTimeline.observeBuff(r);
        let target = r.targetActorHash;
        if (target) lastTarget.set(intern(r.buffInstanceHash), intern(target));
        else target = lastTarget.get(r.buffInstanceHash);
        const t = rel(r.observedAt), f = fightAt(t, 60000);
        if (!f || !target) return;
        pushSpill(f.id, 'buffRows', {
          t,
          k: intern(r.kind),
          i: intern(r.buffInstanceHash),
          d: intern(target),
          dc: intern(r.targetClass),
          n: r.buffNo,
          lv: r.level,
          ...(currentHD&&Number.isSafeInteger(r.charge_level)&&r.charge_level>0?{stacks:r.charge_level}:{}),
          s: intern(r.sourceActorHash),
          dur: r.durationSeconds,
          st: r.startTimestampSeconds,
          ord: r.transportRecordOrdinal,
          sk: intern(r.skill_id),
        });
      });
    }
    lastTarget.clear();
    for (const f of fights) {
      flushField(f.id, 'buffRows');
      // Roster repair before difficulty check? Note ingest.mjs runs observedDifficulty before roster repair, matching exact order!
      const observed = observedDifficulty(rdpsTimeline.buffHistory, { startMs: t0 + f.startTime, endMs: t0 + f.endTime, players: f.players });
      if (observed.mode === 'challenge') f.difficulty = observed;
      f.name = difficultyName(f.name, f.difficulty);
      f.activityStates = activityTracker.pairs
        .filter(p => p.start >= t0 + f.startTime && p.end <= t0 + f.endTime)
        .map(p => ({ ...p, start: p.start - t0, end: p.end - t0 }));
      f.rdpsBuffIntervals = rdpsTimeline.buffHistory
        .filter(iv => iv.startMs < t0 + f.endTime && iv.endMs > t0 + f.startTime)
        .map(iv => ({ ...iv, start: Math.max(f.startTime, iv.startMs - t0), end: Math.min(f.endTime, iv.endMs - t0) }));
    }
    rdpsTimeline.buffHistory.length = 0;
    activityTracker.pairs.length = 0;

    onProgress({ done: 8, total: 10, file: '正在本地聚合真气、精元与属性状态…' });
    if (reader.has('resource-states.jsonl')) {
      await reader.eachJsonl('resource-states.jsonl', row => {
        if (row.kind !== 'observed-resource-state' || ![2, 16].includes(row.resourceId) || !Number.isFinite(row.value) || row.value < 0) return;
        if (!['confirmed', 'candidate'].includes(row.mappingStatus)) return;
        const t = rel(row.observedAt);
        const f = fights.find(x => t >= x.startTime && t <= x.endTime);
        if (f) pushSpill(f.id, 'resources', retainStrings({ ...row, t }));
      }, { rawIncludes: 'observed-resource-state' });
    }

    hintIdx = 0;
    if (reader.has('encounter-events.jsonl')) {
      await reader.eachJsonl('encounter-events.jsonl', r => {
        if (r.kind !== 'target-qi-state') return;
        const t = rel(r.observedAt), f = fightAt(t, 0);
        if (f) pushSpill(f.id, 'qi', { t, d: intern(r.targetActorHash), qi: r.currentQi, weak: !!r.weak });
      }, { rawIncludes: 'target-qi-state' });
    }

    hintIdx = 0;
    if (reader.has('attribute-events.jsonl')) {
      await reader.eachJsonl('attribute-events.jsonl', r => {
        if (r.status !== 'decoded-observation') return;
        const t = rel(r.observedAt), f = fightAt(t, 0);
        if (f) pushSpill(f.id, 'attributes', { t, d: intern(r.targetActorHash), attr: intern(r.attribute), v: r.value, initial: !!r.initial });
      }, { rawIncludes: 'decoded-observation' });
    }

    for (const f of fights) for (const field of SPILL_FIELDS) flushField(f.id, field);
    strings.clear();
    global.gc?.();

    // Assemble compact .parsed.yylogs archive
    onProgress({ done: 9, total: 10, file: '正在封装轻量预解析报告包…' });
    const payload = path.join(work, 'payload');
    const manifest = { format: 'yysls-upload', version: 1, mode: PARSED_MODE, parserVersion: 1, files: [] };

    const plan = ['battles/index.jsonl'];
    for (const x of chosen) plan.push(`battles/${x.entry.path}/battle.json`);
    if (reader.has('identities.json')) plan.push('identities.json');
    if (chosenCompletionEvents.length) plan.push('fight-outcome-events.jsonl');
    plan.push(PARSED_META_FILE);
    for (const f of fights) plan.push(`parsed/fights/${f.id}.jsonl`);
    plan.sort((a, b) => a.localeCompare(b));

    for (const memberRel of plan) {
      const entry = await writeGzipMember(work, payload, memberRel, async write => {
        if (memberRel === 'battles/index.jsonl') {
          for (const x of chosen) await write(JSON.stringify(x.entry) + '\n');
          return;
        }
        if (memberRel.startsWith('battles/') && memberRel.endsWith('/battle.json')) {
          const obj = await reader.readJson(memberRel);
          await write(JSON.stringify(obj));
          return;
        }
        if (memberRel === 'identities.json') {
          const obj = await reader.readJson('identities.json', { names: [] });
          await write(JSON.stringify(obj));
          return;
        }
        if (memberRel === 'fight-outcome-events.jsonl') {
          const sorted = [...chosenCompletionEvents].sort((a, b) => (a.transportRecordOrdinal ?? 0) - (b.transportRecordOrdinal ?? 0) || Date.parse(a.observedAt) - Date.parse(b.observedAt));
          for (const ev of sorted) await write(JSON.stringify(ev) + '\n');
          return;
        }
        if (memberRel === PARSED_META_FILE) {
          const doc = {
            schemaVersion: REPORT_SCHEMA_VERSION,
            parserVersion: 1,
            sessionId,
            startTime: t0,
            endTime: endTimeReport,
            fightCount: fights.length,
            historicalAttribution: historicalAttributionMeta,
            fights: fights.map(f => ({
              id: f.id,
              battlePath: f.battlePath,
              battleId: f.battleId,
              name: f.name,
              difficulty: f.difficulty,
              outcome: f.outcome,
              npcNo: f.npcNo,
              dungeonSid: f.dungeonSid,
              dungeonGameId: f.dungeonGameId,
              startTime: f.startTime,
              endTime: f.endTime,
              serverDurationSec: f.serverDurationSec,
              ended: f.ended,
              startIso: f.startIso,
              players: f.players,
            })),
          };
          await write(JSON.stringify(doc));
          return;
        }
        const mFight = /^parsed\/fights\/([1-9]\d{0,3})\.jsonl$/.exec(memberRel);
        if (mFight) {
          const fid = Number(mFight[1]);
          const f = fights[fid - 1];
          const { battlePath, ...fightBase } = f;
          await write(JSON.stringify({ section: 'head', fight: fightBase }) + '\n');
          for (const field of SPILL_FIELDS) {
            const prefix = `{"section":${JSON.stringify(field)},"items":[`;
            const baseBytes = Buffer.byteLength(prefix, 'utf8') + 3;
            let batch = [];
            let batchBytes = baseBytes;
            const flushBatch = async () => {
              if (!batch.length) return;
              await write(prefix + batch.join(',') + ']}\n');
              batch = [];
              batchBytes = baseBytes;
            };
            for (const chunkArr of iterateSpillChunks(fid, field)) {
              for (let i = 0; i < chunkArr.length; i++) {
                const itemJson = JSON.stringify(chunkArr[i]);
                const itemLen = Buffer.byteLength(itemJson, 'utf8');
                const needed = itemLen + (batch.length ? 1 : 0);
                if (batch.length > 0 && (batch.length >= SECTION_CHUNK_SIZE || batchBytes + needed > MAX_SECTION_LINE_BYTES)) {
                  await flushBatch();
                }
                batch.push(itemJson);
                batchBytes += itemLen + (batch.length > 1 ? 1 : 0);
              }
            }
            await flushBatch();
          }
        }
      });
      manifest.files.push(entry);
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
    onProgress({ done: 10, total: 10, file: '本地预解析完成' });
    return {
      path: destination,
      mode: PARSED_MODE,
      files: manifest.files.length,
      rawBytes: manifest.files.reduce((n, f) => n + f.rawSize, 0),
      bytes: fs.statSync(destination).size,
      selectedFights: chosen.length,
      totalFights: allLoaded.length,
      manifest,
      warnings,
    };
  } finally {
    try { fs.closeSync(spillFd); } catch {}
    await fs.promises.rm(work, { recursive: true, force: true });
  }
}

async function createParsedSessionPackage(session, destination, { selectedPaths = null, recoverTail = true, onProgress = () => {} } = {}) {
  const original = session.originalCapture || session.capture;
  const warnings = [];
  if (requiresSchemaRepair(original)) {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'yylogs-reparse-'));
    try {
      onProgress({ done: 0, total: 10, file: '正在从原始日志修复字段字典，请稍候' });
      const repaired = await replayCapture(original, scratch);
      const reader = await openSourceReader(repaired, { recoverTail, warnings });
      return await buildParsedPackageFromReader(reader, destination, { selectedPaths, onProgress, warnings });
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }
  if (session.statisticsOnly) {
    const { packageSession } = require('../storage/recover-statistics.cjs');
    const tmpPkg = path.join(os.tmpdir(), `yylogs-stat-parse-${crypto.randomUUID()}.yylogs`);
    try {
      await packageSession(session, tmpPkg, { recoverTail, onProgress });
      const reader = await openSourceReader(tmpPkg, { warnings });
      return await buildParsedPackageFromReader(reader, destination, { selectedPaths, onProgress, warnings });
    } finally {
      fs.rmSync(tmpPkg, { force: true });
    }
  }
  const reader = await openSourceReader(session.capture, { recoverTail, warnings });
  return await buildParsedPackageFromReader(reader, destination, { selectedPaths, onProgress, warnings });
}

async function createParsedFromPackageFile(sourceFile, destination, { selectedPaths = null, onProgress = () => {} } = {}) {
  const warnings = [];
  const reader = await openSourceReader(sourceFile, { warnings });
  return await buildParsedPackageFromReader(reader, destination, { selectedPaths, onProgress, warnings });
}

module.exports = {
  createParsedSessionPackage,
  createParsedFromPackageFile,
};
