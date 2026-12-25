'use strict';
// State is derived only from the observed target, instance and reception order.
// Previously admitted hits and interval records must never mutate on a refresh.
function linkStacks(stream,next,prior,rule,t) {
  if (!rule?.stackChain) return;
  const active = b => b && b.targetActorHash===next.targetActorHash && b.expiresMs>t;
  const isBase = b => b?.buffNo===stream.stackPolicy.regular;
  const upgraded = rule.stackChain==='upgraded';
  const same = active(prior) && (prior.buffNo===next.buffNo || (upgraded && isBase(prior))) ? prior : null;
  const incoming = next.sourceActorHash;
  let before = same;
  if (upgraded) {
    const linked = [];
    for (const [key,b] of stream.buffs) if (active(b) && isBase(b)) {
      if (b!==same) linked.push(b);
      // A consumed ordinary instance must not reappear after 固 is removed.
      if (b!==prior) { stream.closeHistoryInterval(key,t); stream.buffs.delete(key); }
    }
    const removed = stream.justRemoved;
    if (!before && !linked.length && removed?.t===t && removed.ordinal===next.transportRecordOrdinal &&
        active(removed.buff) && isBase(removed.buff)) linked.push(removed.buff);
    stream.justRemoved = null;
    if (!before && linked.length===1) before = linked[0];
    next.chainProviders = linked.flatMap(providers);
  }
  const n = next.charge_level;
  if (!Number.isInteger(n)||n<1||n>rule.maxStacks) return;
  const previous = before?.charge_level;
  const known = [...new Set([...(before?providers(before):[]),...(next.chainProviders||[]),incoming].filter(Boolean))];
  const snapshot = next.initial || next.kind==='snapshot';
  let parts = null;
  if (before && Number.isInteger(previous) && previous>0 && before.stackParts) {
    const sameInstance = before.buffInstanceHash===next.buffInstanceHash &&
      Number.isFinite(next.rawStartTimestamp) && next.rawStartTimestamp===before.rawStartTimestamp;
    if ((!snapshot || sameInstance) && n===previous && known.every(k=>before.stackParts.some(([p])=>k===p))) parts = before.stackParts;
    // A single newly observed layer has one known author. A batched jump
    // cannot prove which author contributed each intervening layer.
    if (!snapshot && n===previous+1 && incoming && known.every(k=>k===incoming || before.stackParts.some(([p])=>k===p))) {
      const tally = new Map(before.stackParts);
      tally.set(incoming,(tally.get(incoming)||0)+1);
      parts = [...tally];
    }
  }
  if ((!upgraded || n===1) && incoming && (n===1 || (!next.ambiguousStackOwner && known.length===1))) parts = [[incoming,n]];
  if (parts) {
    next.stackParts = parts;
    next.chainProviders = parts.map(([p])=>p);
  } else next.chainProviders = known;
  if (upgraded && next.chainProviders.length) next.ambiguousStackOwner = false;
}
function providers(e) {
  return e.chainProviders || [e.sourceActorHash].filter(Boolean);
}
function normalizeChain(effects,target,policy,issues) {
  const {regular,upgraded} = policy.attributionDecisions.external.huanming;
  const relevant = e => e.targetActorHash===target && (e.buffNo===upgraded||e.buffNo===regular);
  if (!effects.some(e=>e.buffNo===upgraded && relevant(e))) return effects;
  const members = effects.filter(relevant);
  const chain = members.filter(e=>e.buffNo===upgraded);
  const others = effects.filter(e=>!relevant(e));
  const owners = [...new Set(members.flatMap(providers).filter(p=>typeof p==='string'&&p))].sort();
  const total = chain[0].charge_level;
  const max = policy.rules[upgraded].maxStacks;
  if (!Number.isInteger(total) || total<1 || total>max || chain.some(e=>e.charge_level!==total)) {
    issues.push('unknown_stacks:'+upgraded);
    return others;
  }
  if (!owners.length) { issues.push('missing_provider:huanming'); return others; }
  let parts = chain.length===1 ? chain[0].stackParts : null;
  if (!parts || parts.length!==owners.length || parts.some(([id,n])=>!owners.includes(id)||!Number.isInteger(n)||n<1) ||
      parts.reduce((s,[,n])=>s+n,0)!==total) {
    parts = owners.map(id=>[id,total/owners.length]);
    issues.push('huanming_equal_confirmed_providers:'+owners.length);
  }
  return [...others,{...chain[0],ambiguousStackOwner:false,sourceActorHash:parts[0][0],stackParts:parts}];
}
function missingTargetBonus(rule,effects,target,continuous,issues,buffNo) {
  if (!rule.absentTargetBuff || effects.some(b=>b.targetActorHash===target && b.buffNo===rule.absentTargetBuff)) return 0;
  if (continuous===true) return rule.absentRate;
  issues.push('target_buff_absence_unknown:'+buffNo);
  return 0;
}
function collectTyped(list,e,context) {
  const {personalBuffs,rawCalcpointId,schemaPreset,effects,sourceActorHash,issues,observedPersonal} = context;
  const r = e.rule;
  let rate = r.rate;
  if (r.tags) {
    const states = r.tags.map(tag=>personalBuffs.calcpointHasTag(rawCalcpointId,tag,schemaPreset));
    if (states.includes(true)) {
      rate += r.tagRate;
      if (effects.some(b=>b.targetActorHash===sourceActorHash && b.buffNo===r.attackerBuff)) {
        for (const channel of Object.keys(observedPersonal.typedDamage)) {
          observedPersonal.typedDamage[channel] += r.personalRate;
        }
        observedPersonal.entries.push({buffNo:r.attackerBuff,viaBuffNo:e.buffNo,name:r.personalName,
          pool:'typedDamage',channel:'all',rate:r.personalRate,sourceActorHash,conditionBasis:'attacker-buff-and-target-tag'});
      }
    } else if (states.includes(null)) issues.push('typed_damage_tag_unknown:'+e.buffNo);
  }
  list.push({e,rate});
}
// SCALE is additive per damage channel. Weight the channel-specific fractions
// removed from the observed hit, then participate once in the existing split.
function typedPool({list,personal,school,composition,pools,sourceActorHash,entry,issues}) {
  const ext = list.filter(x=>x.e.sourceActorHash!==sourceActorHash);
  const sum = xs=>xs.reduce((n,x)=>n+x.rate,0);
  const externalSum = sum(ext), self = sum(list.filter(x=>x.e.sourceActorHash===sourceActorHash));
  for (const [channel,n] of Object.entries(personal.typedDamage)) if (n+self>0)
    pools.push({id:'typed-damage-'+channel,baseline:1+n+self,externalSum:0,logGain:0,entries:[]});
  if (!externalSum) return;
  const base = k=>1+self+personal.typedDamage[k];
  const fraction = k=>externalSum/(base(k)+externalSum);
  let removed;
  if (composition && school?.channel) {
    removed = fraction('physical')*composition.physical+fraction(school.channel)*composition.attribute;
  } else if (new Set(Object.values(personal.typedDamage)).size===1) removed = fraction('physical');
  else { issues.push('typed_damage_school_unknown'); return; }
  pools.push({id:'typed-damage',baseline:externalSum*(1/removed-1),externalSum,logGain:-Math.log1p(-removed),
    entries:ext.map(x=>entry(x.e,x.rate/externalSum))});
}
module.exports = {linkStacks,normalizeChain,missingTargetBonus,collectTyped,typedPool};
