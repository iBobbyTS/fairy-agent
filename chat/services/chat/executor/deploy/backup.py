import json
import re
import secrets
import subprocess
import sys
import time
from pathlib import Path

from common import image_id, output, release_name, run


SOURCE_VOLUME = "agent-chat_data"
BACKUP_PREFIX = "agent-chat-backup-"
LABEL = "org.ibobby.agent.chat.backup"
REFLINK_TIMEOUT = 20
THAW_WATCHDOG = 45
HELPER_START_TIMEOUT = 120
OFFLINE_TRANSITION_TIMEOUT = 120
VOLUME_USER_SETTLE_TIMEOUT = 15
VOLUME_USER_SETTLE_POLL = 0.25

PREPARE = """
test -z "$(ls -A /backup)"
test -d /source
command -v tar >/dev/null
command -v gzip >/dev/null
command -v timeout >/dev/null
chmod 700 /backup
test "$(stat -c '%u:%a' /backup)" = '0:700'
"""

CAPTURE = """
mkdir /backup/snapshot
# A timed-out Docker client cannot stop an exec process. Bound the copy in
# the helper, so a rejected or partial reflink does not overlap the fallback.
timeout --kill-after=2 "$1" cp --archive --one-file-system --reflink=always -- /source/. /backup/snapshot/ || exit 75
"""

COMPRESS = """
umask 077
tar --one-file-system --numeric-owner --acls --xattrs --sparse -C /backup/snapshot -czf /backup/chat-data.tar.gz .
"""

OFFLINE_ARCHIVE = """
umask 077
tar --one-file-system --numeric-owner --acls --xattrs --sparse -C /source -cf /backup/chat-data.tar .
"""

SEAL = """
umask 077
cd /backup
test -s "$2"
tar -tf "$2" >/dev/null
sha256sum "$2" > SHA256SUMS
sha256sum -c SHA256SUMS >/dev/null
test "$(stat -c '%u:%a' "$2")" = '0:600'
if [ -d snapshot ]; then rm -rf -- snapshot; fi
sync -f /backup
printf 'Complete Chat snapshot for %s\n' "$1" > .complete-pending
mv .complete-pending COMPLETE
sync -f /backup
"""

# This session survives a terminated release process or SSH channel. It can
# thaw only the exact container that the live deployment check has identified.
WATCHDOG = """
import subprocess, sys, time
docker, container, seconds = sys.argv[1:]
time.sleep(int(seconds))
for attempt in range(4):
    try:
        state = subprocess.check_output(
            [docker, "inspect", "--type", "container", "--format", "{{.State.Paused}}", container],
            text=True, timeout=5, stderr=subprocess.DEVNULL).strip()
        if state == "false":
            break
        if state == "true":
            subprocess.run([docker, "unpause", container], check=True, timeout=8,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            break
    except (OSError, subprocess.SubprocessError):
        time.sleep(2)
"""


def verified_volume(docker, name, root, labels):
    [volume] = json.loads(output(docker, "volume", "inspect", name, timeout=10))
    expected = root.resolve() / "volumes" / name / "_data"
    if (volume["Name"] != name or volume["Driver"] != "local" or volume.get("Options")
            or volume.get("Scope") != "local"
            or Path(volume["Mountpoint"]).resolve() != expected.resolve()
            or any((volume.get("Labels") or {}).get(key) != value for key, value in labels.items())):
        raise ValueError(f"Unexpected volume identity for {name}.")
    return volume


