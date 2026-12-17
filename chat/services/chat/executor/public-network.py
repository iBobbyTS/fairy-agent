"""Manage the dedicated VMM's task-only IPv4 forwarding policy."""

import hashlib
import ipaddress
import json
from pathlib import Path
import re
import subprocess
import sys


BRIDGE = "chat-public0"
SUBNET = ipaddress.IPv4Network("172.31.252.0/24")
GATEWAY = str(SUBNET.network_address + 1)
TABLE = "chat_executor_public"
RUNTIME = Path("/run/chat-executor-engine")
RESOLV = RUNTIME / "public-resolv.conf"
STATE = RUNTIME / "public-network.json"
DNS = ("1.1.1.1", "9.9.9.9")
DOCKER = ("/opt/chat-executor/runtime/docker/docker", "--host", f"unix://{RUNTIME}/docker.sock")
BRIDGE_OPTIONS = {
    "com.docker.network.bridge.name": BRIDGE,
    "com.docker.network.bridge.enable_icc": "false",
    "com.docker.network.bridge.enable_ip_masquerade": "false",
}
SPECIAL = (
    "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
    "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16",
    "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4",
)


def command(*args, rules=None):
    return subprocess.run(args, input=rules, text=True, check=True, stdout=subprocess.PIPE,
                          timeout=25).stdout


def settings(config):
    if not isinstance(config, dict) or set(config) != {"uplink", "blockedPublicIpv4"}:
        raise ValueError("Invalid public network settings.")
    uplink = config["uplink"]
    if not isinstance(uplink, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,14}", uplink) \
            or uplink in ("lo", BRIDGE):
        raise ValueError("Choose the VMM's internet uplink interface.")
    blocked = config["blockedPublicIpv4"]
    if not isinstance(blocked, list) or len(blocked) > 64 or any(not isinstance(net, str) for net in blocked):
        raise ValueError("Supply up to 64 protected public IPv4 addresses or CIDRs.")
    return uplink, tuple(sorted({str(ipaddress.IPv4Network(net)) for net in blocked}))


def ruleset(uplink, blocked):
    addresses = ", ".join(str(net) for net in ipaddress.collapse_addresses(
        ipaddress.IPv4Network(text) for text in (*SPECIAL, *blocked)))
    return f"""
destroy table inet {TABLE}
destroy table bridge {TABLE}
destroy table ip {TABLE}
table bridge {TABLE} {{
    chain forward {{
        type filter hook forward priority -200; policy accept;
        meta ibrname "{BRIDGE}" drop
        meta obrname "{BRIDGE}" drop
    }}
}}
table inet {TABLE} {{
    set blocked {{
        type ipv4_addr; flags interval;
        elements = {{ {addresses} }}
    }}
    chain input {{
        type filter hook input priority -20; policy accept;
        iifname "{BRIDGE}" drop
    }}
    chain output {{
        type filter hook output priority -20; policy accept;
        oifname "{BRIDGE}" drop
    }}
    chain forward {{
        type filter hook forward priority -20; policy drop;
        iifname "{BRIDGE}" oifname "{uplink}" ip saddr {SUBNET} ip daddr @blocked drop
        iifname "{BRIDGE}" oifname "{uplink}" ip saddr {SUBNET} ct direction original ct state {{ new, established, related }} accept
        iifname "{uplink}" oifname "{BRIDGE}" ip daddr {SUBNET} ct direction reply ct state {{ established, related }} accept
    }}
}}
table ip {TABLE} {{
    chain postrouting {{
        type nat hook postrouting priority srcnat; policy accept;
        iifname "{BRIDGE}" oifname "{uplink}" ip saddr {SUBNET} masquerade
    }}
}}
"""


def fingerprint():
    return hashlib.sha256("".join(
        command("/usr/sbin/nft", "--stateless", "-nn", "list", "table", family, TABLE)
        for family in ("bridge", "inet", "ip")).encode()).hexdigest()


def network():
    ids = command(*DOCKER, "network", "ls", "--filter", f"name=^{BRIDGE}$", "--format", "{{.Name}}").splitlines()
    if not ids:
        command(*DOCKER, "network", "create", "--driver", "bridge", "--ipv4=true", "--ipv6=false",
                "--subnet", str(SUBNET), "--gateway", GATEWAY,
                *(f"--opt={name}={value}" for name, value in BRIDGE_OPTIONS.items()), BRIDGE)
    actual, = json.loads(command(*DOCKER, "network", "inspect", BRIDGE))
    if (actual["Name"] != BRIDGE or actual["Driver"] != "bridge" or actual["Scope"] != "local"
            or actual["Internal"] or actual["EnableIPv6"] or not actual["EnableIPv4"]
            or actual["IPAM"]["Config"] != [{"Subnet": str(SUBNET), "Gateway": GATEWAY}]
            or actual["Options"] != BRIDGE_OPTIONS or not re.fullmatch(r"[a-f0-9]{64}", actual["Id"])):
        raise ValueError("The Docker task network differs from the fixed public network.")
    return actual["Id"]


def resolver():
    return "".join(f"nameserver {ip}\n" for ip in DNS)


def setup(config):
    uplink, blocked = settings(config)
    routes = json.loads(command("/usr/sbin/ip", "-j", "-4", "route", "show", "table", "all"))
    if not any(route.get("dst") == "default" and route.get("dev") == uplink and route.get("gateway") for route in routes):
        raise ValueError("The public task uplink needs an IPv4 gateway.")
    for route in routes:
        if route.get("dev") != BRIDGE and route.get("dst") not in (None, "default"):
            if SUBNET.overlaps(ipaddress.IPv4Network(route["dst"], strict=False)):
                raise ValueError("The task subnet overlaps an existing VMM route.")
    command("/usr/sbin/nft", "-f", "-", rules=ruleset(uplink, blocked))
    network_id = network()
    RESOLV.write_text(resolver(), encoding="ascii")
    RESOLV.chmod(0o444)
    command("/usr/sbin/sysctl", "-w", "net.ipv4.ip_forward=1")
    STATE.write_text(json.dumps({"id": network_id, "fingerprint": fingerprint(), "config": config}))


def check(config):
    state = json.loads(STATE.read_text())
    if (state["config"] != config or state["fingerprint"] != fingerprint()
            or Path("/proc/sys/net/ipv4/ip_forward").read_text().strip() != "1"
            or RESOLV.read_text(encoding="ascii") != resolver()
            or not re.fullmatch(r"[a-f0-9]{64}", state["id"])):
        raise ValueError("The public task firewall, forwarding or DNS configuration changed.")
    return state["id"]


if __name__ == "__main__":
    try:
        action, path = sys.argv[1:]
        config = json.loads(Path(path).read_text())["publicNetwork"]
        if action == "setup":
            setup(config)
        elif action == "check":
            print(check(config))
        else:
            raise ValueError("Use setup or check.")
    except (KeyError, ValueError, OSError, subprocess.SubprocessError) as error:
        sys.exit(f"Public task network unavailable: {error}")
