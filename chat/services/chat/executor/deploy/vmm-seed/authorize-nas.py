#!/usr/bin/env python3
"""Authorize a dedicated NAS deployment identity in one already running VM."""

import argparse
import base64
import ipaddress
import json
import os
from pathlib import Path
import stat
import subprocess
import uuid

ROOT = Path("/root/.ssh/chat-executor")
LIBVIRT = Path("/var/packages/Virtualization/target/usr")
HOST_ALIAS = "agent-executor-production"


def private_folder(path):
    path.mkdir(mode=0o700, exist_ok=True)
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o077:
        raise ValueError("Expected a private directory owned by root.")


def read_host_pin(path):
    fields = path.read_text().strip().split()
    if len(fields) < 3 or fields[:2] != [HOST_ALIAS, "ssh-ed25519"]:
        raise ValueError("Provide the seeded guest host-key pin.")
    base64.b64decode(fields[2], validate=True)
    return " ".join(fields[:3]) + "\n"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("guest", type=uuid.UUID)
    parser.add_argument("guest_ipv4", type=ipaddress.IPv4Address)
    parser.add_argument("nas_ipv4", type=ipaddress.IPv4Address)
    parser.add_argument("host_pin", type=Path)
    args = parser.parse_args()
    if os.geteuid() != 0:
        parser.error("Run on the NAS as root with existing VMM administration rights.")
    if not args.guest_ipv4.is_private or not args.nas_ipv4.is_private:
        parser.error("Use private LAN addresses.")
    pin = read_host_pin(args.host_pin)
    os.umask(0o077)
    private_folder(ROOT.parent)
    private_folder(ROOT)
    key = ROOT / "deploy-key"
    known = ROOT / "known_hosts"
    if known.exists() and known.read_text() != pin:
        raise ValueError("The existing deployment host pin does not match.")
    if not key.exists():
        subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(key),
                        "-C", "nas-chat-executor-deploy"], check=True, timeout=20)
    info = key.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o077:
        raise ValueError("Unsafe deployment private key.")
    public = subprocess.check_output(["ssh-keygen", "-y", "-f", str(key)], text=True, timeout=10).strip()
    payload = json.dumps({
        "execute": "guest-ssh-add-authorized-keys",
        "arguments": {"username": "agentdeploy",
                      "keys": [f'from="{args.nas_ipv4}",restrict {public}'], "reset": False},
    }, separators=(",", ":"))
    response = subprocess.check_output(
        ["env", f"LD_LIBRARY_PATH={LIBVIRT / 'lib'}", str(LIBVIRT / "local/bin/virsh"),
         "qemu-agent-command", str(args.guest), payload, "--timeout", "10"], text=True, timeout=20,
    )
    if "return" not in json.loads(response):
        raise RuntimeError("Guest Agent did not add the dedicated public key.")
    known.write_text(pin)
    config = ROOT / "ssh_config"
    config.write_text(
        "Host agent-executor-deploy\n"
        f"    HostName {args.guest_ipv4}\n"
        "    User agentdeploy\n"
        f"    IdentityFile {key}\n"
        "    IdentitiesOnly yes\n"
        f"    HostKeyAlias {HOST_ALIAS}\n"
        f"    UserKnownHostsFile {known}\n"
        "    BatchMode yes\n"
        "    StrictHostKeyChecking yes\n"
    )
    subprocess.run(["ssh", "-F", str(config), "-o", "ConnectTimeout=8",
                    "agent-executor-deploy", "sudo -n true"], check=True, timeout=20)
    print("NAS deployment identity verified.")


if __name__ == "__main__":
    main()
