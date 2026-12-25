import contextlib
import fcntl
import hashlib
import json
import os
import re
import signal
import subprocess
import tempfile
from pathlib import Path


def run(*args, kill_group=False, **kwargs):
    command = [str(arg) for arg in args]
    if not kill_group:
        return subprocess.run(command, check=True, **kwargs)
    # docker compose starts a child plugin. A timed-out CLI alone does not
    # stop that plugin from applying the candidate during rollback.
    timeout = kwargs.pop("timeout")
    with subprocess.Popen(command, start_new_session=True, **kwargs) as process:
        try:
            stdout, stderr = process.communicate(timeout=timeout)
        except BaseException:
            if process.returncode is None:
                with contextlib.suppress(ProcessLookupError):
                    os.killpg(process.pid, signal.SIGKILL)
                process.wait()
            raise
        result = subprocess.CompletedProcess(command, process.returncode, stdout, stderr)
        result.check_returncode()
        return result


def output(*args, **kwargs):
    return run(*args, stdout=subprocess.PIPE, text=True, **kwargs).stdout.strip()


def require_root():
    if os.geteuid() != 0:
        raise ValueError("Run this installer as root.")
    os.umask(0o077)


def release_name(value):
    if not isinstance(value, str) or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}", value):
        raise ValueError("Invalid release name.")
    return value


def image_id(value):
    if not isinstance(value, str) or not re.fullmatch(r"sha256:[a-f0-9]{64}", value):
        raise ValueError("Expected an immutable Docker image ID.")
    return value


def image_identity(inspection):
    [image] = json.loads(inspection)
    annotations = (image.get("Descriptor") or {}).get("annotations") or {}
    # Docker with a containerd store exposes the manifest digest as Id. The
    # classic store uses the image config digest for the same archive.
    config = annotations.get("config.digest", image["Id"])
    return f"{image['Os']}/{image['Architecture']}", image_id(config)


def atomic(path, data, mode=0o600):
    path = Path(path)
    fd, name = tempfile.mkstemp(prefix=".new-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fchmod(handle.fileno(), mode)
            os.fsync(handle.fileno())
        os.replace(name, path)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def fsync_file(path):
    descriptor = os.open(path, os.O_RDONLY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def fsync_directory(directory):
    # Make a rename or unlink in this directory durable across a crash.
    descriptor = os.open(directory, os.O_RDONLY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def sync_tree(directory):
    """Flush a flat saved-release directory to stable storage."""
    root = Path(directory)
    for path in root.rglob("*"):
        if path.is_symlink() or not path.is_file():
            raise ValueError("The saved NAS Chat release has an unexpected entry.")
        fsync_file(path)
    fsync_directory(root)


def save_json(path, value):
    atomic(path, (json.dumps(value, indent=2) + "\n").encode())


@contextlib.contextmanager
def lock(directory):
    directory.mkdir(mode=0o700, exist_ok=True, parents=True)
    with open(directory / "install.lock", "a+b") as handle:
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


def hash_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def verify_manifest(bundle, paths, *, omit_files=()):
    checksum = bundle / "SHA256SUMS"
    if not checksum.is_file() or checksum.is_symlink():
        raise ValueError("Missing regular SHA256SUMS file.")
    manifest = {}
    for line in checksum.read_text().splitlines():
        digest, name = line.split("  ", 1)
        if not re.fullmatch(r"[a-f0-9]{64}", digest) or name in manifest:
            raise ValueError("Invalid SHA256SUMS.")
        manifest[name] = digest
    if set(manifest) != set(paths):
        raise ValueError("SHA256SUMS must cover exactly the required bundle files.")
    for name, digest in manifest.items():
        if name in omit_files:
            continue
        path = bundle / name
        if not path.is_file() or path.is_symlink() or hash_file(path) != digest:
            raise ValueError(f"Bundle integrity check failed for {name}.")
    return manifest