def verified_source(docker, container):
    if not re.fullmatch(r"[0-9a-f]{64}", container):
        raise ValueError("Expected the exact running Chat container ID.")
    [info] = json.loads(output(docker, "inspect", "--type", "container", container, timeout=10))
    labels = info["Config"]["Labels"]
    if (info["Id"] != container or not info["State"]["Running"] or info["State"]["Paused"]
            or labels.get("com.docker.compose.project") != "agent-chat"
            or labels.get("com.docker.compose.service") != "chat"):
        raise ValueError("The pre-cutover archive requires an active and unpaused production Chat container.")
    mounts = [mount for mount in info["Mounts"] if mount["Destination"] == "/data"]
    if (len(mounts) != 1 or mounts[0]["Type"] != "volume" or mounts[0]["Name"] != SOURCE_VOLUME
            or not mounts[0]["RW"]):
        raise ValueError("Expected the production named Chat volume at /data.")
    if volume_users(docker) != container:
        raise ValueError("The Chat volume must have exactly one running user for a consistent archive.")
    root = docker_root(docker)
    volume = production_volume(docker, root)
    if Path(mounts[0]["Source"]).resolve() != Path(volume["Mountpoint"]).resolve():
        raise ValueError("The live Chat volume mount differs from the verified volume.")
    return root, image_id(info["Image"])


def docker_root(docker):
    root = Path(output(docker, "info", "--format", "{{.DockerRootDir}}", timeout=10))
    if not root.is_absolute():
        raise ValueError("The Docker data root was not identified.")
    return root


def production_volume(docker, root):
    return verified_volume(docker, SOURCE_VOLUME, root, {
        "com.docker.compose.project": "agent-chat",
        "com.docker.compose.volume": "data",
    })


def volume_users(docker):
    return output(docker, "ps", "-q", "--no-trunc", "--filter", f"volume={SOURCE_VOLUME}", timeout=10)


def wait_volume_users(docker, helper):
    # ``docker stop`` can return just before Docker stops listing the stopped
    # container as a volume user. Wait for the observation the caller needs
    # rather than reading that transient view once.
    deadline = time.monotonic() + VOLUME_USER_SETTLE_TIMEOUT
    while True:
        users = volume_users(docker)
        if users == helper or time.monotonic() >= deadline:
            return users
        time.sleep(VOLUME_USER_SETTLE_POLL)


def freeze_and_archive(docker, container, archive):
    watchdog = subprocess.Popen([sys.executable, "-B", "-c", WATCHDOG, docker, container, str(THAW_WATCHDOG)],
                                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                start_new_session=True)
    paused = False
    thawed = False
    try:
        run(docker, "pause", container, timeout=8, stdout=subprocess.DEVNULL)
        paused = True
        archive()
        if output(docker, "inspect", "--format", "{{.State.Paused}}", container, timeout=4) != "true":
            raise ValueError("Chat resumed before its archive completed.")
    finally:
        try:
            if output(docker, "inspect", "--format", "{{.State.Paused}}", container, timeout=4) == "true":
                run(docker, "unpause", container, timeout=8, stdout=subprocess.DEVNULL)
            thawed = output(docker, "inspect", "--format", "{{.State.Paused}}", container, timeout=4) == "false"
            if not thawed:
                raise ValueError("Could not verify that production Chat resumed.")
        finally:
            # A failed client response can precede a delayed daemon pause.
            # Leave the independent watchdog armed when the result is uncertain.
            if paused and thawed:
                watchdog.terminate()
                watchdog.wait(timeout=5)


class ReflinkUnavailable(Exception):
    pass


def archive_offline(docker, container, helper, archive):
    try:
        if container:
            run(docker, "stop", "--time", "30", container, timeout=OFFLINE_TRANSITION_TIMEOUT,
                stdout=subprocess.DEVNULL)
        if wait_volume_users(docker, helper) != helper:
            raise ValueError("The Chat volume must stay offline during copying.")
        archive()
        if volume_users(docker) != helper:
            raise ValueError("Chat was started during the offline copy.")
    finally:
        if container:
            run(docker, "start", container, timeout=OFFLINE_TRANSITION_TIMEOUT, stdout=subprocess.DEVNULL)


