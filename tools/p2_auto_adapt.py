"""Pure read-only auto-adaptation logic for unseen yysls.exe builds.

Ported from yysls-logs-rs (`crates/yysls-memory/src/auto_adapt.rs`).

Safety guarantees:
- Strictly read-only (no writes, no hooks, no injection).
- Zero `.text` scanning (parses PE64 section headers from disk + spiral page reads
  of `.data` around the historical `luaRootRva` offset + targeted `.rdata` anchor
  search for `rpcHandlerType`).
- Mathematically proven via exact Lua 5.3 hash lookup of `G -> net -> _asio_gate_client`,
  `.rdata` vtable bounds, and full 256-element RC4 S-box permutation validation.
"""

from dataclasses import dataclass
import pathlib
import re
import struct

PAGE_SIZE = 4096
MIN_USER_ADDR = 0x10000
MAX_USER_ADDR = 0x7FFFFFFFFFFF

# Historical `.data`-relative offset of `luaRootRva` from `cn-20261213-r67308-win64rh`
# (`0x86e9ef8 - 0x7a59000 = 0xC90EF8`). Used only as spiral starting center.
DEFAULT_LUA_ROOT_DATA_HINT = 0x00C90EF8

# Historical `.rdata`-relative offset of `rpcHandlerType.registeredRva` from `cn-20261213-r67308`
# (`0x5bc7654 - 0x55db000 = 0x5EC654`). Used only as spiral starting center.
DEFAULT_RPC_TYPE_RDATA_HINT = 0x005EC654

# Maximum `.data` scan radius in Pass 0 before falling back to full `.data`.
FAST_PASS_RADIUS = 4 * 1024 * 1024

_SHA256_RE = re.compile(r'^[0-9a-f]{64}$')
_FULL_RPC_ANCHOR_SUFFIX = b'dispatch_rpc\x00\x00\x00\x00getpeername\x00\x00\x00\x00\x00enable_compressor'
_SHORT_RPC_ANCHOR_SUFFIX = b'dispatch_rpc\x00'
_MAX_PE_HEADER_READ = 65536


class AutoAdaptError(RuntimeError):
    """Raised when live structure verification fails during auto-adaptation."""


@dataclass(frozen=True)
class PeSection:
    va: int
    vsize: int

    def contains_rva(self, rva: int) -> bool:
        return self.va <= rva < self.va + self.vsize


@dataclass(frozen=True)
class PeSectionLayout:
    image_size: int
    rdata: PeSection
    data: PeSection


def u16_le(buf: bytes, off: int = 0) -> int:
    return struct.unpack_from('<H', buf, off)[0]


def u32_le(buf: bytes, off: int = 0) -> int:
    return struct.unpack_from('<I', buf, off)[0]


def i32_le(buf: bytes, off: int = 0) -> int:
    return struct.unpack_from('<i', buf, off)[0]


def u64_le(buf: bytes, off: int = 0) -> int:
    return struct.unpack_from('<Q', buf, off)[0]


def parse_pe_section_layout(hdr: bytes) -> PeSectionLayout:
    """Parse PE64 `.rdata` and `.data` section bounds from header bytes."""
    if len(hdr) < 0x100 or hdr[0:2] != b'MZ':
        raise AutoAdaptError('not a valid PE executable (missing MZ)')
    lfanew = u32_le(hdr, 0x3C)
    if lfanew + 24 > len(hdr) or hdr[lfanew:lfanew + 4] != b'PE\x00\x00':
        raise AutoAdaptError('invalid PE signature')
    num_sections = u16_le(hdr, lfanew + 6)
    opt_size = u16_le(hdr, lfanew + 20)
    opt_off = lfanew + 24
    if opt_off + opt_size > len(hdr) or opt_size < 0x40:
        raise AutoAdaptError('PE optional header truncated')
    magic = u16_le(hdr, opt_off)
    if magic != 0x20B:
        raise AutoAdaptError(f'expected PE32+ (64-bit) image, got magic 0x{magic:x}')
    image_size = u32_le(hdr, opt_off + 56)
    sec_off = opt_off + opt_size
    if sec_off + num_sections * 40 > len(hdr):
        raise AutoAdaptError('PE section table truncated')

    rdata = None
    data = None
    for i in range(num_sections):
        o = sec_off + i * 40
        name_raw = hdr[o:o + 8]
        nul = name_raw.find(0)
        name = (name_raw[:nul] if nul >= 0 else name_raw).decode('ascii', 'ignore')
        vsize = u32_le(hdr, o + 8)
        va = u32_le(hdr, o + 12)
        if name == '.rdata':
            rdata = PeSection(va=va, vsize=vsize)
        elif name == '.data':
            data = PeSection(va=va, vsize=vsize)

    if rdata is None or rdata.va < PAGE_SIZE or rdata.vsize == 0:
        raise AutoAdaptError('PE image missing valid .rdata section')
    if data is None or data.va < PAGE_SIZE or data.vsize == 0:
        raise AutoAdaptError('PE image missing valid .data section')
    if image_size < max(rdata.va + rdata.vsize, data.va + data.vsize):
        raise AutoAdaptError('PE SizeOfImage inconsistent with section bounds')

    return PeSectionLayout(image_size=image_size, rdata=rdata, data=data)


