import ipaddress
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
from pathlib import Path

from common import atomic, image_id, lock, output, release_name, require_root, run, save_json, verify_manifest


ROOT = Path("/opt/chat-executor")
VAR = Path("/var/lib/chat-executor")
UNITS = Path("/etc/systemd/system")
SOCKET = "unix:///run/chat-executor-engine/docker.sock"
BROKER = "chat-executor.service"
ENGINE = "chat-executor-docker.service"
MOUNTS = "chat-executor-slots.service"
DOCUMENTS = "chat-executor-documents.service"
DOCUMENT_VOLUME = "chat-executor-documents-ipc"
DOCUMENT_OPTIONS = {"type": "tmpfs", "device": "tmpfs", "o": "size=1m,nr_inodes=64,mode=0700,uid=1000,gid=1000,noexec,nosuid,nodev"}
DOCKER_VERSION = "29.2.1"
DOCKER_BIN = ("docker", "dockerd", "containerd", "containerd-shim-runc-v2", "runc", "docker-init", "docker-proxy")
SOURCE = ("broker.mjs", "scheduler.mjs", "storage.mjs", "docker-backend.mjs", "public-network.py", "document-relay.mjs")
TLS = ("ca.pem", "server.pem", "server.key")
GIB = 1024 ** 3
POOL_DEFAULTS = Path(__file__).with_name("vmm-pool.defaults.json")


def private_ip(value):
    addr = ipaddress.IPv4Address(value)
    if not any(addr in ipaddress.IPv4Network(net) for net in (
        "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10",
    )):
        raise ValueError("Expected a private IPv4 address.")
    return str(addr)


def integer(data, name, default, minimum, maximum):
    value = data.get(name, default)
    if type(value) is not int or not minimum <= value <= maximum:
        raise ValueError(f"Invalid {name}.")
    return value


def read_release(bundle):
    data = json.loads((bundle / "release.json").read_text())
    allowed = {"release", "nodeVersion", "imageId", "listenHost", "chatPeerIp", "clientFingerprint256",
               "port", "slotCount", "cpuSet", "workBytes", "totalInputBytes", "maxConcurrent",
               "memoryBytes", "minFreeInputBytes", "publicNetwork", "documentsImageId", "idleMs", "poolMember"}
    if not isinstance(data, dict) or set(data) - allowed:
        raise ValueError("Unexpected guest release field.")
    data["release"] = release_name(data["release"])
    image_id(data["imageId"])
    if "documentsImageId" in data:
        image_id(data["documentsImageId"])
    if not re.fullmatch(r"v24\.\d+\.\d+", data["nodeVersion"]):
        raise ValueError("A pinned Node v24 release is required.")
    pin = data["clientFingerprint256"].replace(":", "").lower()
    if not re.fullmatch(r"[0-9a-f]{64}", pin):
        raise ValueError("Invalid Chat client certificate fingerprint.")
    data["clientFingerprint256"] = pin
    for name in ("listenHost", "chatPeerIp"):
        data[name] = private_ip(data[name])
    if "publicNetwork" in data:
        # Also validate at firewall setup before interpolating any rule.
        network = data["publicNetwork"]
        if (not isinstance(network, dict) or set(network) != {"uplink", "blockedPublicIpv4"}
                or not isinstance(network["uplink"], str)
                or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,14}", network["uplink"])
                or not isinstance(network["blockedPublicIpv4"], list)
                or len(network["blockedPublicIpv4"]) > 64):
            raise ValueError("Invalid publicNetwork configuration.")
        for value in network["blockedPublicIpv4"]:
            if not isinstance(value, str):
                raise ValueError("Invalid protected public IPv4 prefix.")
            ipaddress.IPv4Network(value)
    data["cpuSet"] = data.get("cpuSet", "0")
    if not isinstance(data["cpuSet"], str) or not re.fullmatch(r"[0-9,-]{1,64}", data["cpuSet"]):
        raise ValueError("Invalid CPU set.")
    data["port"] = integer(data, "port", 8443, 1024, 65535)
    data["slotCount"] = integer(data, "slotCount", 1, 1, 8)
    data["maxConcurrent"] = integer(data, "maxConcurrent", 1, 1, data["slotCount"])
    if "poolMember" in data and (data["poolMember"] is not True or data["slotCount"] != 1
                                 or data["maxConcurrent"] != 1 or "documentsImageId" in data):
        raise ValueError("A pool member must have one execution slot and no document service.")
    data["idleMs"] = integer(data, "idleMs", json.loads(POOL_DEFAULTS.read_text())["workspaceIdleMs"],
                            1, 2 ** 53 - 1)
    data["workBytes"] = integer(data, "workBytes", 4 * GIB, 16 * 1024 ** 2, 64 * GIB)
    if data["workBytes"] % 4096:
        raise ValueError("workBytes must be a multiple of 4096.")
    data["totalInputBytes"] = integer(data, "totalInputBytes", 15 * GIB, 10 * GIB, 1024 * GIB)
    data["memoryBytes"] = integer(data, "memoryBytes", GIB, 128 * 1024 ** 2, 32 * GIB)
    data["minFreeInputBytes"] = integer(data, "minFreeInputBytes", GIB, 512 * 1024 ** 2, 64 * GIB)
    return data


