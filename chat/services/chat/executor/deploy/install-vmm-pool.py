#!/usr/bin/env python3
"""Install the pool release and systemd unit on DSM without starting it."""
import argparse
import re
import subprocess
from pathlib import Path

from common import atomic, hash_file, output, require_root, run


ENTRY = ("vmm-pool.mjs", "vmm-pool-scheduler.mjs", "vmm-pool-power.mjs", "vmm-clones.mjs",
         "broker.mjs", "scheduler.mjs", "storage.mjs", "docker-backend.mjs", "document-relay.mjs",
         "document-power.mjs")


def main():
    require_root()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--node", type=Path, required=True, help="Verified Node v24 executable for this DSM host")
    parser.add_argument("--node-sha256", required=True)
    args = parser.parse_args()
    if hash_file(args.node) != args.node_sha256:
        parser.error("Node executable checksum did not match.")
    if not re.fullmatch(r"v24\.\d+\.\d+", output(args.node.resolve(), "-v")):
        parser.error("Node v24 is required for the VMM pool.")
    here = Path(__file__).resolve().parent
    root = Path("/opt/chat-executor-pool")
    state = Path("/var/lib/chat-executor-pool")
    env = Path("/etc/chat-executor-pool")
    for directory in (root, root / "executor", state, env):
        directory.mkdir(mode=0o700, exist_ok=True)
        stat = directory.lstat()
        if directory.is_symlink() or not directory.is_dir() or stat.st_uid != 0 or stat.st_mode & 0o022:
            raise ValueError(f"Unsafe pool directory {directory}")
    active = subprocess.run(["systemctl", "is-active", "--quiet", "chat-executor-pool.service"], check=False)
    if active.returncode == 0:
        raise ValueError("Stop the pool in a maintenance window before replacing its release.")
    atomic(root / "node", args.node.read_bytes(), 0o700)
    atomic(root / "vmm-pool.defaults.json", (here / "vmm-pool.defaults.json").read_bytes(), 0o600)
    for name in ENTRY:
        atomic(root / "executor" / name, (here.parent / name).read_bytes(), 0o600)
    atomic(root / "executor/vmm-clone-qga.py", (here / "vmm-clone-qga.py").read_bytes(), 0o600)
    unit = "chat-executor-pool.service"
    atomic(Path("/etc/systemd/system") / unit, (here / unit).read_bytes(), 0o644)
    run("systemctl", "daemon-reload")
    print("Installed. Configure /etc/chat-executor-pool/pool.json and TLS before starting the service.")


if __name__ == "__main__":
    main()
