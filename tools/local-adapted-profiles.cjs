'use strict';
// Three-layer client profile resolution & local auto-adapted profile cache.
// Ported from yysls-logs-rs (`crates/yysls-capture/src/session.rs` + `auto_adapt.rs`).
//
// Layer 1: Built-in `config/client-build.json`
// Layer 2: Ed25519-signed remote `decoder-profiles` (cached or fetched via ProfileResolver)
// Layer 3: Local read-only auto-adaptation (`local-adapted-profiles/<sha>.json` cache +
//          live read-only `.data`/`.rdata` probe, with self-healing invalidation on mismatch).

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_CACHE_BYTES = 64 * 1024;
const SHA256_RE = /^[a-f0-9]{64}$/;
const ID_RE = /^[-a-z0-9]{1,80}$/;
const RVA_RE = /^0x[0-9a-f]{1,8}$/;

function isSha256(value) {
  return typeof value === 'string' && SHA256_RE.test(value);
}

function isHexRva(value) {
  return typeof value === 'string' && RVA_RE.test(value) && Number(value) >= 4096;
}

function validateAdaptedProfile(profile, expectedSha) {
  if (!isSha256(expectedSha)) throw Error('客户端指纹无效');
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
    throw Error('本地自动适配配置格式无效');
  }
  if (typeof profile.id !== 'string' || !ID_RE.test(profile.id)) {
    throw Error('本地自动适配配置标识无效');
  }
  if (profile.imageSha256 !== expectedSha) {
    throw Error('本地自动适配配置与客户端指纹不匹配');
  }
  const offsets = profile.stateOffsets;
  if (
    !offsets ||
    typeof offsets !== 'object' ||
    Array.isArray(offsets) ||
    !isHexRva(offsets.luaRootRva) ||
    !isHexRva(offsets.wrapperVtableRva) ||
    !isHexRva(offsets.rc4VtableRva)
  ) {
    throw Error('本地自动适配偏移量无效');
  }
  const normalized = {
    id: profile.id,
    imageSha256: profile.imageSha256,
    stateOffsets: {
      luaRootRva: offsets.luaRootRva,
      wrapperVtableRva: offsets.wrapperVtableRva,
      rc4VtableRva: offsets.rc4VtableRva,
    },
    codeGuards: [],
  };
  if (profile.rpcHandlerType !== undefined && profile.rpcHandlerType !== null) {
    const rht = profile.rpcHandlerType;
    if (
      typeof rht !== 'object' ||
      Array.isArray(rht) ||
      !isHexRva(rht.registeredRva) ||
      !Number.isInteger(rht.expected) ||
      rht.expected < 1 ||
      rht.expected > 65535
    ) {
      throw Error('本地自动适配 rpcHandlerType 配置无效');
    }
    normalized.rpcHandlerType = {
      registeredRva: rht.registeredRva,
      expected: rht.expected,
    };
  }
  return normalized;
}

function localAdaptedProfilePath(dataDir, imageSha256) {
  if (!isSha256(imageSha256)) throw Error('客户端指纹无效');
  return path.join(path.resolve(dataDir), 'local-adapted-profiles', imageSha256 + '.json');
}

function removeCachedAdaptedProfile(dataDir, imageSha256) {
  if (!isSha256(imageSha256)) return;
  const file = localAdaptedProfilePath(dataDir, imageSha256);
  try {
    fs.unlinkSync(file);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      /* Best-effort cache cleanup; do not crash recovery loop. */
    }
  }
}

function loadCachedAdaptedProfile(dataDir, imageSha256) {
  if (!isSha256(imageSha256)) return null;
  const dir = path.join(path.resolve(dataDir), 'local-adapted-profiles');
  const file = path.join(dir, imageSha256 + '.json');
  try {
    if (fs.lstatSync(dir).isSymbolicLink()) return null;
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile() || st.size < 2 || st.size > MAX_CACHE_BYTES) {
      return null;
    }
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return validateAdaptedProfile(raw, imageSha256);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      removeCachedAdaptedProfile(dataDir, imageSha256);
    }
    return null;
  }
}

function saveCachedAdaptedProfile(dataDir, profile) {
  const clean = validateAdaptedProfile(profile, profile?.imageSha256);
  const dir = path.join(path.resolve(dataDir), 'local-adapted-profiles');
  fs.mkdirSync(dir, { recursive: true });
  if (fs.lstatSync(dir).isSymbolicLink()) throw Error('拒绝写入符号链接缓存目录');
  const file = path.join(dir, clean.imageSha256 + '.json');
  const tmp = file + '.' + crypto.randomUUID() + '.tmp';
  const fd = fs.openSync(tmp, 'wx');
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(clean, null, 2), 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* Already moved into place. */
    }
  }
  return file;
}

function resolveSchemaAvailability(schemas, imageSha256, gameDataSha256, approved) {
  if (!isSha256(imageSha256)) {
    return { ok: false, reason: '客户端指纹无效' };
  }
  const gd = isSha256(gameDataSha256) ? gameDataSha256 : null;
  const gdMap = gd ? schemas.byGameDataSha256?.[gd] : null;
  if (gdMap && Object.hasOwn(gdMap, imageSha256)) {
    return { ok: true, id: gdMap[imageSha256], source: 'exact-pair' };
  }
  if (approved?.profile?.schema?.id) {
    return { ok: true, id: approved.profile.schema.id, source: 'remote-signed' };
  }
  if (gdMap && Object.keys(gdMap).length > 0) {
    const unique = new Set(Object.values(gdMap));
    if (unique.size === 1) {
      return { ok: true, id: [...unique][0], source: 'manifest-unique' };
    }
    return { ok: false, reason: '当前游戏数据清单 HD 对应多份字段字典，缺少明确配对' };
  }
  if (Object.hasOwn(schemas.byClientSha256 || {}, imageSha256)) {
    return { ok: true, id: schemas.byClientSha256[imageSha256], source: 'client-default' };
  }
  return {
    ok: false,
    reason: gd
      ? '当前游戏数据清单 HD 尚无匹配的属性字段字典，等待官方配置更新'
      : '无法读取游戏 HD 数据清单，且尚无匹配的属性字段字典',
  };
}