def backup_data(docker, container, target_release, offline_image=None):
    release = release_name(target_release)
    if container:
        root, image = verified_source(docker, container)
    else:
        if SOURCE_VOLUME not in output(docker, "volume", "ls", "--format", "{{.Name}}", timeout=10).splitlines():
            return
        if not offline_image or volume_users(docker):
            raise ValueError("Cannot verify that the existing Chat data volume is offline.")
        root, image = docker_root(docker), offline_image
        production_volume(docker, root)
    attempt = secrets.token_hex(6)
    name = f"{BACKUP_PREFIX}{release}-{attempt}"
    helper = f"agent-chat-backup-helper-{attempt}"
    labels = {LABEL: "1", LABEL + ".release": release, LABEL + ".source": SOURCE_VOLUME,
              LABEL + ".attempt": attempt}
    if output(docker, "volume", "ls", "--format", "{{.Name}}", timeout=10).splitlines().count(name):
        raise ValueError(f"Backup volume {name} already exists.")
    label_args = [item for key, value in labels.items() for item in ("--label", f"{key}={value}")]
    if output(docker, "volume", "create", *label_args, name, timeout=20) != name:
        raise ValueError("Could not create the exact intended backup volume.")
    dest = verified_volume(docker, name, root, labels)
    if Path(dest["Mountpoint"]).resolve() == (root / "volumes" / SOURCE_VOLUME / "_data").resolve():
        raise ValueError("The backup destination aliases the live Chat volume.")
    # DSM can take time to mount an image after a release import. This startup
    # budget ends before Chat is paused and does not extend its freeze limit.
    try:
        helper_id = output(
            docker, "run", "--detach", "--rm", "--name", helper, "--pull", "never", "--network", "none",
            "--read-only", "--user", "0:0", "--cap-drop", "ALL", "--cap-add", "DAC_OVERRIDE",
            "--cap-add", "CHOWN", "--cap-add", "FOWNER", "--cap-add", "FSETID",
            "--security-opt", "no-new-privileges=true", "--label", f"{LABEL}.attempt={attempt}",
            "--mount", f"type=volume,source={SOURCE_VOLUME},target=/source,readonly,volume-nocopy",
            "--mount", f"type=volume,source={name},target=/backup,volume-nocopy",
            "--entrypoint", "/bin/sleep", image, "infinity", timeout=HELPER_START_TIMEOUT,
        )
    except subprocess.TimeoutExpired:
        try:
            run(docker, "rm", "-f", helper, timeout=15, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except subprocess.SubprocessError:
            pass
        raise
    if not re.fullmatch(r"[0-9a-f]{64}", helper_id):
        raise ValueError("Could not identify the isolated archive helper.")
    try:
        def execute(script, *args, **options):
            run(docker, "exec", helper_id, "/bin/sh", "-eu", "-c", script, "backup", *args,
                stdout=subprocess.DEVNULL, **options)

        def capture():
            try:
                execute(CAPTURE, REFLINK_TIMEOUT, timeout=30)
            except subprocess.CalledProcessError as error:
                if error.returncode != 75:
                    raise
                raise ReflinkUnavailable from error

        execute(PREPARE, timeout=10)
        reflink = bool(container)
        if reflink:
            try:
                freeze_and_archive(docker, container, capture)
            except ReflinkUnavailable:
                print("Fast reflink unavailable. Stopping Chat for an uncompressed volume copy.", file=sys.stderr)
                reflink = False
        if reflink:
            execute(COMPRESS)
            archive = "chat-data.tar.gz"
        else:
            archive_offline(docker, container, helper_id, lambda: execute(OFFLINE_ARCHIVE))
            archive = "chat-data.tar"
        execute(SEAL, release, archive)
        print(f"Archived the production Chat volume before cutover in private Docker volume {name}.")
        return name
    finally:
        # A partial or completed archive remains in its labeled volume for
        # inspection. Releasing the helper never removes either volume.
        try:
            subprocess.run([docker, "rm", "-f", helper_id], timeout=HELPER_START_TIMEOUT,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except subprocess.TimeoutExpired:
            # A delayed cleanup never invalidates a sealed archive or hides
            # the earlier backup error. The helper mounts production read-only.
            print(f"Timed out removing backup helper {helper_id}.", file=sys.stderr)