def read_pe_section_layout(exe_path) -> PeSectionLayout:
    """Parse PE64 section headers strictly from the on-disk executable header."""
    p = pathlib.Path(exe_path)
    with p.open('rb') as handle:
        hdr = handle.read(PAGE_SIZE)
        if len(hdr) >= 0x40 and hdr[0:2] == b'MZ':
            lfanew = u32_le(hdr, 0x3C)
            if lfanew + 24 <= len(hdr) and hdr[lfanew:lfanew + 4] == b'PE\x00\x00':
                num_sections = u16_le(hdr, lfanew + 6)
                opt_size = u16_le(hdr, lfanew + 20)
                needed = lfanew + 24 + opt_size + num_sections * 40
                if len(hdr) < needed <= _MAX_PE_HEADER_READ:
                    hdr += handle.read(needed - len(hdr))
    return parse_pe_section_layout(hdr)


def is_heap_ptr(addr: int, image_base: int, image_size: int) -> bool:
    return (
        MIN_USER_ADDR <= addr < MAX_USER_ADDR
        and (addr & 7) == 0
        and not (image_base <= addr < image_base + image_size)
    )


def spiral_page_rvas(sec: PeSection, hint_rel: int, max_radius=None) -> list:
    start_page = sec.va & ~(PAGE_SIZE - 1)
    end_rva = sec.va + sec.vsize
    if end_rva <= start_page:
        return []
    total_pages = (end_rva - start_page + PAGE_SIZE - 1) // PAGE_SIZE
    clamped_hint = min(max(hint_rel, 0), max(sec.vsize - 1, 0))
    center_idx = ((sec.va + clamped_hint) - start_page) // PAGE_SIZE
    if max_radius is not None:
        max_step = min(max_radius // PAGE_SIZE, total_pages)
    else:
        max_step = total_pages

    out = []
    if 0 <= center_idx < total_pages:
        out.append(start_page + center_idx * PAGE_SIZE)
    for step in range(1, max_step + 1):
        hi = center_idx + step
        if 0 <= hi < total_pages:
            out.append(start_page + hi * PAGE_SIZE)
        lo = center_idx - step
        if 0 <= lo < total_pages:
            out.append(start_page + lo * PAGE_SIZE)
    return out


def lua_string_hash(seed: int, encoded: bytes) -> int:
    hs = (seed ^ len(encoded)) & 0xFFFFFFFF
    for c in encoded[::-1]:
        step = (((hs << 5) & 0xFFFFFFFF) + (hs >> 2) + c) & 0xFFFFFFFF
        hs = (hs ^ step) & 0xFFFFFFFF
    return hs


def _try_read(reader, addr: int, length: int):
    if not (MIN_USER_ADDR <= addr < MAX_USER_ADDR) or length <= 0:
        return None
    try:
        data = reader(addr, length)
    except Exception:
        return None
    if not isinstance(data, (bytes, bytearray)) or len(data) != length:
        return None
    return bytes(data)


def lookup_lua_key(reader, seed: int, table_addr: int, key: str):
    encoded = key.encode('utf-8')
    h = _try_read(reader, table_addr, 40)
    if h is None or h[8] not in (5, 12):
        return None
    if h[8] == 12:
        dict_ptr = u64_le(h, 32)
        h = _try_read(reader, dict_ptr, 40)
        if h is None or h[8] != 26:
            return None
        lg, nodes = h[20], u64_le(h, 24)
    else:
        lg, nodes = h[17], u64_le(h, 32)

    if lg > 24 or not (MIN_USER_ADDR <= nodes < MAX_USER_ADDR):
        return None

    count = 1 << lg
    hs = lua_string_hash(seed, encoded)
    index = hs & (count - 1)
    seen = set()

    for _ in range(64):
        if index < 0 or index >= count or index in seen:
            return None
        seen.add(index)
        node = _try_read(reader, nodes + 24 * index, 24)
        if node is None:
            return None
        if node[9] == 0x44:
            sp = u64_le(node, 16)
            st = _try_read(reader, sp, 32)
            if st is not None and st[8] == 4 and st[17] == len(encoded):
                sbytes = _try_read(reader, sp + 32, len(encoded))
                if sbytes == encoded:
                    return u64_le(node, 0), node[8]
        delta = i32_le(node, 12)
        if delta == 0:
            return None
        index += delta
    return None


def verify_lua_state_candidate(reader, state_ptr: int, image_base: int, image_size: int):
    """Verify whether `state_ptr` is the live `lua_State*` holding `G.net`."""
    state = _try_read(reader, state_ptr, 64)
    if state is None:
        return None
    g_ptr = u64_le(state, 32)
    if g_ptr == state_ptr or not is_heap_ptr(g_ptr, image_base, image_size):
        return None
    g = _try_read(reader, g_ptr, 112)
    if g is None or g[72] != 0x45:
        return None
    seed = u32_le(g, 96)
    registry = u64_le(g, 64)
    if not is_heap_ptr(registry, image_base, image_size):
        return None
    reg_hdr = _try_read(reader, registry, 40)
    if reg_hdr is None or reg_hdr[8] != 5 or u32_le(reg_hdr, 20) < 2:
        return None
    arr_ptr = u64_le(reg_hdr, 24)
    if not is_heap_ptr(arr_ptr, image_base, image_size):
        return None
    gv = _try_read(reader, arr_ptr + 16, 16)
    if gv is None or gv[8] != 0x45:
        return None
    globals_ptr = u64_le(gv, 0)
    if not is_heap_ptr(globals_ptr, image_base, image_size):
        return None

    game = lookup_lua_key(reader, seed, globals_ptr, 'G')
    if game is None or game[1] == 0:
        loaded = lookup_lua_key(reader, seed, registry, '_LOADED')
        if loaded is None or loaded[1] != 0x45:
            return None
        game = lookup_lua_key(reader, seed, loaded[0], 'hexm.client.G')
    if game is None or game[1] != 0x45:
        return None
    net = lookup_lua_key(reader, seed, game[0], 'net')
    if net is None or net[1] not in (0x45, 0x4C):
        return None
    return seed, net[0]


def validate_rc4_object(cipher: bytes, expected_vtable: int) -> None:
    """Validate exact 0x410-byte native inbound RC4 object layout and permutation."""
    if len(cipher) != 1040:
        raise AutoAdaptError(f'新版客户端 RC4 对象长度异常 ({len(cipher)})')
    if u64_le(cipher, 0) != expected_vtable:
        raise AutoAdaptError('新版客户端 RC4 对象虚表不匹配')
    rc4_i = u32_le(cipher, 8)
    rc4_j = u32_le(cipher, 12)
    if rc4_i > 255 or rc4_j > 255:
        raise AutoAdaptError(f'新版客户端 RC4 游标异常 (i={rc4_i}, j={rc4_j})')
    sbox = struct.unpack_from('<256I', cipher, 16)
    seen = [False] * 256
    for v in sbox:
        if v > 255 or seen[v]:
            raise AutoAdaptError('新版客户端 RC4 对象 S-box 排列校验失败')
        seen[v] = True


def find_rpc_handler_type_in_rdata(reader, image_base: int, rdata: PeSection, expected_type: int):
    """Locate `rpcHandlerType.registeredRva` in `.rdata` around the historical offset."""
    prefix = struct.pack('<I', expected_type)
    full_anchor = prefix + _FULL_RPC_ANCHOR_SUFFIX
    short_anchor = prefix + _SHORT_RPC_ANCHOR_SUFFIX

    pages = spiral_page_rvas(rdata, DEFAULT_RPC_TYPE_RDATA_HINT, None)
    short_fallback = None

    for page_rva in pages:
        addr = image_base + page_rva
        buf = _try_read(reader, addr, PAGE_SIZE + 64)
        if buf is None:
            buf = _try_read(reader, addr, PAGE_SIZE)
        if buf is None:
            continue
        pos = buf.find(full_anchor)
        if pos >= 0:
            rva = page_rva + pos
            if rdata.contains_rva(rva):
                return rva
        if short_fallback is None:
            pos = buf.find(short_anchor)
            if pos >= 0:
                rva = page_rva + pos
                if rdata.contains_rva(rva):
                    short_fallback = rva
    return short_fallback


def _read_required(reader, addr: int, length: int, purpose: str) -> bytes:
    data = _try_read(reader, addr, length)
    if data is None:
        raise AutoAdaptError(f'新版客户端读取 {purpose} 失败')
    return data


def auto_adapt_from_reader(reader, image_base: int, image_sha256: str, layout: PeSectionLayout) -> dict:
    """Discover and mathematically prove client offsets via read-only memory reader."""
    if not isinstance(image_sha256, str) or not _SHA256_RE.fullmatch(image_sha256):
        raise AutoAdaptError('客户端 SHA-256 指纹格式无效')
    if not (MIN_USER_ADDR <= image_base < MAX_USER_ADDR):
        raise AutoAdaptError('客户端模块基址无效')

    image_end = image_base + layout.image_size
    rdata_start_va = image_base + layout.rdata.va
    rdata_end_va = rdata_start_va + layout.rdata.vsize
    data_min_state_rva = layout.data.va + 8
    data_end_rva = layout.data.va + layout.data.vsize

    found_lua = None
    checked_rvas = set()
    failed_states = set()

    # Pass 0: fast spiral near historical `.data` offset checking slots preceded by `.rdata` vtable or 0.
    # Pass 1: full `.data` spiral checking every aligned heap pointer.
    for pass_idx in (0, 1):
        pages = spiral_page_rvas(
            layout.data,
            DEFAULT_LUA_ROOT_DATA_HINT,
            FAST_PASS_RADIUS if pass_idx == 0 else None,
        )
        for page_rva in pages:
            page = _try_read(reader, image_base + page_rva, PAGE_SIZE)
            if page is None:
                continue
            qwords = struct.unpack_from('<512Q', page)
            for idx, state_ptr in enumerate(qwords):
                if (
                    state_ptr < MIN_USER_ADDR
                    or state_ptr >= MAX_USER_ADDR
                    or (state_ptr & 7) != 0
                    or (image_base <= state_ptr < image_end)
                ):
                    continue
                state_rva = page_rva + idx * 8
                if state_rva < data_min_state_rva or state_rva >= data_end_rva:
                    continue
                if state_rva in checked_rvas:
                    continue
                if pass_idx == 0 and idx >= 1:
                    prev_qword = qwords[idx - 1]
                    looks_like_root = prev_qword == 0 or (
                        (prev_qword & 7) == 0 and rdata_start_va <= prev_qword < rdata_end_va
                    )
                    if not looks_like_root:
                        continue
                checked_rvas.add(state_rva)
                if state_ptr in failed_states:
                    continue
                verified = verify_lua_state_candidate(reader, state_ptr, image_base, layout.image_size)
                if verified is not None:
                    seed, net_ptr = verified
                    found_lua = (state_rva - 8, seed, net_ptr)
                    break
                failed_states.add(state_ptr)
            if found_lua is not None:
                break
        if found_lua is not None:
            break

    if found_lua is None:
        return {
            'status': 'not-ready',
            'clientBuildSha256': image_sha256,
            'reason': '未在游戏数据段中定位到已初始化的 Lua 根节点（等待游戏加载完成）',
        }

    lua_root_rva, seed, net_ptr = found_lua

    # Inspect G.net._asio_gate_client
    asio = lookup_lua_key(reader, seed, net_ptr, '_asio_gate_client')
    if asio is None or asio[1] == 0:
        return {
            'status': 'waiting-character',
            'clientBuildSha256': image_sha256,
            'luaRootRva': hex(lua_root_rva),
        }
    asio_ptr, asio_tag = asio
    if asio_tag != 0x4C:
        raise AutoAdaptError(f'新版客户端 _asio_gate_client 类型异常 (tag=0x{asio_tag:x})')

    obj = _read_required(reader, asio_ptr, 80, '_asio_gate_client native header')
    if obj[8] != 12 or u64_le(obj, 48) < 16:
        raise AutoAdaptError('新版客户端 _asio_gate_client 实例布局不符')
    native_type = u16_le(obj, 64)
    if native_type == 0 or native_type >= 1024:
        raise AutoAdaptError(f'新版客户端 rpc_handler native_type 异常 ({native_type})')

    # Walk native pointer chain directly to inbound wrapper & RC4 object.
    handler = _read_required(reader, u64_le(obj, 72), 32, 'rpc_handler impl')
    conn_impl = _read_required(reader, u64_le(handler, 8), 144, 'conn_impl')
    transform = _read_required(reader, u64_le(conn_impl, 80), 48, 'transform')
    wrapper = _read_required(reader, u64_le(transform, 16), 16, 'inbound wrapper')

    wrapper_vt_va = u64_le(wrapper, 0)
    if (wrapper_vt_va & 7) != 0 or not (rdata_start_va <= wrapper_vt_va < rdata_end_va):
        raise AutoAdaptError(f'新版客户端 wrapper vtable 不在 .rdata 范围内 (0x{wrapper_vt_va:x})')
    wrapper_vtable_rva = wrapper_vt_va - image_base

    cipher = _read_required(reader, u64_le(wrapper, 8), 1040, 'inbound RC4 object')
    rc4_vt_va = u64_le(cipher, 0)
    if (rc4_vt_va & 7) != 0 or not (rdata_start_va <= rc4_vt_va < rdata_end_va):
        raise AutoAdaptError(f'新版客户端 RC4 vtable 不在 .rdata 范围内 (0x{rc4_vt_va:x})')
    rc4_vtable_rva = rc4_vt_va - image_base

    validate_rc4_object(cipher, rc4_vt_va)

    rpc_rva = find_rpc_handler_type_in_rdata(reader, image_base, layout.rdata, native_type)
    if native_type != 19 and rpc_rva is None:
        raise AutoAdaptError(f'新版客户端未能定位 rpcHandlerType({native_type}) 的 .rdata 注册表位置')

    for name, rva in (
        ('luaRootRva', lua_root_rva),
        ('wrapperVtableRva', wrapper_vtable_rva),
        ('rc4VtableRva', rc4_vtable_rva),
    ):
        if not (PAGE_SIZE <= rva <= 0xFFFFFFFF):
            raise AutoAdaptError(f'新版客户端 {name} 超出范围 (0x{rva:x})')

    profile = {
        'id': f'local-auto-{image_sha256[:8]}',
        'imageSha256': image_sha256,
        'stateOffsets': {
            'luaRootRva': f'0x{lua_root_rva:x}',
            'wrapperVtableRva': f'0x{wrapper_vtable_rva:x}',
            'rc4VtableRva': f'0x{rc4_vtable_rva:x}',
        },
        'codeGuards': [],
    }
    if rpc_rva is not None:
        if not (PAGE_SIZE <= rpc_rva <= 0xFFFFFFFF):
            raise AutoAdaptError(f'新版客户端 registeredRva 超出范围 (0x{rpc_rva:x})')
        profile['rpcHandlerType'] = {
            'registeredRva': f'0x{rpc_rva:x}',
            'expected': native_type,
        }

    return {
        'status': 'adapted',
        'clientBuildSha256': image_sha256,
        'profile': profile,
    }
