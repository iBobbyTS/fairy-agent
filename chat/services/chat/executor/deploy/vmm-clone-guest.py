#!/usr/bin/env python3
"""Seal a fresh executor template and configure address and mTLS in each clone."""

import ipaddress
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import sys

CURRENT = Path("/opt/chat-executor/current").resolve()
LEDGER = Path("/var/lib/chat-executor/state/ledger.sqlite")
IDENTITY = Path("/etc/chat-executor-clone")
NETWORK = IDENTITY / "network.json"
BROKER = "chat-executor.service"
NET_UNIT = "chat-executor-clone-network.service"
TARGET = Path("/usr/local/libexec/chat-executor-clone.py")


def run(*args):
    subprocess.run(args, check=True, timeout=30)


def write(path, content):
    temporary = path.with_suffix(path.suffix + ".new")
    temporary.write_text(content)
    temporary.replace(path)


def seal():
    config = json.loads((CURRENT / "broker.json").read_text())
    if config.get("poolMember") is not True or config.get("documents"):
        raise ValueError("Seal only a dedicated, newly built execution worker.")
    with sqlite3.connect(f"file:{LEDGER}?mode=ro", uri=True) as db:
        if db.execute("SELECT 1 FROM generations LIMIT 1").fetchone():
            raise ValueError("The template has been used for execution.")
    run("systemctl", "is-active", "--quiet", "qemu-guest-agent.service")
    TARGET.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(Path(__file__).resolve(), TARGET)
    IDENTITY.mkdir(mode=0o700, exist_ok=True)
    unit_dir = Path("/etc/systemd/system")
    (unit_dir / NET_UNIT).write_text(
        "[Unit]\nDescription=Configure the executor clone address\n"
        "[Service]\nType=oneshot\nRemainAfterExit=yes\n"
        f"ExecStart=/usr/bin/python3 -I -B {TARGET} network\n"
    )
    broker_unit = unit_dir / BROKER
    lines = []
    for line in broker_unit.read_text().splitlines():
        key, _, value = line.partition("=")
        if key in ("After", "Wants") and "network-online.target" in value.split():
            dependencies = [name for name in value.split() if name != "network-online.target"]
            if dependencies:
                lines.append(key + "=" + " ".join(dependencies))
        else:
            lines.append(line)
    # The clone network unit configures the interface directly. Desktop/server
    # network managers cannot report its readiness to network-online.target.
    write(broker_unit, "\n".join(lines) + "\n")
    dropin = unit_dir / f"{BROKER}.d"
    (dropin / "20-clone-network.conf").write_text(
        f"[Unit]\nRequires={NET_UNIT}\nAfter={NET_UNIT}\n"
        f"ConditionPathExists={NETWORK}\n"
    )
    run("systemctl", "disable", "--now", BROKER)
    run("systemctl", "disable", "--now", "ssh.service")
    # State from the seed is local to the build VM. The guest agent is the only
    # initialization path for a clone, and its isolated NIC starts unconfigured.
    Path("/etc/cloud/cloud-init.disabled").touch()
    for file in Path("/etc/systemd/network").glob("*cloud-init*"):
        file.unlink()
    for file in Path("/etc/network/interfaces.d").glob("*cloud-init*"):
        file.unlink()
    for file in Path("/etc/netplan").glob("*cloud-init*"):
        file.unlink()
    for file in Path("/etc/ssh").glob("ssh_host_*"):
        file.unlink()
    for user in (Path("/root"), *Path("/home").iterdir()):
        (user / ".ssh/authorized_keys").unlink(missing_ok=True)
    for name in ("certFile", "keyFile"):
        Path(config["listen"][name]).unlink(missing_ok=True)
    for folder in Path("/var/tmp").glob("agent-pool-worker.*"):
        if folder.is_dir() and not folder.is_symlink():
            shutil.rmtree(folder)
    shutil.rmtree("/var/lib/cloud", ignore_errors=True)
    Path("/var/lib/systemd/random-seed").unlink(missing_ok=True)
    NETWORK.unlink(missing_ok=True)
    Path("/etc/machine-id").write_text("")
    run("systemctl", "daemon-reload")
    print("Template sealed. Shut it down before enabling the cloner.")


def network():
    data = json.loads(NETWORK.read_text())
    host = ipaddress.IPv4Address(data["host"])
    if host not in ipaddress.IPv4Network("10.231.86.0/28") or not 2 <= int(str(host).split(".")[-1]) <= 14:
        raise ValueError("Unexpected isolated clone address.")
    mac = data["mac"].lower()
    if not re.fullmatch(r"(?:[0-9a-f]{2}:){5}[0-9a-f]{2}", mac):
        raise ValueError("Unexpected clone MAC.")
    nic, = [path.name for path in Path("/sys/class/net").iterdir()
            if (path / "address").read_text().strip() == mac]
    run("ip", "link", "set", nic, "up")
    run("ip", "-4", "addr", "flush", "dev", nic, "scope", "global")
    run("ip", "-4", "addr", "add", f"{host}/28", "dev", nic)
    run("ip", "-4", "route", "replace", "default", "via", "10.231.86.1", "dev", nic)
    Path("/etc/resolv.conf").unlink(missing_ok=True)
    Path("/etc/resolv.conf").write_text("nameserver 1.1.1.1\nnameserver 9.9.9.9\n")


def configure():
    payload = json.load(sys.stdin)
    cfgfile = CURRENT / "broker.json"
    cfg = json.loads(cfgfile.read_text())
    if cfg.get("poolMember") is not True or cfg.get("documents") or NETWORK.exists():
        raise ValueError("The clone must boot from a sealed, unconfigured template.")
    write(NETWORK, json.dumps({key: payload[key] for key in ("host", "mac")}))
    try:
        for setting, key in (("caFile", "ca"), ("certFile", "cert"), ("keyFile", "key")):
            write(Path(cfg["listen"][setting]), payload[key])
        cfg["listen"]["host"] = payload["host"]
        cfg["limits"]["idleMs"] = payload["idleMs"]
        if cfg.get("publicNetwork"):
            matches = [path.name for path in Path("/sys/class/net").iterdir()
                       if (path / "address").read_text().strip() == payload["mac"].lower()]
            uplink, = matches
            cfg["publicNetwork"]["uplink"] = uplink
        write(cfgfile, json.dumps(cfg))
        run("systemctl", "enable", "--now", BROKER)
    except Exception:
        NETWORK.unlink(missing_ok=True)
        raise


if __name__ == "__main__":
    os.umask(0o077)
    if os.geteuid() != 0:
        raise SystemExit("Root is required.")
    action, = sys.argv[1:]
    {"seal": seal, "configure": configure, "network": network}[action]()
