import ctypes
import os
from pathlib import Path
import subprocess
import sys


MAX_COMMAND_BYTES = 64 * 1024
WORK_DIRECTORY = Path("/work")
SYSTEM_PATH = "/usr/local/bin:/usr/bin:/bin"
PR_GET_SECCOMP = 21
PR_GET_NO_NEW_PRIVS = 39


def kernel_constraints_available():
    if sys.platform != "linux":
        return False
    try:
        status = {}
        for line in Path("/proc/self/status").read_text(encoding="ascii").splitlines():
            field, separator, value = line.partition(":")
            if field in {"Seccomp", "NoNewPrivs", "CapEff", "CapBnd"}:
                if not separator or field in status:
                    return False
                status[field] = value.strip()
        if any(not status.get(field) or status[field].strip("0") for field in ("CapEff", "CapBnd")):
            return False

        missing = []
        for field, option, required in (("Seccomp", PR_GET_SECCOMP, 2), ("NoNewPrivs", PR_GET_NO_NEW_PRIVS, 1)):
            if field not in status:
                missing.append((option, required))
            elif status[field] != str(required):
                return False
        if not missing:
            return True

        # Some older kernels omit these status fields. Query only the missing values.
        prctl = ctypes.CDLL(None).prctl
        prctl.argtypes = [ctypes.c_int, *([ctypes.c_ulong] * 4)]
        prctl.restype = ctypes.c_int
        return all(prctl(option, 0, 0, 0, 0) == required for option, required in missing)
    except (AttributeError, OSError, ValueError):
        return False


def read_command(stream):
    data = stream.read(MAX_COMMAND_BYTES + 1)
    if not data or len(data) > MAX_COMMAND_BYTES or b"\x00" in data:
        raise ValueError("Expected 1 to 65536 command bytes without NUL.")
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError as error:
        raise ValueError("Expected a UTF-8 command.") from error


def main(public_internet=False):
    if os.geteuid() == 0 or os.getegid() == 0:
        print("Executor requires a non-root UID and GID.", file=sys.stderr)
        return 126
    if not kernel_constraints_available():
        print("Executor requires seccomp filtering, no-new-privileges, and empty capability sets.", file=sys.stderr)
        return 126

    try:
        command = read_command(sys.stdin.buffer)
    except ValueError as error:
        print(error, file=sys.stderr)
        return 125

    home = WORK_DIRECTORY / "home"
    temporary = WORK_DIRECTORY / "tmp" if public_internet else Path("/tmp")
    environment = {
        "HOME": str(home),
        "LANG": "C.UTF-8",
        "LC_ALL": "C.UTF-8",
        "LOGNAME": "executor",
        "PATH": f"{WORK_DIRECTORY / 'venv/bin'}:{SYSTEM_PATH}",
        "PIP_DISABLE_PIP_VERSION_CHECK": "1",
        "TMPDIR": str(temporary),
        "TZ": "UTC",
        "USER": "executor",
    }
    if not public_internet:
        environment["PIP_NO_INDEX"] = "1"
    try:
        os.umask(0o077)
        home.mkdir(mode=0o700, exist_ok=True)
        os.chdir(WORK_DIRECTORY)
        if public_internet:
            temporary.mkdir(mode=0o700, exist_ok=True)
            venv = WORK_DIRECTORY / "venv"
            if not (venv / "bin/pip").is_file():
                result = subprocess.run(
                    [sys.executable, "-I", "-m", "venv", "--system-site-packages", str(venv)],
                    env=environment, stdin=subprocess.DEVNULL,
                )
                if result.returncode != 0:
                    return 126
        with open(os.devnull, "rb") as empty:
            os.dup2(empty.fileno(), sys.stdin.fileno())
        os.execve("/bin/bash", ["bash", "--noprofile", "--norc", "-c", command, "run_container"], environment)
    except OSError as error:
        print(f"Cannot start executor shell (errno {error.errno}).", file=sys.stderr)
        return 126


if __name__ == "__main__":
    if sys.argv[1:] not in ([], ["--public-internet"]):
        sys.exit(125)
    sys.exit(main(public_internet=bool(sys.argv[1:])))
