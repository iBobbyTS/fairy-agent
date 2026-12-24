"""DSM-side receiver. Input arrives on SSH stdin, stdout is a fixed status only."""
import fcntl
import json
import os
from pathlib import Path
import re
import sys
import tempfile


def use_chat_owner(directory):
    # Older Chat installations are private to the SSH operator, not root.
    # Drop privileges before opening any file; install still checks both owners.
    if directory.name != "agent-chat" or os.geteuid() != 0:
        return
    owner = directory.lstat().st_uid
    if owner and str(owner) == os.environ.get("SUDO_UID"):
        gid = int(os.environ["SUDO_GID"])
        os.setgroups([])
        os.setgid(gid)
        os.setuid(owner)


def install(directory, values, apply):
    if not values or any(not re.fullmatch(r"[A-Z][A-Z0-9_]*", key) or
                         not re.fullmatch(r"[a-zA-Z0-9_./~+=:@%-]+", value)
                         for key, value in values.items()):
        raise ValueError("Invalid env update")
    path = directory / ".env"
    for item in (directory, path):
        info = item.lstat()
        if item.is_symlink() or info.st_uid != os.geteuid() or info.st_mode & 0o077:
            raise ValueError("Expected private owner-only files")
    if not path.is_file() or path.stat().st_nlink != 1:
        raise ValueError("Invalid env file")
    with path.open("rb") as current:
        fcntl.flock(current, fcntl.LOCK_EX)
        if not os.path.samestat(os.fstat(current.fileno()), path.stat()):
            raise ValueError("Concurrent update")
        original = current.read().decode()
        remaining = dict(values)
        lines = []
        for line in original.splitlines(keepends=True):
            match = re.match(r"^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=", line)
            if match and match[1] in values:
                key = match[1]
                if key not in remaining:
                    raise ValueError("Duplicate setting")
                line = f"{key}={remaining.pop(key)}\n"
            lines.append(line)
        updated = "".join(lines)
        if updated and not updated.endswith("\n"):
            updated += "\n"
        updated += "".join(f"{k}={v}\n" for k, v in remaining.items())
        if updated == original:
            return "unchanged"
        if not apply:
            return "would update"
        for target, content in ((directory / ".env.before-credentials", original), (path, updated)):
            with tempfile.NamedTemporaryFile(dir=directory, mode="w", delete=False) as stream:
                try:
                    stream.write(content)
                    stream.flush()
                    os.fsync(stream.fileno())
                    os.replace(stream.name, target)
                finally:
                    if os.path.exists(stream.name):
                        os.unlink(stream.name)
        return "updated"


if __name__ == "__main__":
    data = json.load(sys.stdin)
    if data["project"] not in ("agent-chat", "fairy-connector", "fairy-model-management"):
        sys.exit(64)
    directory = Path("/volume1/docker") / data["project"]
    use_chat_owner(directory)
    print(install(directory, data["values"], data["apply"]))