async function resolveClientProfile({
  catalog,
  resolver,
  dataDir,
  moduleInfo,
  imageSha256,
  runAutoAdapt,
  onStatus,
}) {
  if (!isSha256(imageSha256)) {
    return { status: 'failed', reasonCode: 'invalid-hash', reason: '客户端指纹无效', remoteReason: null };
  }

  // Layer 1: Built-in `config/client-build.json`
  const builtIn = [catalog, ...(catalog?.profiles || [])].find(p => p?.imageSha256 === imageSha256);
  if (builtIn) {
    return {
      status: 'resolved',
      layer: 1,
      source: 'built-in',
      profile: builtIn,
      approved: null,
      usedLocalAdapted: false,
    };
  }

  // Layer 2: Ed25519-signed remote `decoder-profiles` (local cache + HTTPS backoff)
  let remoteReason = null;
  if (resolver) {
    try {
      const approved = await resolver.resolve(imageSha256);
      if (approved?.profile) {
        return {
          status: 'resolved',
          layer: 2,
          source: 'remote-signed',
          profile: approved.profile,
          approved,
          usedLocalAdapted: false,
        };
      }
      remoteReason = '官网尚未发布该版本的签名解码配置';
    } catch (err) {
      remoteReason = err?.message || '官网解码配置查询失败';
    }
  }

  // Layer 3a: Cached local auto-adapted profile (`local-adapted-profiles/<sha>.json`)
  const cached = loadCachedAdaptedProfile(dataDir, imageSha256);
  if (cached) {
    return {
      status: 'resolved',
      layer: 3,
      source: 'local-adapted-cache',
      profile: cached,
      approved: null,
      usedLocalAdapted: true,
    };
  }

  // Layer 3b: Live read-only auto-adaptation (`.data` Lua proof + RC4 S-box validation)
  const short12 = imageSha256.slice(0, 12);
  onStatus?.(
    '正在自动适配新版客户端',
    `官网尚未发布 ${short12} 签名配置，正在只读探测 Lua 根节点与 RC4 结构…`
  );

  let outcome;
  try {
    outcome = await runAutoAdapt(moduleInfo, imageSha256);
  } catch (err) {
    return {
      status: 'failed',
      reasonCode: 'auto-adapt-failed',
      reason: err?.message || '自动适配进程执行失败',
      remoteReason,
    };
  }

  if (!outcome || typeof outcome !== 'object') {
    return {
      status: 'failed',
      reasonCode: 'auto-adapt-failed',
      reason: '自动适配返回结果无效',
      remoteReason,
    };
  }

  if (outcome.clientBuildSha256 && outcome.clientBuildSha256 !== imageSha256) {
    return {
      status: 'failed',
      reasonCode: 'client-changed',
      reason: '自动适配期间客户端文件发生变化',
      remoteReason,
    };
  }

  if (outcome.status === 'adapted') {
    let clean;
    try {
      clean = validateAdaptedProfile(outcome.profile, imageSha256);
    } catch (err) {
      return {
        status: 'failed',
        reasonCode: 'auto-adapt-invalid',
        reason: err.message,
        remoteReason,
      };
    }
    try {
      saveCachedAdaptedProfile(dataDir, clean);
    } catch {
      /* Cache persistence is optional; read-only environments still work. */
    }
    const rhtDesc = clean.rpcHandlerType
      ? `${clean.rpcHandlerType.registeredRva}=${clean.rpcHandlerType.expected}`
      : 'default(19)';
    onStatus?.(
      '自动适配完成',
      `已适配 ${imageSha256.slice(0, 8)} (lua=${clean.stateOffsets.luaRootRva}, wrap=${clean.stateOffsets.wrapperVtableRva}, rc4=${clean.stateOffsets.rc4VtableRva}, rpc=${rhtDesc})`
    );
    return {
      status: 'resolved',
      layer: 3,
      source: 'local-adapted-live',
      profile: clean,
      approved: null,
      usedLocalAdapted: true,
    };
  }

  if (outcome.status === 'waiting-character') {
    return {
      status: 'waiting-character',
      luaRootRva: outcome.luaRootRva || 'unknown',
      remoteReason,
    };
  }

  if (outcome.status === 'not-ready') {
    return {
      status: 'not-ready',
      reason: outcome.reason || '未在游戏数据段中定位到已初始化的 Lua 根节点（等待游戏加载完成）',
      remoteReason,
    };
  }

  return {
    status: 'failed',
    reasonCode: outcome.reasonCode || 'auto-adapt-failed',
    reason: outcome.reason || '自动适配未通过',
    remoteReason,
  };
}

module.exports = {
  isSha256,
  isHexRva,
  validateAdaptedProfile,
  localAdaptedProfilePath,
  loadCachedAdaptedProfile,
  saveCachedAdaptedProfile,
  removeCachedAdaptedProfile,
  resolveSchemaAvailability,
  resolveClientProfile,
};