def extract_executables(archive, expected, dest):
    dest.mkdir(mode=0o755, exist_ok=True)
    with tarfile.open(archive) as source:
        for member, name in expected.items():
            info = source.getmember(member)
            if not info.isfile() or info.size == 0:
                raise ValueError("Invalid runtime archive.")
            with source.extractfile(info) as reader, open(dest / name, "wb") as writer:
                shutil.copyfileobj(reader, writer)
            (dest / name).chmod(0o755)


def runtime(bundle, data, manifest):
    target = ROOT / "runtime"
    spec = {"nodeVersion": data["nodeVersion"], "node": manifest["node.tar.xz"], "docker": manifest["docker.tgz"]}
    if target.exists():
        if json.loads((target / "versions.json").read_text()) != spec:
            raise ValueError("Runtime is already pinned. A runtime upgrade requires its own maintenance window.")
    else:
        with tempfile.TemporaryDirectory(prefix=".runtime-", dir=ROOT) as temp:
            staging = Path(temp) / "runtime"
            staging.mkdir()
            extract_executables(bundle / "node.tar.xz",
                                {f'node-{data["nodeVersion"]}-linux-x64/bin/node': "node"}, staging)
            extract_executables(bundle / "docker.tgz", {f"docker/{name}": name for name in DOCKER_BIN},
                                staging / "docker")
            save_json(staging / "versions.json", spec)
            os.rename(staging, target)
    if output(target / "node", "-v") != data["nodeVersion"] or not re.match(
        rf"^Docker version {re.escape(DOCKER_VERSION)}(?:,| )", output(target / "docker/dockerd", "--version")
    ):
        raise ValueError("Runtime binary versions differ from the deployment pin.")


def provision(data):
    layout = {"slotCount": data["slotCount"], "workBytes": data["workBytes"]}
    manifest = VAR / "workspace-layout.json"
    for directory in ("state", "input", "disks", "slots", "docker"):
        (VAR / directory).mkdir(mode=0o700, exist_ok=True, parents=True)
    if manifest.exists():
        if json.loads(manifest.read_text()) != layout:
            raise ValueError("Existing workspace disk geometry differs. Migrate it separately.")
    else:
        available = shutil.disk_usage(VAR).free
        needed = data["slotCount"] * data["workBytes"] + data["totalInputBytes"] + data["minFreeInputBytes"]
        if available < needed:
            raise ValueError(f"The executor volume needs at least {needed} available bytes on initial setup.")
        save_json(manifest, layout)
    for index in range(data["slotCount"]):
        name = f"slot-{index}"
        disk = VAR / "disks" / (name + ".ext4")
        (VAR / "slots" / name).mkdir(mode=0o700, exist_ok=True)
        if not disk.exists():
            fd, interim = tempfile.mkstemp(prefix=".format-", dir=disk.parent)
            os.close(fd)
            try:
                run("fallocate", "-l", data["workBytes"], interim)
                run("mkfs.ext4", "-q", "-F", "-m", "0", interim)
                run("sync", "-f", interim)
                os.replace(interim, disk)
            finally:
                if os.path.exists(interim):
                    os.unlink(interim)
        if disk.is_symlink() or disk.stat().st_uid != 0 or disk.stat().st_size != data["workBytes"]:
            raise ValueError("Existing slot backing file fails geometry validation.")


