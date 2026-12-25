"""Hash-bound property dictionaries with three-tier fallback; historical replays retain the legacy map.

Ported from yysls-logs-rs (`crates/yysls-proto/src/schema_dict.rs` + `session.rs` Phase D):
1. Exact `(gameDataSha256, clientBuildSha256)` pair in `byGameDataSha256`
2. Ed25519-verified remote dictionary (`YYSLS_VERIFIED_SCHEMA`) when supplied
3. Unique HD `MANIFEST`-matched dictionary when all known clients for that `MANIFEST`
   agree on a single schema profile (supports hotfixed/auto-adapted `yysls.exe` sharing
   an unchanged HD `MANIFEST`)
4. Known client default in `byClientSha256` when `gameDataSha256` is absent or not yet
   catalogued; never silently downgrades an unknown client to `legacy-preset10012`.
"""
import hashlib
import json
import os
import pathlib

ROOT = pathlib.Path(__file__).resolve().parents[1]
LEGACY_INDEX_SHA = 'b274d7be7fecfdd1fa94532d818c07ccdba1d56d35f2e6bd9845a41fa9f052d6'
BUILD_SHA = os.environ.get('YYSLS_CLIENT_BUILD_SHA256', '').lower()
DATA_SHA = os.environ.get('YYSLS_GAME_DATA_SHA256', '').lower()
catalog = json.loads((ROOT / 'config/schema-profiles.json').read_text(encoding='utf-8'))
external = os.environ.get('YYSLS_VERIFIED_SCHEMA') if BUILD_SHA else None


def _select_profile():
    by_client = catalog.get('byClientSha256', {})
    by_game_data = catalog.get('byGameDataSha256', {})

    if not BUILD_SHA:
        return catalog['legacyReplayProfileId'], 'legacy-replay'

    if DATA_SHA:
        gd_map = by_game_data.get(DATA_SHA)
        if gd_map and BUILD_SHA in gd_map:
            return gd_map[BUILD_SHA], 'exact-pair'
        if external:
            spec = json.loads(external)
            if spec.get('clientBuildSha256') != BUILD_SHA:
                raise ValueError('Verified schema client mismatch')
            pid = spec['id']
            catalog['profiles'][pid] = spec
            return pid, 'remote-signed'
        if gd_map:
            unique = set(gd_map.values())
            if len(unique) == 1:
                return next(iter(unique)), 'manifest-unique'
            raise ValueError('Unsupported client/data pair for property schema')
        if BUILD_SHA in by_client:
            return by_client[BUILD_SHA], 'client-default'
        raise ValueError('Unsupported client/data pair for property schema')

    if BUILD_SHA in by_client:
        return by_client[BUILD_SHA], 'client-default'
    if external:
        spec = json.loads(external)
        if spec.get('clientBuildSha256') != BUILD_SHA:
            raise ValueError('Verified schema client mismatch')
        pid = spec['id']
        catalog['profiles'][pid] = spec
        return pid, 'remote-signed'
    raise ValueError('Unsupported client hash for property schema')


profile_id, selection_source = _select_profile()
PROFILE = catalog['profiles'][profile_id]
INDEX = ROOT / PROFILE['file']
INDEX_SHA = PROFILE['sha256']
data = INDEX.read_bytes()
if hashlib.sha256(data).hexdigest() != INDEX_SHA:
    raise ValueError('Property schema dictionary hash mismatch')
rows = json.loads(data)['rows']
NAMES = {r['index']: r['name'] for r in rows}
if len(NAMES) != len(rows):
    raise ValueError('Duplicate property schema index')
SCHEMA_COUNT = PROFILE['count']
if any(not isinstance(i, int) or not 0 <= i < SCHEMA_COUNT for i in NAMES):
    raise ValueError('Property schema index out of bounds')


def schema_index(name):
    matches = [i for i, n in NAMES.items() if n == name]
    if len(matches) != 1:
        raise ValueError('Missing or ambiguous property schema name: ' + name)
    return matches[0]


def schema_metadata():
    meta = dict(
        id=profile_id,
        clientBuildSha256=BUILD_SHA or None,
        count=SCHEMA_COUNT,
        file=PROFILE['file'],
        sha256=INDEX_SHA,
        legacyReplayFallback=not bool(BUILD_SHA),
        gameDataSha256=DATA_SHA or None,
    )
    if selection_source in ('manifest-unique', 'remote-signed'):
        meta['selectionSource'] = selection_source
    return meta
