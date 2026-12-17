#!/usr/bin/env python3
"""Initialize a verified DSM clone through libvirt, before sending it any task data."""

import base64
import ctypes as c
import json
import re
import sys
import time


def function(lib, name, result, *arguments):
    method = getattr(lib, name)
    method.restype = result
    method.argtypes = arguments
    return method


def main():
    guest_id, = sys.argv[1:]
    if not re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", guest_id):
        raise ValueError("Invalid execution clone UUID.")
    payload = sys.stdin.buffer.read(32_769)
    if len(payload) > 32_768:
        raise ValueError("Clone identity is too large.")
    print("load_libvirt", flush=True)
    lib = c.CDLL("/var/packages/Virtualization/target/lib/libvirt.so.0")
    qemu = c.CDLL("/var/packages/Virtualization/target/lib/libvirt-qemu.so.0")
    free = function(c.CDLL(None), "free", None, c.c_void_p)
    connect = function(lib, "virConnectOpen", c.c_void_p, c.c_char_p)
    disconnect = function(lib, "virConnectClose", c.c_int, c.c_void_p)
    lookup = function(lib, "virDomainLookupByUUIDString", c.c_void_p, c.c_void_p, c.c_char_p)
    release = function(lib, "virDomainFree", c.c_int, c.c_void_p)
    command = function(qemu, "virDomainQemuAgentCommand", c.c_void_p, c.c_void_p, c.c_char_p, c.c_int, c.c_uint)
    print("connect_libvirt", flush=True)
    conn = connect(b"qemu:///system")
    if not conn:
        raise RuntimeError("Could not connect to DSM libvirt.")
    try:
        print("lookup_domain", flush=True)
        domain = lookup(conn, guest_id.encode("ascii"))
        if not domain:
            raise RuntimeError("Could not locate the verified clone.")
        try:
            def send(kind, **arguments):
                request = json.dumps({"execute": kind, "arguments": arguments}).encode()
                pointer = command(domain, request, 3, 0)
                if not pointer:
                    raise OSError("The clone guest agent is not ready.")
                try:
                    return json.loads(c.string_at(pointer))["return"]
                finally:
                    free(pointer)

            print("guest_ping", flush=True)
            expires = time.monotonic() + 40
            while True:
                try:
                    send("guest-ping")
                    break
                except OSError:
                    if time.monotonic() >= expires:
                        raise
                    time.sleep(1)
            print("guest_configure", flush=True)
            expires = time.monotonic() + 20
            process = send("guest-exec", path="/usr/bin/python3", arg=[
                "-I", "-B", "/usr/local/libexec/chat-executor-clone.py", "configure",
            ], **{"input-data": base64.b64encode(payload).decode("ascii")})
            while time.monotonic() < expires:
                status = send("guest-exec-status", pid=process["pid"])
                if status["exited"]:
                    if status.get("exitcode") != 0:
                        raise RuntimeError("Guest-side initialization failed.")
                    return
                time.sleep(.5)
            raise TimeoutError("Guest-side initialization did not finish.")
        finally:
            release(domain)
    finally:
        disconnect(conn)


if __name__ == "__main__":
    main()