def mounted_path(name, disk):
    mountpoint = VAR / "slots" / name
    mount = subprocess.run(["findmnt", "--raw", "--noheadings", "--mountpoint", str(mountpoint),
                            "--output", "SOURCE,FSTYPE,OPTIONS"], text=True, stdout=subprocess.PIPE)
    if mount.returncode == 1:
        return False
    mount.check_returncode()
    source, fs, options = mount.stdout.strip().split()
    if not re.fullmatch(r"/dev/loop\d+", source) or fs != "ext4" or not {"nodev", "nosuid", "rw"} <= set(options.split(",")):
        raise ValueError(f"Unexpected workspace mount at {mountpoint}.")
    if output("losetup", "--list", "--noheadings", "--raw", "--output", "BACK-FILE", source) != str(disk):
        raise ValueError(f"Workspace loop image differs at {mountpoint}.")
    return True


def manage_mounts():
    layout = json.loads((VAR / "workspace-layout.json").read_text())
    for index in range(layout["slotCount"]):
        name = f"slot-{index}"
        disk = VAR / "disks" / (name + ".ext4")
        mountpoint = VAR / "slots" / name
        if disk.is_symlink() or disk.stat().st_uid != 0 or disk.stat().st_size != layout["workBytes"]:
            raise ValueError("Workspace loop image changed.")
        if not mounted_path(name, disk):
            if any(mountpoint.iterdir()):
                raise ValueError(f"Refusing to hide files under {mountpoint}.")
            run("mount", "-t", "ext4", "-o", "loop,nodev,nosuid", disk, mountpoint)
            if not mounted_path(name, disk):
                raise ValueError(f"Workspace mount failed at {mountpoint}.")


def install_units():
    atomic(ROOT / "mount-workspaces.py", Path(__file__).read_bytes(), 0o644)
    atomic(ROOT / "common.py", Path(__file__).with_name("common.py").read_bytes(), 0o644)
    for name in (BROKER, ENGINE, MOUNTS, DOCUMENTS):
        atomic(UNITS / name, Path(__file__).with_name(name).read_bytes(), 0o644)
    run("systemctl", "daemon-reload")
    run("systemctl", "enable", MOUNTS, ENGINE, BROKER)


def docker(*args, **kwargs):
    return output(ROOT / "runtime/docker/docker", "--host", SOCKET, *args, **kwargs)


def current_release():
    path = ROOT / "current"
    if not path.is_symlink():
        if path.exists():
            raise ValueError("Expected an installer-managed current symlink.")
        return None
    return release_name(path.readlink().name)


def select(release):
    if release is None:
        (ROOT / "current").unlink(missing_ok=True)
        return
    with tempfile.TemporaryDirectory(prefix=".link-", dir=ROOT) as temp:
        link = Path(temp) / "current"
        link.symlink_to(ROOT / "releases" / release)
        os.replace(link, ROOT / "current")


def prepare_documents(image):
    if docker("image", "inspect", "--format", "{{.Id}}", image) != image:
        raise ValueError("The requested document parser image is unavailable.")
    if not any(item.startswith("name=seccomp") for item in json.loads(
            docker("info", "--format", "{{json .SecurityOptions}}"))):
        raise ValueError("The document parser requires guest Docker seccomp.")
    opts = [value for key, setting in DOCUMENT_OPTIONS.items() for value in ("--opt", f"{key}={setting}")]
    docker("volume", "create", "--driver", "local", *opts, DOCUMENT_VOLUME)
    volume = json.loads(docker("volume", "inspect", "--format", "{{json .}}", DOCUMENT_VOLUME))
    expected = VAR / "docker/volumes" / DOCUMENT_VOLUME / "_data"
    if (volume.get("Driver") != "local" or volume.get("Mountpoint") != str(expected)
            or volume.get("Options") != DOCUMENT_OPTIONS):
        raise ValueError("Unexpected document IPC volume configuration.")


