"""Source, npm and Portal cache inputs for the local stack only."""
import hashlib
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile

from credentials import read_env


def source_id(root, component):
    # Git selects paths, not revisions. Include staged and untracked worktree files.
    paths = [component + "/"]
    if component in ("chat", "web-frontend"):
        paths.extend(["packages/ui/*.css", "packages/ui/*.ts", "packages/ui/*.svelte",
                      "packages/contracts/chat.ts"])
    elif component == "memory":
        paths.append("packages/ui/colors.css")
    listing = subprocess.check_output(["git", "ls-files", "-z", "--cached", "--others",
                                       "--exclude-standard", "--", *paths], cwd=root)
    digest = hashlib.sha256()
    for name in sorted(set(listing.split(b"\0")) - {b""}):
        path = root / os.fsdecode(name)
        try:
            mode = path.lstat().st_mode
        except FileNotFoundError:  # Tracked, but deleted from the worktree.
            continue
        if stat.S_ISLNK(mode):
            kind, data = b"l", os.fsencode(os.readlink(path))
        elif stat.S_ISREG(mode):
            kind = b"x" if mode & stat.S_IXUSR else b"f"
            data = path.read_bytes()
        else:
            raise ValueError(f"Unsupported build input: {path}")
        digest.update(name + b"\0" + kind + hashlib.sha256(data).digest())
    return digest.hexdigest()[:24]


def ensure_deps(project, node, built):
    lock = (project / "package-lock.json").read_bytes()
    manifest = (project / "package.json").read_bytes()
    digest = hashlib.sha256(node + b"\0" + lock + b"\0" + manifest)
    for directory in json.loads(manifest).get("workspaces", []):
        digest.update(b"\0" + (project / directory / "package.json").read_bytes())
    expected = digest.hexdigest()
    modules = project / "node_modules"
    stamp = modules / ".fairy-deps"
    if modules.is_symlink() or stamp.is_symlink():
        raise ValueError(f"Refusing linked npm cache: {project}")

    def installed():
        # A surviving node_modules directory alone does not prove the tree is intact.
        return all((project / path / "package.json").is_file()
                   for path, package in json.loads(lock)["packages"].items()
                   if not package.get("optional") and not package.get("devOptional"))

    if stamp.is_file() and stamp.read_text() == expected and installed():
        return
    built.unlink(missing_ok=True)
    stamp.unlink(missing_ok=True)
    subprocess.run(["npm", "ci", "--include=dev"], cwd=project, check=True)
    if not installed():
        raise ValueError(f"Incomplete npm installation: {project}")
    stamp.write_text(expected)


def portal_vars(state, target, write=False):
    # Compare secrets in memory. No command-line values or secret-derived cache keys.
    settings = read_env(state / "local.env")
    keys = ("MODEL_ADMIN_TOKEN", "FAIRY_INTEROP_TOKEN")
    if not all(settings.get(key) for key in keys):
        raise ValueError("Missing local Portal credentials")
    expected = "".join(f"{key}={settings[key]}\n" for key in keys).encode()
    if not write:
        return (not target.is_symlink() and target.is_file() and
                stat.S_IMODE(target.stat().st_mode) == 0o600 and target.read_bytes() == expected)
    with tempfile.NamedTemporaryFile(dir=target.parent, prefix=".env.", delete=False) as stream:
        try:
            stream.write(expected)
            stream.flush()
            os.replace(stream.name, target)
        finally:
            Path(stream.name).unlink(missing_ok=True)


def main(action, directory, *args):
    root = Path(directory)
    if action == "source":
        print(source_id(root, args[0]))
    elif action == "deps":
        node = subprocess.check_output(["node", "--version"])
        for project in args:
            ensure_deps(Path(project), node, root / "portal.built")
    elif action == "portal-current":
        print("yes" if portal_vars(root, Path(args[0])) else "no")
    elif action == "portal-write":
        portal_vars(root, Path(args[0]), write=True)
    else:
        raise ValueError("Unknown local build operation")


if __name__ == "__main__":
    try:
        main(*sys.argv[1:])
    except (OSError, ValueError, subprocess.SubprocessError):
        sys.exit(f"Local build operation failed ({sys.argv[1]}). Check inputs and file permissions.")
