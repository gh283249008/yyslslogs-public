"""Strictly read-only Win32 auto-adaptation CLI for unseen yysls.exe builds.

Reads only PE64 section headers from disk and `.data`/`.rdata` pages from the
running game process (`PROCESS_VM_READ | PROCESS_QUERY_INFORMATION`). Zero
memory writes, zero hooks, zero `.text` scanning.
"""

import ctypes
import hashlib
import json
import pathlib
import sys

_HERE = str(pathlib.Path(__file__).resolve().parent)
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

from p2_auto_adapt import (
    AutoAdaptError,
    MAX_USER_ADDR,
    MIN_USER_ADDR,
    PAGE_SIZE,
    auto_adapt_from_reader,
    read_pe_section_layout,
)

MAX_SINGLE_READ = PAGE_SIZE + 64
MAX_TOTAL_READ_CAP = 128 * 1024 * 1024


def sha256_file(file_path: pathlib.Path) -> str:
    digest = hashlib.sha256()
    with file_path.open('rb') as handle:
        while True:
            chunk = handle.read(65536)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def main() -> None:
    if len(sys.argv) < 2:
        raise RuntimeError('Usage: p2-auto-adapt.py WORK_DIR')

    work_dir = pathlib.Path(sys.argv[1])
    module = json.loads((work_dir / 'module.json').read_text(encoding='utf-8-sig'))
    pid = int(module['pid'])
    image_base = int(module['imageBase'], 16)
    module_path = pathlib.Path(module['modulePath'])
    image_sha256 = sha256_file(module_path)

    result = {
        'pid': pid,
        'clientBuildSha256': image_sha256,
        'scope': 'Read-only PE64 .data/.rdata auto-adaptation; zero writes, hooks, or .text scans',
    }

    handle = None
    kernel32 = None
    total_read = 0
    try:
        layout = read_pe_section_layout(module_path)
        max_total_read = min(
            MAX_TOTAL_READ_CAP,
            2 * (layout.data.vsize + layout.rdata.vsize) + 16 * 1024 * 1024,
        )

        kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)
        kernel32.OpenProcess.restype = ctypes.c_void_p
        kernel32.OpenProcess.argtypes = [ctypes.c_uint32, ctypes.c_bool, ctypes.c_uint32]
        kernel32.ReadProcessMemory.restype = ctypes.c_bool
        kernel32.ReadProcessMemory.argtypes = [
            ctypes.c_void_p,
            ctypes.c_void_p,
            ctypes.c_void_p,
            ctypes.c_size_t,
            ctypes.POINTER(ctypes.c_size_t),
        ]
        kernel32.CloseHandle.argtypes = [ctypes.c_void_p]

        handle = kernel32.OpenProcess(0x0410, False, pid)
        if not handle:
            result.update(
                status='error',
                reasonCode='access-denied',
                reason='只读进程访问被拒绝；请以管理员权限启动采集器',
            )
        else:
            scratch = ctypes.create_string_buffer(MAX_SINGLE_READ)
            got = ctypes.c_size_t()

            def read_exact(addr: int, length: int) -> bytes:
                nonlocal total_read
                if (
                    not (MIN_USER_ADDR <= addr < MAX_USER_ADDR)
                    or not (0 < length <= MAX_SINGLE_READ)
                    or total_read + length > max_total_read
                ):
                    raise RuntimeError('Bounded auto-adapt read rejected')
                total_read += length
                if not kernel32.ReadProcessMemory(handle, addr, scratch, length, ctypes.byref(got)) or got.value != length:
                    raise RuntimeError('ReadProcessMemory failed')
                return scratch.raw[:length]

            outcome = auto_adapt_from_reader(read_exact, image_base, image_sha256, layout)
            result.update(outcome)
            result['totalBytesRead'] = total_read
    except AutoAdaptError as exc:
        result.update(status='error', reasonCode='auto-adapt-failed', reason=str(exc), totalBytesRead=total_read)
    except Exception as exc:
        result.update(
            status='error',
            reasonCode='auto-adapt-failed',
            reason=str(exc) or '自动适配失败',
            totalBytesRead=total_read,
        )
    finally:
        if handle and kernel32 is not None:
            kernel32.CloseHandle(handle)

    (work_dir / 'auto-adapt.json').write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps(result, ensure_ascii=False))


if __name__ == '__main__':
    main()