def documents_ready():
    # Use the broker's pinned-inode probe. The parser controls its socket entry.
    return subprocess.run([ROOT / "runtime/node", "--input-type=module", "-e",
        "const {documentSocket,documentReady}=await import(process.argv[1]);process.exit(await documentReady(documentSocket)?0:1)",
        (ROOT / "current/executor/document-relay.mjs").as_uri()], timeout=5).returncode == 0


def activate(release):
    previous = current_release()
    prospective = ROOT / "releases" / release
    data = json.loads((prospective / "release.json").read_text())
    config = json.loads((prospective / "broker.json").read_text())
    if docker("image", "inspect", "--format", "{{.Id}}", config["docker"]["imageId"]) != config["docker"]["imageId"]:
        raise ValueError("The requested task image is unavailable.")
    if "documentsImageId" in data:
        prepare_documents(data["documentsImageId"])
    # The public task policy lives on the dedicated guest. Ingress to the
    # broker remains limited to the NAS address and authenticated with mTLS.
    dropin = UNITS / (BROKER + ".d")
    dropin.mkdir(mode=0o755, exist_ok=True)
    dropfile = dropin / "10-peer.conf"
    prior = dropfile.read_bytes() if dropfile.exists() else None
    dropin_text = f'[Service]\nIPAddressAllow=\nIPAddressAllow={data["chatPeerIp"]}/32\n'
    if "publicNetwork" in config:
        dropin_text += ("ExecStartPre=/usr/bin/python3 -I -B "
                        f"{prospective}/executor/public-network.py setup {prospective}/broker.json\n")
    if "documentsImageId" in data:
        dropin_text += f"[Unit]\nWants={DOCUMENTS}\nAfter={DOCUMENTS}\n"
    atomic(dropfile, dropin_text.encode(), 0o644)
    select(release)
    try:
        run("systemctl", "daemon-reload")
        run("systemctl", "restart" if "documentsImageId" in data else "stop", DOCUMENTS)
        run("systemctl", "restart", BROKER)
        wanted = f'{data["listenHost"]}:{data["port"]}'
        for _ in range(90):
            sockets = output("ss", "-H", "-ltn").splitlines()
            if any(len(line.split()) >= 4 and line.split()[3] == wanted for line in sockets):
                if "documentsImageId" in data and not documents_ready():
                    time.sleep(1)
                    continue
                run("systemctl", "is-active", "--quiet", BROKER)
                if previous and previous != release:
                    atomic(ROOT / "previous", (previous + "\n").encode())
                print(f"Guest release {release} is listening. Authenticate readiness from the NAS.")
                return
            time.sleep(1)
        raise ValueError("The candidate broker did not start listening.")
    except Exception:
        select(previous)
        if prior is None:
            dropfile.unlink(missing_ok=True)
        else:
            atomic(dropfile, prior, 0o644)
        run("systemctl", "daemon-reload")
        run("systemctl", "restart" if previous and (ROOT / "current/documents.env").exists() else "stop", DOCUMENTS)
        run("systemctl", "restart" if previous else "stop", BROKER)
        raise


