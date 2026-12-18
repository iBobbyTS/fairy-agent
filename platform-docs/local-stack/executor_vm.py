"""Runs only inside colima-fairy, streamed by executor.sh. No persistent units or firewall changes."""

import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import socket
import stat
import subprocess
import tempfile
import time


DISK = Path("/mnt/lima-colima-fairy")
ROOT = DISK / "fairy-executor"
RUNTIME = Path("/run/fairy-executor")
UIDS = {"chat": 61831, "ambient": 61832}
GIB = 1024**3
LABEL = "Fairy local offline executor "
ENV = {"HOME": "/nonexistent", "DOCKER_CONFIG": "/nonexistent", "PATH": "/usr/sbin:/usr/bin:/sbin:/bin"}


def run(*args, **kwargs):
    return subprocess.check_output(args, text=True, env=ENV, **kwargs).strip()


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


def check_vm():
    require(os.geteuid() == 0 and socket.gethostname() == "colima-fairy", "Expected the fairy VM")
    require(run("docker", "info", "--format", "{{.Name}}") == "colima-fairy", "Unexpected Docker daemon")
    # Reject shared Mac filesystems and bind mounts. Never fall back to the VM root disk.
    source, fs, root = run("findmnt", "-rnM", DISK, "-o", "SOURCE,FSTYPE,FSROOT").split()
    require(re.fullmatch(r"/dev/vd[a-z][0-9]+", source) and fs == "ext4" and root == "/"
            and DISK.stat().st_dev == Path("/var/lib/docker").stat().st_dev, "Expected the fairy ext4 data disk")


def directory(path, mode=0o700):
    path.mkdir(mode=mode, exist_ok=True)
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and stat.S_IMODE(info.st_mode) == mode
            and info.st_dev == path.parent.stat().st_dev, f"Unexpected executor directory: {path}")


def private_root(path):
    marker = path / ".fairy-offline-executor"
    existing = path.exists()
    directory(path)
    require(not existing or marker.exists(), f"Refusing to adopt existing directory: {path}")
    immutable(marker, "v1\n")


def immutable(path, text):
    try:
        with path.open("x") as output:
            output.write(text)
    except FileExistsError:
        info = path.lstat()
        require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022
                and info.st_nlink == 1 and path.read_text() == text, f"Refusing changed file: {path}")


def configuration(name, task):
    home = ROOT / name
    return {
        "backend": "container",
        "listen": {"socketPath": str(RUNTIME / name / "executor.sock"), "gid": 1000},
        "dbPath": str(home / "ledger.sqlite"),
        "docker": {
            "dockerPath": "/usr/bin/docker", "instanceId": f"fairy-{name}", "imageId": task,
            "inputRoot": str(home / "input"), "cpuSet": "0",
            "slots": [{"id": "slot", "uid": UIDS[name], "root": str(home / "slot")}],
        },
        "limits": {"maxConcurrent": 1, "maxEnvironments": 1, "workBytes": GIB,
                   "totalInputBytes": GIB, "minFreeInputBytes": 2 * GIB},
    }


def verify_mount(home):
    device, fs, root, flags = run("findmnt", "-rnM", home / "slot", "-o", "MAJ:MIN,FSTYPE,FSROOT,OPTIONS").split()
    backing = Path("/sys/dev/block") / device / "loop/backing_file"
    require(fs == "ext4" and root == "/" and {"rw", "nodev", "nosuid"} <= set(flags.split(","))
            and backing.read_text().strip() == str(home / "slot.img"), f"Unexpected work disk: {home}")


def prepare_slot(home):
    image, slot = home / "slot.img", home / "slot"
    if not image.exists():
        require(not slot.is_mount() and not (home / "ledger.sqlite").exists(), "Missing existing work disk")
        with image.open("xb") as output:
            output.truncate(GIB)  # sparse; do not reserve a GiB of physical storage
        run("mkfs.ext4", "-q", "-F", "-m", "0", image)
    info = image.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_nlink == 1
            and not info.st_mode & 0o022 and info.st_size == GIB, f"Unexpected work image: {image}")
    if not slot.is_mount():
        directory(slot)
        require(not any(slot.iterdir()), "Refusing to hide existing files under a work disk")
        run("mount", "-t", "ext4", "-o", "loop,nodev,nosuid", image, slot)
    verify_mount(home)


def prepare_node(image):
    # No package installation or PATH lookup for Node. Use the exact Node 24 from this local build.
    node = ROOT / ("node-" + image.removeprefix("sha256:"))
    if not node.exists():
        with tempfile.NamedTemporaryFile(dir=ROOT) as temp:
            subprocess.run(["docker", "run", "--rm", "--pull=never", "--network=none", "--read-only",
                            "--cap-drop=ALL", "--security-opt=no-new-privileges", "--user=1000:1000",
                            "--entrypoint=/bin/cat", image, "/usr/local/bin/node"],
                           env=ENV, stdout=temp, check=True)
            os.fchmod(temp.fileno(), 0o500)
            os.link(temp.name, node)
    info = node.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_nlink == 1
            and stat.S_IMODE(info.st_mode) == 0o500 and run(node, "--version").startswith("v24."),
            "Expected the private Node 24 runtime")
    return node


