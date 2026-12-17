#!/usr/bin/env python3
"""Seed and expand a fresh Debian amd64 cloud disk before VMM import."""

import argparse
import hashlib
import os
from pathlib import Path
import shutil
import stat
import struct
import subprocess
import tempfile
import zlib

SECTOR = 512
CHUNK = 4 * 1024**2
GPT = struct.Struct("<8sIIIIQQQQ16sQIII")


def crc(data):
    return zlib.crc32(data) & 0xffffffff


def read_gpt(disk):
    disk.seek(SECTOR)
    header = disk.read(SECTOR)
    fields = GPT.unpack_from(header)
    signature, revision, length, check, _, main, backup, low, high, guid, table, count, width, digest = fields
    if (signature != b"EFI PART" or revision != 0x10000 or length != 92 or main != 1
            or backup * SECTOR != os.fstat(disk.fileno()).st_size - SECTOR
            or table != 2 or not 1 <= count <= 128 or width != 128):
        raise ValueError("Unsupported cloud image GPT.")
    scrubbed = bytearray(header[:length])
    struct.pack_into("<I", scrubbed, 16, 0)
    if crc(scrubbed) != check:
        raise ValueError("Cloud image GPT header checksum mismatch.")
    disk.seek(table * SECTOR)
    entries = bytearray(disk.read(count * width))
    if crc(entries) != digest:
        raise ValueError("Cloud image partition table checksum mismatch.")
    occupied = []
    linux = []
    for offset in range(0, len(entries), width):
        if not any(entries[offset:offset + 16]):
            continue
        start, end = struct.unpack_from("<QQ", entries, offset + 32)
        if start < low or end > high or start > end:
            raise ValueError("Invalid cloud image partition bounds.")
        occupied.append(end)
        disk.seek(start * SECTOR + 1024 + 56)
        if disk.read(2) == b"\x53\xef":
            linux.append((offset, start, end))
    if len(linux) != 1 or linux[0][2] != max(occupied):
        raise ValueError("Expected one tail Linux root partition.")
    return low, guid, entries, linux[0]


def transfer(source, dest, size):
    while size:
        chunk = source.read(min(CHUNK, size))
        if not chunk:
            raise ValueError("Unexpected end of cloud disk.")
        dest.write(chunk)
        size -= len(chunk)


def seed_ext4(partition, seed, work):
    config = work / "datasource.cfg"
    config.write_text("datasource_list: [NoCloud]\n", encoding="utf-8")
    files = [
        (config, "/etc/cloud/cloud.cfg.d/99-agent-executor-datasource.cfg"),
        (seed / "meta-data", "/var/lib/cloud/seed/nocloud/meta-data"),
        (seed / "user-data", "/var/lib/cloud/seed/nocloud/user-data"),
    ]
    if (seed / "network-config").exists():
        files.append((seed / "network-config", "/var/lib/cloud/seed/nocloud/network-config"))
    for source, _ in files:
        if not source.is_file() or source.stat().st_size > 64 * 1024:
            raise ValueError("Missing or oversized VM seed.")
    commands = work / "debugfs.commands"
    lines = ["mkdir /etc/cloud", "mkdir /etc/cloud/cloud.cfg.d", "mkdir /var/lib/cloud",
             "mkdir /var/lib/cloud/seed", "mkdir /var/lib/cloud/seed/nocloud"]
    for index, (source, target) in enumerate(files):
        staged = work / f"source-{index}"
        shutil.copyfile(source, staged)
        lines.extend([f"write {staged} {target}", f"set_inode_field {target} uid 0",
                      f"set_inode_field {target} gid 0", f"dump {target} {work / f'check-{index}'}"])
    commands.write_text("\n".join(lines) + "\n", encoding="utf-8")
    result = subprocess.run(
        ["/usr/sbin/debugfs", "-w", "-f", str(commands), str(partition)],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=120, check=False,
    )
    if result.returncode != 0:
        raise ValueError(f"debugfs failed with code {result.returncode}; confirm ext4 feature support.")
    for index, (source, _) in enumerate(files):
        actual = work / f"check-{index}"
        if not actual.is_file() or hashlib.sha256(actual.read_bytes()).digest() != hashlib.sha256(source.read_bytes()).digest():
            detail = result.stderr.decode("utf-8", "replace").splitlines()[-4:]
            raise ValueError(f"Offline seed verification failed for {files[index][1]}. {' '.join(detail)}")


def write_tables(disk, low, guid, entries, root_offset, size):
    last = size // SECTOR - 1
    sectors = (len(entries) + SECTOR - 1) // SECTOR
    high = last - sectors - 1
    struct.pack_into("<Q", entries, root_offset + 40, high)
    digest = crc(entries)
    disk.truncate(size)
    disk.seek(0x1CA)
    disk.write(struct.pack("<I", min(last, 0xffffffff)))
    for current, other, table in [(1, last, 2), (last, 1, last - sectors)]:
        header = bytearray(GPT.pack(b"EFI PART", 0x10000, 92, 0, 0, current, other,
                                    low, high, guid, table, len(entries) // 128, 128, digest))
        struct.pack_into("<I", header, 16, crc(header))
        disk.seek(table * SECTOR)
        disk.write(entries)
        disk.seek(current * SECTOR)
        disk.write(header.ljust(SECTOR, b"\0"))
    disk.flush()
    os.fsync(disk.fileno())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("raw", type=Path, help="private working copy of the Debian raw image")
    parser.add_argument("seed", type=Path, help="directory with NoCloud user-data and meta-data")
    parser.add_argument("--size-gib", type=int, default=64)
    args = parser.parse_args()
    raw = args.raw.absolute()
    info = raw.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or not 32 <= args.size_gib <= 128:
        raise ValueError("Expected a private regular disk image and a 32–128 GiB destination.")
    size = args.size_gib * 1024**3
    if size < info.st_size:
        raise ValueError("Refusing to shrink the disk.")
    os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix="seed-", dir=str(raw.parent)) as folder, raw.open("r+b") as disk:
        work = Path(folder)
        if any(c.isspace() for c in str(work)):
            raise ValueError("debugfs working path cannot contain whitespace.")
        low, guid, entries, (offset, start, end) = read_gpt(disk)
        root = work / "root.ext4"
        size_before = (end - start + 1) * SECTOR
        disk.seek(start * SECTOR)
        with root.open("xb") as output:
            transfer(disk, output, size_before)
        seed_ext4(root, args.seed, work)
        if root.stat().st_size != size_before:
            raise ValueError("Unexpected seed partition size.")
        disk.seek(start * SECTOR)
        with root.open("rb") as source:
            transfer(source, disk, size_before)
        write_tables(disk, low, guid, entries, offset, size)
        read_gpt(disk)
    print(f"Seeded and verified a {args.size_gib} GiB VMM boot disk.")


if __name__ == "__main__":
    main()
