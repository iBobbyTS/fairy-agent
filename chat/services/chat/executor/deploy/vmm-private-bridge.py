#!/usr/bin/env python3
"""Resolve a DSM private VMM network UUID to its current Open vSwitch bridge."""
import json
import re
import subprocess
import sys


def dsm(method, version, *params):
    result = subprocess.run(
        ["/usr/syno/bin/synowebapi", "--exec", "api=SYNO.Virtualization.Network",
         "method=" + method, "version=" + str(version), *params],
        check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=5,
    )
    reply = json.loads(result.stdout)
    if not reply.get("success"):
        raise ValueError("DSM could not read the private virtual network.")
    return reply["data"]


def ovs(*args):
    return subprocess.run(["/usr/bin/ovs-vsctl", "--timeout=3", *args], capture_output=True,
                          text=True, timeout=4)


def resolve(network_id):
    if not re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", network_id):
        raise ValueError("Expected a private VMM network UUID.")
    networks = dsm("list", 1)["networks"]
    network, = [item for item in networks if item.get("network_id") == network_id]
    if network.get("type") != "private":
        raise ValueError("The selected VMM network must be private.")
    guests = dsm("get", 2, "network_id=" + json.dumps(network_id))["guests"]
    expected = set()
    for guest in guests:
        mac = guest.get("mac_addr", "").lower()
        if not re.fullmatch(r"(?:[0-9a-f]{2}:){5}[0-9a-f]{2}", mac):
            raise ValueError("Unexpected VMM network adapter.")
        expected.add("tap" + mac.replace(":", ""))
    bridges = set()
    for tap in expected:
        result = ovs("port-to-br", tap)
        if result.returncode == 0:
            bridges.add(result.stdout.strip())
    if not bridges:
        return ""
    bridge, = bridges
    if not re.fullmatch(r"PN[0-9]+", bridge):
        raise ValueError("DSM returned an unexpected private bridge.")
    result = ovs("list-ports", bridge)
    result.check_returncode()
    if set(result.stdout.split()) - expected - {"aexpvmm"}:
        raise ValueError("Private bridge contains an unexpected port.")
    return bridge


if __name__ == "__main__":
    try:
        print(resolve(sys.argv[1]))
    except (ValueError, KeyError, OSError, subprocess.SubprocessError) as error:
        sys.exit(str(error))