def apply(bundle, bootstrap):
    if platform.machine() != "x86_64" or not Path("/run/systemd/system").exists():
        raise ValueError("This production guest installer requires Linux amd64 and systemd.")
    files = ("release.json", "node.tar.xz", "docker.tgz", "task.tar.gz",
             *(f"executor/{name}" for name in SOURCE), *(f"tls/{name}" for name in TLS))
    data = read_release(bundle)
    if "documentsImageId" in data:
        files += ("documents.tar.gz",)
    manifest = verify_manifest(bundle, files)
    required = ("mount", "losetup", "findmnt", "fallocate", "mkfs.ext4", "openssl", "ss", "sync")
    packages = ["util-linux", "e2fsprogs", "iproute2", "openssl", "ca-certificates", "xz-utils"]
    if "publicNetwork" in data:
        required += ("nft", "sysctl")
        packages += ["nftables", "procps"]
    if any(shutil.which(command) is None for command in required):
        if not bootstrap or not shutil.which("apt-get"):
            raise ValueError("Use guest-bootstrap to install the required Debian guest utilities.")
        run("apt-get", "update")
        run("apt-get", "install", "-y", "--no-install-recommends", *packages)
    with lock(ROOT):
        runtime(bundle, data, manifest)
        provision(data)
        install_units()
        run("systemctl", "start", MOUNTS, ENGINE)
        candidate = ROOT / "releases" / data["release"]
        candidate.parent.mkdir(exist_ok=True)
        if not candidate.exists():
            with tempfile.TemporaryDirectory(prefix=".stage-", dir=candidate.parent) as temp:
                release = Path(temp) / "release"
                for directory in ("executor", "tls"):
                    (release / directory).mkdir(parents=True, exist_ok=True)
                for name in (*SOURCE, *TLS):
                    directory = "executor" if name in SOURCE else "tls"
                    shutil.copyfile(bundle / directory / name, release / directory / name)
                ca, cert, key = (release / "tls" / name for name in TLS)
                run("openssl", "verify", "-purpose", "sslserver", "-CAfile", ca, cert)
                if output("openssl", "x509", "-in", cert, "-pubkey", "-noout") != output(
                        "openssl", "pkey", "-in", key, "-pubout"):
                    raise ValueError("The VMM TLS key does not match its certificate.")
                save_json(release / "release.json", data)
                save_json(release / "manifest.json", manifest)
                config = {
                    "backend": "vmm",
                    "listen": {"host": data["listenHost"], "port": data["port"],
                               "clientFingerprint256": data["clientFingerprint256"],
                               **{setting: str(candidate / "tls" / name) for setting, name in zip(
                                   ("caFile", "certFile", "keyFile"), TLS)}},
                    "dbPath": str(VAR / "state/ledger.sqlite"),
                    "docker": {"dockerPath": str(ROOT / "runtime/docker/docker"),
                               "socketPath": SOCKET.removeprefix("unix://"),
                               "imageId": data["imageId"], "instanceId": "chat-executor",
                               "inputRoot": str(VAR / "input"), "cpuSet": data["cpuSet"],
                               "memoryBytes": data["memoryBytes"],
                               "slots": [{"id": f"slot-{i}", "uid": 61100 + i, "root": str(VAR / "slots" / f"slot-{i}")}
                                         for i in range(data["slotCount"])]},
                    "limits": {"maxEnvironments": data["slotCount"], **{name: data[name] for name in (
                        "workBytes", "totalInputBytes", "minFreeInputBytes", "maxConcurrent", "idleMs")}},
                }
                if "publicNetwork" in data:
                    config["publicNetwork"] = data["publicNetwork"]
                if data.get("poolMember"):
                    config["poolMember"] = True
                if "documentsImageId" in data:
                    config["documents"] = True
                    atomic(release / "documents.env", f'DOCUMENTS_IMAGE={data["documentsImageId"]}\n'.encode())
                save_json(release / "broker.json", config)
                os.rename(release, candidate)
        elif json.loads((candidate / "manifest.json").read_text()) != manifest:
            raise ValueError("The same immutable release name already has different bytes.")
        images = [(data["imageId"], "task.tar.gz")]
        if "documentsImageId" in data:
            images.append((data["documentsImageId"], "documents.tar.gz"))
        for image, archive in images:
            if subprocess.run([ROOT / "runtime/docker/docker", "--host", SOCKET, "image", "inspect", image],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode:
                print(docker("image", "load", "-i", bundle / archive))
        activate(data["release"])


def main():
    require_root()
    if sys.argv[1:] == ["mount-workspaces"]:
        manage_mounts()
    elif sys.argv[1:] == ["rollback"]:
        with lock(ROOT):
            activate(release_name((ROOT / "previous").read_text().strip()))
    elif len(sys.argv) == 3 and sys.argv[1] in ("bootstrap", "apply"):
        apply(Path(sys.argv[2]).resolve(strict=True), sys.argv[1] == "bootstrap")
    else:
        raise ValueError("Usage: guest.sh bootstrap|apply BUNDLE, or guest.sh rollback")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, KeyError, subprocess.CalledProcessError) as error:
        sys.exit(f"Guest deployment failed: {error}")