def unit(name):
    return f"fairy-executor-{name}.service"


def running(name):
    fields = run("systemctl", "show", unit(name), "-p", "LoadState,Transient,Description,ActiveState")
    state = dict(line.split("=", 1) for line in fields.splitlines())
    if state["LoadState"] == "not-found":
        return None
    require(state["Transient"] == "yes" and state["Description"].startswith(LABEL),
            f"Refusing unrelated unit {unit(name)}")
    return state["Description"] if state["ActiveState"] == "active" else ""


def ready(name):
    path = RUNTIME / name / "executor.sock"
    try:
        info = path.lstat()
        if not (stat.S_ISSOCK(info.st_mode) and info.st_uid == 0 and info.st_gid == 1000
                and stat.S_IMODE(info.st_mode) == 0o660):
            return False
        data = json.loads(run("curl", "-qfs", "--max-time", "4", "--unix-socket", path, "http://localhost/readyz"))
        return (isinstance(data, dict) and data.get("ready") is True and type(data.get("protocol")) is int
                and data == {"backend": "container", "protocol": 1, "ready": True})
    except (OSError, ValueError, subprocess.CalledProcessError):
        return False


def stop(name, *, restart=False):
    if running(name) is not None:
        run("systemctl", "stop", unit(name))
    if restart:
        # A new broker reconciles any interrupted operations against its private ledger.
        return
    # Never remove arbitrary containers or detach a busy filesystem. The broker owns recovery.
    require(not run("docker", "ps", "-aq", "--filter", f"label=app.chat.executor.instance=fairy-{name}"),
            f"Unreconciled tasks remain for {name}; keeping its work disk mounted")
    home = ROOT / name
    if (home / "slot").is_mount():
        verify_mount(home)
        run("umount", home / "slot")


def start(name, node, task, sources):
    config = json.dumps(configuration(name, task), sort_keys=True)
    digest = hashlib.sha256(json.dumps([str(node), config, sources], sort_keys=True).encode()).hexdigest()
    description = LABEL + digest
    if running(name) == description and ready(name):
        return
    stop(name, restart=True)
    home = ROOT / name
    directory(home)
    directory(home / "input")
    directory(RUNTIME / name, 0o755)  # only this leaf is mounted read-only by its consumer
    release = home / digest
    directory(release)
    for file, text in sources.items():
        immutable(release / file, text)
    immutable(release / "broker.json", config)
    prepare_slot(home)
    run("systemd-run", "--collect", "--service-type=exec", "--unit", unit(name), "--description", description,
        "-p", "NoNewPrivileges=yes", "-p", "RestrictAddressFamilies=AF_UNIX",
        "-p", "CapabilityBoundingSet=CAP_CHOWN CAP_FOWNER CAP_DAC_OVERRIDE",
        node, release / "broker.mjs", release / "broker.json")
    for _ in range(40):
        if running(name) != description:
            break
        if ready(name):
            return
        time.sleep(0.25)
    raise RuntimeError(f"Offline broker failed readiness; inspect journalctl -u {unit(name)} inside fairy")


def main(action, target, node, task, sources, probe):
    check_vm()
    os.umask(0o022)
    if action == "status":
        for name in UIDS:
            state = "stopped" if running(name) is None else ("ready (offline)" if ready(name) else "unavailable")
            print(f"{name} executor: {state}")
        return
    if action == "down" and not ROOT.exists() and not RUNTIME.exists():
        return
    private_root(ROOT)
    lock = os.open(ROOT, os.O_DIRECTORY)
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    selected = [name for name in UIDS if action == "up" and target in ("both", name)]
    for name in UIDS:
        if name not in selected:
            stop(name)
    if not selected:
        return
    for image in (node, task):
        require(re.fullmatch(r"sha256:[a-f0-9]{64}", image), "Expected local image IDs")
        identity = run("docker", "image", "inspect", "--format", "{{.Id}} {{.Os}}/{{.Architecture}}", image)
        require(identity == image + " linux/" + run("docker", "version", "--format", "{{.Server.Arch}}"),
                "Wrong image ID or architecture")
    print(run("sh", "-s", "--", node, "61839", "0", input=probe))
    private_root(RUNTIME)
    runtime = prepare_node(node)
    for name in selected:
        try:
            start(name, runtime, task, sources)
        except Exception:
            stop(name)
            raise
        print(f"{name} executor: ready (offline)")
