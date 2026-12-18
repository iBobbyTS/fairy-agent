"""Manage only this checkout’s loopback Code gateway. No production bindings."""
import argparse
import fcntl
import http.client
import json
import os
from pathlib import Path
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time

from credentials import read_env

ENTRY = "services/gateway/local-code.mjs"
URL = "http://host.lima.internal:8790"
PORT = 8790


def private(path, limit):
    info = path.lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1
            or stat.S_IMODE(info.st_mode) != 0o600 or info.st_size > limit):
        raise ValueError("Unsafe local state")
    return json.loads(path.read_bytes())


def identity(pid, frontend):
    # Check the actual process, not just the PID in a file that may outlive it.
    if type(pid) is not int or pid <= 1:
        raise ValueError("Invalid PID")
    ps = subprocess.run(["ps", "-ww", "-p", str(pid), "-o", "lstart=", "-o", "command="],
                        capture_output=True, text=True, timeout=3, env={"LC_ALL": "C", "TZ": "UTC"})
    if ps.returncode == 1 and not ps.stdout.strip():
        return None
    ps.check_returncode()
    line = ps.stdout.strip()
    cwd = subprocess.check_output(["lsof", "-a", "-p", str(pid), "-d", "cwd", "-Fn"],
                                  text=True, timeout=4, stderr=subprocess.DEVNULL)
    if not line.endswith("/node " + ENTRY) or "n" + str(frontend) not in cwd.splitlines():
        raise ValueError("Foreign process")
    return line


def ready(pid):
    listener = subprocess.run(["lsof", "-nP", "-a", "-p", str(pid), f"-iTCP@127.0.0.1:{PORT}",
                               "-sTCP:LISTEN", "-t"], capture_output=True, text=True, timeout=4)
    if listener.returncode or listener.stdout.strip() != str(pid):
        return False
    conn = http.client.HTTPConnection("127.0.0.1", PORT, timeout=1)
    try:
        conn.request("GET", "/healthz")
        r = conn.getresponse()
        return r.status == 200 and json.loads(r.read(257)) == {"ok": True}
    except (OSError, ValueError, http.client.HTTPException):
        return False
    finally:
        conn.close()


def stop(record, pid):
    os.kill(pid, signal.SIGTERM)
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            record.unlink()
            return
        time.sleep(0.1)
    raise RuntimeError("Gateway did not stop; record retained")


def manage(action, state, frontend):
    record = state / "local-gateway.json"
    try:
        old = private(record, 16384)
    except FileNotFoundError:
        old = None
    if old is not None:
        pid = old["pid"]
        actual = identity(pid, frontend)
        if actual is None:
            if action != "status":
                record.unlink()
            old = None
        elif actual != old["identity"] or old["workspace"] != str(frontend):
            raise RuntimeError("Refusing to manage another process")
    settings = state / "local.env"
    cfg = read_env(settings) if action != "down" and settings.exists() else {}
    if cfg.get("FAIRY_CODE_URL") != URL:
        if old and action != "status":
            stop(record, pid)
        if old and action == "status":
            raise RuntimeError("Gateway still running; apply changed settings with up")
        print("Local gateway: stopped" if action == "down" else "Local gateway: not enabled")
        return
    devices = state / "code-devices.json"
    try:
        token = cfg["FAIRY_CODE_TOKEN"]
        if not token:
            raise ValueError("Missing Code token")
        files = [settings, devices, frontend / ENTRY, frontend / "services/gateway/src/code-delegations.ts"]
        files.extend(Path(row["keyFile"]) for row in private(devices, 65536))
        stamps = [[s.st_ino, s.st_ctime_ns] for s in (p.lstat() for p in files)]
        env = {"FAIRY_CODE_TOKEN": token, "FAIRY_CODE_DEVICES_FILE": str(devices)}
        command = [shutil.which("node") or "node", ENTRY]
        subprocess.run([*command, "--check"], cwd=frontend, env=env, timeout=6, check=True,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except (OSError, KeyError, TypeError, ValueError, subprocess.SubprocessError):
        if old and action == "up" and identity(pid, frontend) == old["identity"]:
            stop(record, pid)
        raise RuntimeError("Check the private device list, bridge keys and Code token") from None
    if old and old["stamps"] == stamps and ready(pid):
        print(f"Local gateway: running (pid {pid})")
        return
    if action == "status":
        raise RuntimeError("Local gateway is not current or ready")
    if old:
        if identity(pid, frontend) != old["identity"]:
            raise RuntimeError("Gateway changed during verification")
        stop(record, pid)
    child = subprocess.Popen(command, cwd=frontend, env=env, start_new_session=True,
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        deadline = time.monotonic() + 10
        while child.poll() is None and time.monotonic() < deadline:
            if ready(child.pid):
                info = {"pid": child.pid, "identity": identity(child.pid, frontend),
                        "workspace": str(frontend), "stamps": stamps}
                with tempfile.NamedTemporaryFile(mode="w", dir=state, delete=False) as out:
                    json.dump(info, out)
                os.replace(out.name, record)
                print(f"Local gateway: running (pid {child.pid})")
                return
            time.sleep(0.1)
        raise RuntimeError("Local gateway did not start; check port 8790")
    except BaseException:
        child.terminate()
        child.wait(timeout=5)
        raise


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("up", "down", "status"))
    parser.add_argument("state", type=Path)
    parser.add_argument("workspace", type=Path)
    args = parser.parse_args()
    state = args.state.resolve()
    if not state.exists() and args.action != "up":
        sys.exit(0)
    try:
        fd = os.open(state / "local-gateway.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "r+") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            manage(args.action, state, (args.workspace / "web-frontend").resolve())
    except RuntimeError as error:
        sys.exit(str(error))
    except (ValueError, KeyError, OSError, TypeError, subprocess.SubprocessError):
        sys.exit("Local gateway: cannot verify configuration or process ownership")
