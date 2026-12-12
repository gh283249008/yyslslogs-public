'use strict';
// Read only the existing target resource and monitor projections. Each ledger
// advances independently, so match extension instances to the current zero.
const { bossQi } = require('../config/encounter-display-names.json');
const { baseMs, extensionMsPerStack, maxStacksByBuff } = bossQi;
const positive = n => Number.isSafeInteger(n) && n > 0;
if (!positive(baseMs) || !positive(extensionMsPerStack) || !Object.keys(maxStacksByBuff).length ||
    !Object.entries(maxStacksByBuff).every(([id, limit]) => positive(Number(id)) && positive(limit))) {
  throw Error('invalid_boss_qi');
}

class BossQi {
  constructor(limit) {
    this.limit = limit;
    this.values = new Map();
    this.marks = new Map();
  }

  set(map, key, value) {
    if (!map.has(key) && map.size >= this.limit) map.delete(map.keys().next().value);
    map.set(key, value);
  }

  invalidate(actor, ordinal) {
    for (const map of [this.values, this.marks]) {
      if (!actor && !positive(ordinal)) {
        map.clear();
        continue;
      }
      for (const key of actor ? [actor] : map.keys()) {
        // An older gap on another stream must not erase a newer observation.
        if (!(map.get(key)?.ordinal > ordinal)) map.delete(key);
      }
    }
  }

  resource(event) {
    const { targetActorHash: actor, currentQi: current, transportRecordOrdinal: ordinal } = event;
    if (!actor) return;
    const old = this.values.get(actor);
    if (old?.ordinal > ordinal) return;
    if (!Number.isFinite(current) || current < 0) {
      this.invalidate(actor, ordinal);
      return;
    }
    // The parser emits weak=true only after a positive capacity was observed.
    // An initial zero is also used by NPCs with no qi resource.
    const weak = current === 0 && event.weak === true && !event.initial;
    const start = weak && old?.weak ? old.start : Date.parse(event.observedAt);
    this.set(this.values, actor, { current, ordinal, weak, start });
  }

  monitor(event) {
    const { targetActorHash: actor, transportRecordOrdinal: ordinal,
      buffNo, buffInstanceHash: id, charge_level: stacks, kind, bag } = event;
    if (kind === 'monitor_invalidate') {
      if (bag && bag !== 'ac_buffs') return;
      if (event.reason === 'bag_snapshot') this.marks.delete(actor);
      else this.invalidate(actor, ordinal);
      return;
    }
    if (!actor || !id || bag !== 'ac_buffs' || event.targetClass !== 'Npc' ||
        !positive(buffNo) || !Object.hasOwn(maxStacksByBuff, buffNo)) return;
    const previous = this.marks.get(actor);
    if (previous?.ordinal > ordinal) return;
    const instances = previous?.instances || new Map();
    if (kind === 'remove_candidate') {
      instances.delete(id);
    } else if (['apply_candidate', 'snapshot', 'update', 'field_patch'].includes(kind)) {
      if (kind === 'field_patch' && !Object.hasOwn(event.changes || {}, 'charge_level')) return;
      // Updates contain absolute charge_level. Never add deltas or use skill level.
      const valid = Number.isInteger(stacks) && stacks >= 0 && stacks <= maxStacksByBuff[buffNo];
      this.set(instances, id, { at: Date.parse(event.observedAt), stacks: valid ? stacks : null });
    } else return;
    if (instances.size) this.set(this.marks, actor, { ordinal, instances });
    else this.marks.delete(actor);
  }

  read(actor, inBattle, now) {
    const value = this.values.get(actor);
    if (!value) return null;
    if (value.current > 0) return { current: value.current, weak: false };
    if (!inBattle || !value.weak) return null;
    const { start } = value;
    const weak = { current: 0, weak: true };
    if (!Number.isFinite(start) || now < start) return weak;
    const instances = this.marks.get(actor)?.instances;
    const marks = instances ? [...instances.values()].filter(m => m.at >= start && m.at <= now) : [];
    // No confirmed stacking rule for multiple simultaneous extension instances.
    if (marks.length > 1 || marks[0]?.stacks === null) return weak;
    const extraMs = (marks[0]?.stacks ?? 0) * extensionMsPerStack;
    const remaining = baseMs + extraMs - (now - start);
    // Expiry alone does not prove that qi has recovered.
    if (remaining <= 0) return weak;
    return { ...weak, extraMs, remainingTenths: Math.ceil(remaining / 100) };
  }
}

module.exports = { BossQi };
