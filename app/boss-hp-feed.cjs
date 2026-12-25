'use strict';
// Presentation-only Boss HP state feed from passive encounter & attribute JSONL ledgers.
// Never estimates HP from damage or alters targetBoss attribution / historical ledgers.
const fs = require('node:fs');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');

const { hpReading, splitReading } = require('./boss-hp-split.cjs');
const { BossQi } = require('./boss-qi.cjs');
const scopedCatalog = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '../evidence/p1/encounter-retest/scoped-catalog.json'), 'utf8')
);
const displayCatalog = require('../config/encounter-display-names.json');
const schemaProfiles = require('../config/schema-profiles.json');
const { resolveEncounterDisplayIdentity } = require('../modules/domain/encounter-display-name.cjs');
const { normalizeGameData } = require('../modules/domain/game-data-version.cjs');
const { difficultyName } = require('../modules/domain/encounter-difficulty.cjs');

const VALIDATED_PRESETS = new Set(Object.values(schemaProfiles.profiles).map(p => p.count));
const MAX_CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_SPACES = 64;
const MAX_ACTORS = 4096;

class JsonlTailReader {
  constructor(filePath) {
    this.file = filePath;
    this.reset();
  }
  reset() {
    this.offset = 0;
    this.partial = '';
    this.decoder = new StringDecoder('utf8');
    this.identity = null;
    this.catchingUp = false;
  }
  read(onRow, onReset) {
    let stat;
    try {
      stat = fs.statSync(this.file);
    } catch (err) {
      if (err.code === 'ENOENT') {
        this.catchingUp = false;
        return;
      }
      throw err;
    }
    const id = `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
    if ((this.identity !== null && id !== this.identity) || stat.size < this.offset) {
      this.reset();
      this.identity = id;
      if (onReset) onReset();
    } else {
      this.identity = id;
    }
    if (stat.size === this.offset) {
      this.catchingUp = false;
      return;
    }
    const length = Math.min(MAX_CHUNK_BYTES, stat.size - this.offset);
    const buffer = Buffer.allocUnsafe(length);
    const fd = fs.openSync(this.file, 'r');
    try {
      const got = fs.readSync(fd, buffer, 0, length, this.offset);
      const text = this.partial + this.decoder.write(buffer.subarray(0, got));
      const rows = text.split(/\r?\n/);
      this.partial = rows.pop();
      this.offset += got;
      for (const row of rows) {
        if (!row.trim()) continue;
        try {
          onRow(JSON.parse(row));
        } catch {
          // Malformed evidence rows cannot create UI state.
        }
      }
      this.catchingUp = this.offset < stat.size;
    } finally {
      fs.closeSync(fd);
    }
  }
}

function matchPrePullCatalogCandidates(space, gameData) {
  if (!space || !VALIDATED_PRESETS.has(space.preset) || !Array.isArray(space.npcs)) return null;
  const matchedActors = [];
  const matchedNames = new Set();

  for (const entry of scopedCatalog.entries) {
    const m = entry.match;
    if (space.dungeonSid !== m.dungeonSid || space.dungeonGameId !== m.dungeonGameId) continue;
    for (const npc of space.npcs) {
      if (['npcTemplateNo', 'customValueId', 'serialId', 'dungeonSerialId'].every(k => npc[k] === m[k])) {
        matchedActors.push(npc.actorHash);
        matchedNames.add(entry.bossName);
      }
    }
  }
  if (matchedActors.length > 0) {
    return matchedNames.size === 1 ? { actors: [...new Set(matchedActors)], bossName: [...matchedNames][0] } : null;
  }

  const marker = normalizeGameData(gameData);
  const profile = marker?.manifestSha256 && displayCatalog.profiles[marker.manifestSha256];
  if (!profile || !profile.schemaProfileIds.some(id => schemaProfiles.profiles[id]?.count === space.preset)) {
    return null;
  }
  for (const entry of profile.entries) {
    const m = entry.match;
    if (space.dungeonSid !== m.dungeonSid || space.dungeonGameId !== m.dungeonGameId) continue;
    for (const npc of space.npcs) {
      const ok = ['npcTemplateNo', 'customValueId', 'serialId', 'dungeonSerialId'].every(k =>
        k === 'customValueId' && m[k] === null ? !Object.hasOwn(npc, k) : npc[k] === m[k]
      );
      if (ok) {
        matchedActors.push(npc.actorHash);
        matchedNames.add(difficultyName(entry.bossName, entry.difficulty));
      }
    }
  }
  return matchedActors.length > 0 && matchedNames.size === 1
    ? { actors: [...new Set(matchedActors)], bossName: [...matchedNames][0] }
    : null;
}

class BossHpFeed {
  constructor(latestPath) {
    this.setSource(latestPath);
  }

  setSource(latestPath) {
    this.latestPath = path.resolve(latestPath);
    const dir = path.dirname(this.latestPath);
    this.dir = dir;
    this.encounterReader = new JsonlTailReader(path.join(dir, 'encounter-events.jsonl'));
    this.attributeReader = new JsonlTailReader(path.join(dir, 'attribute-events.jsonl'));
    this.monitorReader = new JsonlTailReader(path.join(dir, 'monitor-events.jsonl'));
    this.manifestGameDataLoaded = false;
    this.manifestGameData = undefined;
    this.resetState();
  }

  resetState() {
    this.sessionId = null;
    this.seenSessions = new Set();
    this.spaces = new Map();
    this.currentSpaceHash = null;
    this.actors = new Map();
    this.qi = new BossQi(MAX_ACTORS);
    this.interrupted = false;
  }

  _acceptSession(sessionId) {
    if (!sessionId) return true;
    if (this.sessionId === sessionId) return true;
    if (this.seenSessions.has(sessionId)) return false;
    if (this.sessionId) {
      this.qi.invalidate();
      this.seenSessions.add(this.sessionId);
      if (this.seenSessions.size > 64) {
        this.seenSessions.delete(this.seenSessions.values().next().value);
      }
      this.spaces.clear();
      this.currentSpaceHash = null;
      this.actors.clear();
      this.interrupted = false;
    }
    this.sessionId = sessionId;
    return true;
  }

  _ensureSpace(spaceHash) {
    if (!spaceHash) return null;
    if (!this.spaces.has(spaceHash)) {
      if (this.spaces.size >= MAX_SPACES) {
        const oldest = this.spaces.keys().next().value;
        this.spaces.delete(oldest);
      }
      this.spaces.set(spaceHash, {
        spaceHash,
        dungeonSid: undefined,
        dungeonGameId: undefined,
        npcs: [],
        preset: null,
        bossBattleSeen: false,
        battleActive: false,
        dungeonCompleted: false,
        lastOrdinal: 0,
      });
    }
    return this.spaces.get(spaceHash);
  }

  _applyIdentityContext(space, ctx, ord = null) {
    if (!space || !ctx) return;
    if (ctx.dungeonSid !== undefined) space.dungeonSid = ctx.dungeonSid;
    if (ctx.dungeonGameId !== undefined) space.dungeonGameId = ctx.dungeonGameId;
    if (Array.isArray(ctx.npcs)) space.npcs = ctx.npcs;
    if (Number.isInteger(ctx.preset)) space.preset = ctx.preset;
    if (typeof ord === 'number' && Number.isFinite(ord) && ord > space.lastOrdinal) {
      space.lastOrdinal = ord;
    }
  }

  consumeEncounter(event) {
    if (!event || typeof event !== 'object') return;
    if (!this._acceptSession(event.source?.sessionId)) return;
    const ord = typeof event.transportRecordOrdinal === 'number' ? event.transportRecordOrdinal : null;
    if (event.kind === 'target-qi-state') return this.qi.resource(event);
    if (event.kind === 'encounter-identity' && event.spaceHash) {
      const space = this._ensureSpace(event.spaceHash);
      this._applyIdentityContext(space, event, ord);
      return;
    }
    if (event.kind === 'boss-battle-state' && event.spaceHash) {
      const space = this._ensureSpace(event.spaceHash);
      space.bossBattleSeen = true;
      if (!event.active && space.battleActive) {
        for (const npc of space.npcs) if (npc.actorHash) this.qi.invalidate(npc.actorHash, ord);
      }
      space.battleActive = Boolean(event.active);
      if (event.active) space.dungeonCompleted = false;
      if (typeof ord === 'number' && ord > space.lastOrdinal) space.lastOrdinal = ord;
      if (event.identityContext) this._applyIdentityContext(space, event.identityContext, ord);
      this.currentSpaceHash = event.spaceHash;
      this.interrupted = false;
      return;
    }
    if (event.kind === 'dungeon-completed' && event.spaceHash) {
      const space = this._ensureSpace(event.spaceHash);
      space.dungeonCompleted = true;
      if (event.identityContext) this._applyIdentityContext(space, event.identityContext, ord);
    }
  }

  _invalidateSpacesUpToOrdinal(gapOrd) {
    if (typeof gapOrd !== 'number' || !Number.isFinite(gapOrd)) {
      this.spaces.clear();
      this.currentSpaceHash = null;
      return;
    }
    for (const [sh, sp] of this.spaces) {
      if (sp.lastOrdinal <= gapOrd) {
        this.spaces.delete(sh);
        if (this.currentSpaceHash === sh) this.currentSpaceHash = null;
      }
    }
  }

  consumeAttribute(event) {
    if (!event || typeof event !== 'object') return;
    if (!this._acceptSession(event.source?.sessionId)) return;
    if (event.status === 'invalidated') {
      if (event.reason === 'transport_gap' || event.reason === 'guid_rebound' ||
          (typeof event.reason === 'string' && event.reason.startsWith('observed_aoi_'))) {
        this.qi.invalidate(event.targetActorHash, event.transportRecordOrdinal);
      }
      const actor = event.targetActorHash;
      if (!actor) {
        this.actors.clear();
        if (event.reason === 'transport_gap') {
          this._invalidateSpacesUpToOrdinal(event.transportRecordOrdinal);
          this.interrupted = true;
        }
        return;
      }
      const existing = this.actors.get(actor);
      if (existing) {
        existing.hp = null;
        existing.hpMax = null;
        if (typeof event.reason === 'string' && (event.reason.startsWith('observed_aoi_') || event.reason === 'guid_rebound')) {
          existing.inAoi = false;
        }
      }
      return;
    }
    if (event.attribute !== 'HP' && event.attribute !== 'HP_MAX') return;
    const actor = event.targetActorHash;
    if (!actor) return;
    if (event.targetClass && event.targetClass !== 'Npc') return;

    let state = this.actors.get(actor);
    if (!state) {
      if (this.actors.size >= MAX_ACTORS) this.actors.clear();
      state = { hp: null, hpMax: null, inAoi: true, lastOrdinal: 0, observedAt: null };
      this.actors.set(actor, state);
    }
    if (event.status === 'decoded-observation' && typeof event.value === 'number' && Number.isFinite(event.value) && event.value >= 0) {
      state.inAoi = true;
      if (event.attribute === 'HP') state.hp = event.value;
      else state.hpMax = event.value;
      const ord = event.transportRecordOrdinal ?? event.sequence;
      if (typeof ord === 'number' && Number.isFinite(ord)) state.lastOrdinal = ord;
      if (event.observedAt) state.observedAt = event.observedAt;
      this.interrupted = false;
    } else {
      if (event.attribute === 'HP') state.hp = null;
      else state.hpMax = null;
    }
  }

  consumeMonitor(event) {
    if (!event || typeof event !== 'object') return;
    if (!this._acceptSession(event.source?.sessionId)) return;
    this.qi.monitor(event);
    if (event.kind === 'monitor_invalidate' && !event.targetActorHash) {
      if (event.reason === 'session_end') {
        this.actors.clear();
        this.spaces.clear();
        this.currentSpaceHash = null;
        this.interrupted = true;
      } else if (event.reason === 'transport_gap') {
        this._invalidateSpacesUpToOrdinal(event.transportRecordOrdinal);
        if (!this.currentSpaceHash) this.interrupted = true;
      }
    }
  }

  _readGameData(snapshot) {
    if (snapshot?.source?.gameData !== undefined && (!this.sessionId || snapshot.source?.sessionId === this.sessionId)) {
      return snapshot.source.gameData;
    }
    if (!this.manifestGameDataLoaded) {
      try {
        const m = JSON.parse(fs.readFileSync(path.join(this.dir, 'manifest.json'), 'utf8'));
        this.manifestGameData = m.gameData;
        this.manifestGameDataLoaded = true;
      } catch {
        // manifest.json may not exist yet in waiting dir.
      }
    }
    return this.manifestGameData;
  }

  _pickBestLiveActor(actorHashes) {
    let best = null;
    for (const hash of actorHashes) {
      const st = this.actors.get(hash);
      if (!st || !st.inAoi || st.hp === null || !(st.hpMax > 0)) continue;
      if (!best) {
        best = { actorHash: hash, state: st };
        continue;
      }
      const curAlive = st.hp > 0 ? 1 : 0;
      const bestAlive = best.state.hp > 0 ? 1 : 0;
      if (curAlive !== bestAlive ? curAlive > bestAlive : st.lastOrdinal >= best.state.lastOrdinal) {
        best = { actorHash: hash, state: st };
      }
    }
    return best;
  }

  readNew() {
    const resetAll = () => this.resetState();
    this.encounterReader.read(row => this.consumeEncounter(row), resetAll);
    this.attributeReader.read(row => this.consumeAttribute(row), resetAll);
    this.monitorReader.read(row => this.consumeMonitor(row), resetAll);
  }

  poll(health = null, snapshot = null, now = Date.now()) {
    this.readNew();
    const catchingUp = this.encounterReader.catchingUp || this.attributeReader.catchingUp || this.monitorReader.catchingUp;
    const disconnected = health?.session === 'invalid' || ['invalid', 'stopped', 'connection-closed'].includes(health?.status);
    if (disconnected) {
      this.qi.invalidate();
      this.interrupted = true;
    }
    const inactive = status => ({
      schemaVersion: 1,
      source: { sessionId: this.sessionId },
      active: false,
      status,
      bossActorHash: null,
      bossName: null,
      hp: null,
      hpMax: null,
      percent: null,
      observedAt: null,
    });

    if (disconnected) return inactive('interrupted');
    if (catchingUp) return inactive('catching-up');

    const space = this.currentSpaceHash ? this.spaces.get(this.currentSpaceHash) : null;
    if (!space || !space.bossBattleSeen || space.dungeonCompleted) {
      return inactive(this.interrupted ? 'interrupted' : 'waiting-boss');
    }

    const gameData = this._readGameData(snapshot);
    const sameSession = !this.sessionId || snapshot?.source?.sessionId === this.sessionId;
    const statNpcNo = sameSession && snapshot?.encounterClock?.spaceHash === space.spaceHash && Number.isInteger(snapshot?.npcNo)
      ? snapshot.npcNo
      : null;

    const active = reading => ({
      schemaVersion: 1,
      source: { sessionId: this.sessionId },
      active: true,
      status: space.battleActive ? 'in-battle' : 'standby',
      ...reading,
      qi: reading.hp > 0 ? this.qi.read(reading.bossActorHash, space.battleActive, now) : null,
    });
    const pair = splitReading(space, statNpcNo, hash => this._pickBestLiveActor([hash]), gameData);
    if (pair) {
      if (!pair.split.real && !pair.split.fake) return inactive('waiting-boss');
      if (!space.battleActive && !(pair.hp > 0)) return inactive('waiting-boss');
      return active(pair);
    }

    let selected = null;
    let bossName = null;

    if (statNpcNo !== null) {
      const exact = resolveEncounterDisplayIdentity(space, statNpcNo, gameData);
      const exactActor = exact?.bossActorHash || exact?.displayActorHash;
      if (exactActor) {
        const picked = this._pickBestLiveActor([exactActor]);
        if (picked) {
          selected = picked;
          bossName = exact.bossName || null;
        }
      }
    }

    if (!selected) {
      const prePull = matchPrePullCatalogCandidates(space, gameData);
      if (prePull) {
        const picked = this._pickBestLiveActor(prePull.actors);
        if (picked) {
          selected = picked;
          bossName = prePull.bossName || null;
        }
      }
    }

    if (!selected && Number.isInteger(space.dungeonSid) && space.dungeonSid > 0 && Array.isArray(space.npcs)) {
      const candidates = [];
      for (const npc of space.npcs) {
        if (!Number.isInteger(npc.dungeonSerialId) || npc.dungeonSerialId <= 0) continue;
        const st = this.actors.get(npc.actorHash);
        if (!st || !st.inAoi || st.hp === null || !(st.hpMax > 100)) continue;
        candidates.push({ npc, state: st });
      }
      candidates.sort((a, b) => {
        const aAlive = a.state.hp > 0 ? 1 : 0;
        const bAlive = b.state.hp > 0 ? 1 : 0;
        if (aAlive !== bAlive) return bAlive - aAlive;
        if (b.state.hpMax !== a.state.hpMax) return b.state.hpMax - a.state.hpMax;
        if (a.npc.dungeonSerialId !== b.npc.dungeonSerialId) return a.npc.dungeonSerialId - b.npc.dungeonSerialId;
        return b.state.lastOrdinal - a.state.lastOrdinal;
      });
      if (candidates.length > 0) {
        selected = { actorHash: candidates[0].npc.actorHash, state: candidates[0].state };
      }
    }

    const bar = hpReading(selected);
    if (!bar || (bar.hp <= 0 && !space.battleActive)) return inactive('waiting-boss');
    return active({ ...bar, bossName });
  }
}

module.exports = { BossHpFeed, matchPrePullCatalogCandidates };
