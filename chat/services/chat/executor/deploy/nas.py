import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from urllib.parse import urlsplit

from backup import BACKUP_PREFIX, backup_data

from common import atomic, fsync_directory, hash_file, image_id, image_identity, lock, output, release_name, require_root, run, save_json, sync_tree, verify_manifest


DOCKER = "/usr/local/bin/docker"
PROJECT = "agent-chat"
SERVICES = ("chat", "sandbox", "documents")
INTEROP = "compose.interop.yaml"
COMPOSE = ("compose.yaml", "compose.nas.yaml", "compose.executor-vmm.yaml", INTEROP)
ARCHIVE = "images.tar.gz"
BUILD_FILES = (ARCHIVE, "build.json", "nas.json", *COMPOSE)
TLS_FILES = ("ca.pem", "chat.pem", "chat.key")
CLIENT_ROOT = Path("/etc/chat-executor/client-releases")
EXECUTOR_DEFAULT = "      CHAT_EXEC_ENABLED: ${CHAT_EXEC_ENABLED:-1}\n"


def check_templates(directory):
    # Service networking is only valid in the dedicated overlay.
    for name in COMPOSE[:3]:
        path = directory / name
        if path.is_file() and any("fairy-services" in line.partition("#")[0] for line in path.read_text().splitlines()):
            raise ValueError("Merged Fairy network configuration is not supported; use compose.interop.yaml.")


def interop_env(project):
    private = project / ".env.interop"
    if private.is_symlink() or not private.is_file() or private.stat().st_mode & 0o077:
        raise ValueError("Expected a private regular .env.interop (0600).")
    # A second --env-file must not replace the operator’s Chat switches or Docker settings.
    keys = set()
    for line in private.read_text().splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        key, sep, _ = line.partition("=")
        if not sep or not re.fullmatch(r"FAIRY_[A-Z0-9_]+", key) or key in keys:
            raise ValueError("Use unique FAIRY_* assignments only in .env.interop.")
        keys.add(key)
    if not {"FAIRY_INTEROP_TOKEN", "FAIRY_CHAT_CONNECTOR_TOKEN"}.issubset(keys):
        raise ValueError("Missing service or Chat Connector credential in .env.interop.")
    return private


def prepare_interop(project, bundle, candidate, installed):
    # Only the operator-owned file opts in. Never infer opt-in from shell secrets.
    private = project / ".env.interop"
    if "fairy-services" in (installed or {}).get("networks", {}) and not (project / INTEROP).is_file():
        raise ValueError("Refusing to disconnect Fairy services or upgrade a merged network configuration.")
    if not private.exists() and not private.is_symlink():
        if (project / INTEROP).exists():
            raise ValueError("Refusing to disconnect installed Fairy services: missing .env.interop.")
        return
    interop_env(project)
    template = bundle / INTEROP
    if template.is_symlink() or not template.is_file():
        raise ValueError("Integrated NAS requires a release with compose.interop.yaml.")
    shutil.copyfile(template, candidate / INTEROP)


def check_interop(config):
    service = config["services"]["chat"]
    env = service.get("environment", {})
    network = config.get("networks", {}).get("fairy-services", {})
    aliases = (service.get("networks", {}).get("fairy-services") or {}).get("aliases", [])
    if (not network.get("external") or network.get("name") != "fairy-services" or
            "fairy-chat" not in aliases or env.get("CHAT_BIND") != "0.0.0.0" or service.get("ports")):
        raise ValueError("Invalid private Fairy network, alias, listener or published port.")
    token = env.get("FAIRY_INTEROP_TOKEN") or ""
    peer = env.get("FAIRY_CHAT_CONNECTOR_TOKEN") or ""
    if min(len(token), len(peer)) < 32 or token == peer:
        raise ValueError("Expected distinct service and Chat Connector credentials.")
    if output(DOCKER, "network", "inspect", "fairy-services", "--format", "{{.Driver}}", timeout=10) != "bridge":
        raise ValueError("Expected the existing fairy-services bridge.")


def nas_image_id(reference):
    platform, digest = image_identity(output(DOCKER, "image", "inspect", reference))
    if platform != "linux/amd64":
        raise ValueError(f"Expected a linux/amd64 NAS image for {reference}.")
    return digest


def sync_release_template(template, release):
    # The NAS stack alone records deployed image tags. The operator's .env
    # remains untouched and continues to control feature enablement.
    marker = re.compile(r"\$\{CHAT_RELEASE(?::\?[^}]+)?\}")
    rendered, count = marker.subn(release, template)
    if count != len(SERVICES):
        raise ValueError("Unexpected release image placeholders in NAS Compose template.")
    return rendered


def sync_connector_template(template, url, client, pool=None):
    mount = "${CHAT_EXEC_CLIENT_TLS_DIR:-/etc/chat-executor/client}"
    origin = "${CHAT_EXEC_VMM_URL:-}"
    marker = 'CHAT_EXEC_POOL_URL: ""'
    if template.count(origin) != 1 or template.count(mount) != 1:
        raise ValueError("Unexpected VMM Compose template.")
    if pool:
        if template.count(marker) != 1:
            raise ValueError("Unexpected VMM pool Compose template.")
        template = template.replace(marker, "CHAT_EXEC_POOL_URL: " + json.dumps(pool))
    return template.replace(origin, json.dumps(url)).replace(
        mount, json.dumps(str(client)))


def compose(project, snapshot=None):
    env = {key: value for key, value in os.environ.items() if not key.startswith("FAIRY_")}
    # Use the configuration persisted on the NAS. A CI/shell export must not
    # incidentally toggle the tool, replace rollout settings, or select a daemon.
    for key in ("CHAT_RELEASE", "CHAT_EXEC_VMM_URL", "CHAT_EXEC_CLIENT_TLS_DIR",
                "CHAT_EXEC_ENABLED", "DOCKER_HOST", "DOCKER_CONTEXT",
                "COMPOSE_FILE", "COMPOSE_PROJECT_NAME", "COMPOSE_ENV_FILES"):
        env.pop(key, None)
    files = snapshot or project
    args = [DOCKER, "compose", "-p", PROJECT, "--project-directory", project, "--env-file", project / ".env"]
    if (files / INTEROP).is_file():
        args += ["--env-file", interop_env(project)]
    for file in COMPOSE:
        if (files / file).is_file():
            args += ["-f", files / file]
    return args, env


def check_project_container(project, container):
    query = '{{index .Config.Labels "com.docker.compose.project.working_dir"}}'
    if Path(output(DOCKER, "inspect", "--format", query, container)).resolve() != project:
        raise ValueError("Requested project directory differs from the existing deployment.")


def current_chat(project, required=True):
    container = output(DOCKER, "ps", "-q", "--no-trunc",
                       "--filter", f"label=com.docker.compose.project={PROJECT}",
                       "--filter", "label=com.docker.compose.service=chat")
    if not container and not required:
        return None
    if not re.fullmatch(r"[0-9a-f]{64}", container):
        raise ValueError("Expected exactly one running production Chat container.")
    check_project_container(project, container)
    flags = output(DOCKER, "inspect", "--format",
                   '{{range .Config.Env}}{{if eq (index (split . "=") 0) "CHAT_EXEC_ENABLED"}}{{println .}}{{end}}{{end}}',
                   container)
    flag = flags.split("=", 1)[-1] or "0"
    if flag not in {"0", "1"}:
        raise ValueError("Existing Chat feature switch has an unsupported value.")
    networks = json.loads(output(DOCKER, "inspect", "--format", "{{json .NetworkSettings.Networks}}", container))
    # Use the original Compose network for VMM preflight even when Chat also
    # provides the tunnel namespace with a private settings network.
    default = f"{PROJECT}_default"
    if default in networks:
        return container, flag, default
    if len(networks) == 1:
        return container, flag, next(iter(networks))
    raise ValueError("Could not determine the current Chat deployment network.")


def executor_flag(config):
    flag = config["services"]["chat"].get("environment", {}).get("CHAT_EXEC_ENABLED") or "0"
    if flag not in {"0", "1"}:
        raise ValueError("CHAT_EXEC_ENABLED must be 0 or 1.")
    return flag


def render_config(project, snapshot):
    args, env = compose(project, snapshot)
    return json.loads(output(*args, "config", "--format", "json", env=env))


def vmm_connector(service):
    values = service.get("environment", {})
    tls = [volume for volume in service.get("volumes", []) if volume["target"] == "/run/chat-executor"]
    url = values.get("CHAT_EXEC_VMM_URL")
    if not url or len(tls) != 1 or tls[0]["type"] != "bind" or not tls[0].get("read_only"):
        raise ValueError("Invalid VMM connector mount.")
    return url, tls[0]["source"]


def probe_vmm(service, network, script, *args):
    values = service["environment"]
    _, client = vmm_connector(service)
    cmd = [DOCKER, "run", "--rm", "--pull", "never", "--network", network,
           "--mount", f"type=bind,src={client},dst=/run/chat-executor,readonly"]
    for key in ("CHAT_EXEC_VMM_URL", "CHAT_EXEC_VMM_CA_FILE", "CHAT_EXEC_VMM_CERT_FILE", "CHAT_EXEC_VMM_KEY_FILE",
                "CHAT_EXEC_POOL_URL"):
        if key in values:
            cmd += ["-e", f"{key}={values[key]}"]
    run(*cmd, "--entrypoint", "node", service["image"], script, *args, timeout=90)


RELAY_PATH = "/app/runtime/documents-relay.mjs"


def has_relay(config):
    return config["services"].get("documents", {}).get("command") == ["node", RELAY_PATH]


def preflight(project, snapshot, network):
    config = render_config(project, snapshot)
    if (snapshot / INTEROP).is_file():
        check_interop(config)
    elif "fairy-services" in config["services"]["chat"].get("networks", {}):
        raise ValueError("Fairy network requires a separate compose.interop.yaml.")
    chat = config["services"]["chat"]
    flag = executor_flag(config)
    if (snapshot / COMPOSE[2]).is_file():
        connector = vmm_connector(chat)
        if flag == "1":
            probe_vmm(chat, network, "/app/services/chat/scripts/check-executor.mjs")
        if has_relay(config):
            documents = config["services"]["documents"]
            if vmm_connector(documents) != connector:
                raise ValueError("Chat and documents must use the same verified VMM connector.")
            probe_vmm(documents, documents["network_mode"], RELAY_PATH, "--check")
    elif flag == "1" or has_relay(config):
        raise ValueError("This NAS release requires a VMM connector for the executor or document relay.")
    return config, flag


def client_assets(bundle, release, uid):
    CLIENT_ROOT.mkdir(mode=0o700, exist_ok=True, parents=True)
    client = CLIENT_ROOT / release
    with tempfile.TemporaryDirectory(prefix=".client-", dir=CLIENT_ROOT) as temp:
        staging = Path(temp) / "client"
        staging.mkdir()
        for name in TLS_FILES:
            path = bundle / "tls" / name
            if not path.is_file() or path.is_symlink():
                raise ValueError("The TLS bundle is incomplete.")
            shutil.copyfile(path, staging / name)
        ca, cert, key = (staging / name for name in TLS_FILES)
        run("openssl", "verify", "-purpose", "sslclient", "-CAfile", ca, cert)
        if output("openssl", "x509", "-in", cert, "-pubkey", "-noout") != output("openssl", "pkey", "-in", key, "-pubout"):
            raise ValueError("The Chat client key does not match its certificate.")
        for path in staging.iterdir():
            os.chown(path, uid, 0)
            path.chmod(0o400)
        os.chown(staging, uid, 0)
        staging.chmod(0o500)
        if client.exists():
            if client.is_symlink() or any((client / name).read_bytes() != (staging / name).read_bytes() for name in TLS_FILES):
                raise ValueError("The same release name already has different client TLS material.")
        else:
            os.rename(staging, client)
    return client


def snapshot(project, directory):
    directory.mkdir()
    for name in COMPOSE:
        if (project / name).exists():
            shutil.copyfile(project / name, directory / name)


def install_snapshot(project, directory):
    for name in COMPOSE:
        src = directory / name
        dst = project / name
        if src.exists():
            atomic(dst, src.read_bytes(), 0o644)
        elif dst.exists():
            dst.unlink()


def checked_release(state, previous):
    """Check a saved release directory before it is published or used."""
    if not previous.is_dir() or previous.resolve().parent.parent != state.resolve():
        raise ValueError("Unexpected rollback path.")
    # A release without the base and NAS Compose files would render the live
    # project instead of the saved one.
    for name in COMPOSE:
        path = previous / name
        if path.is_symlink() or ((name in COMPOSE[:2] or path.exists()) and not path.is_file()):
            raise ValueError("The saved NAS Chat release is incomplete.")
    metadata = previous / "images.json"
    verify_manifest(previous, [name for name in COMPOSE if (previous / name).is_file()])
    check_templates(previous)
    if metadata.is_symlink() or not metadata.is_file():
        raise ValueError("Missing or unexpected images.json in the saved NAS Chat release.")
    try:
        images = json.loads(metadata.read_text())
    except ValueError:
        raise ValueError("Invalid rollback image inventory.") from None
    if not isinstance(images, dict) or set(images) != set(SERVICES):
        raise ValueError("Invalid rollback image inventory.")
    for digest in images.values():
        image_id(digest)
    return previous, images


def running_image(container):
    """The image the live Chat container runs, in the identity a rendered Compose tag resolves to."""
    return nas_image_id(output(DOCKER, "inspect", "--format", "{{.Image}}", container))


def running_release(state, running):
    """The saved release that runs, when the Compose files on disk are not the release that is running.

    A switch that was interrupted after it installed its candidate leaves that candidate on disk. The
    candidate was never verified, so it is no rollback target: the saved release whose Chat image is
    the one running is.
    """
    try:
        saved, images = previous_release(state)
    except ValueError:
        return None
    if images["chat"] != running:
        return None
    return saved, images


def chat_ran_before(docker, containers, state):
    """Whether this project has run Chat: a container of it exists, or a saved release, or an archive of its data.

    Only a first install has none of them. Where Chat ran before, a missing data volume is a loss to
    recover from and not an empty system to start.
    """
    if containers.strip() or (state / "previous").exists():
        return True
    names = output(docker, "volume", "ls", "--format", "{{.Name}}", timeout=10).splitlines()
    return any(name.startswith(BACKUP_PREFIX) for name in names)


def previous_release(state):
    """Read the saved rollback target and check it is complete and usable."""
    pointer = state / "previous"
    if pointer.is_symlink() or (pointer.exists() and not pointer.is_file()):
        raise ValueError("The saved NAS Chat release pointer is not a regular file.")
    try:
        value = pointer.read_text().strip()
    except FileNotFoundError:
        raise ValueError("No saved NAS Chat release is available to roll back to.") from None
    if not value:
        raise ValueError("The saved NAS Chat release pointer is empty.")
    declared = Path(value)
    # Check the link itself: resolving first would hide a replaced release.
    if not declared.is_absolute() or declared.is_symlink() or declared.parent.is_symlink():
        raise ValueError("Unexpected rollback path.")
    try:
        previous = declared.resolve(strict=True)
    except FileNotFoundError:
        raise ValueError("The saved NAS Chat release is missing from the NAS project.") from None
    return checked_release(state, previous)


def publish_previous(state, source, images):
    """Persist the pre-cutover release and point the rollback target at it.

    The snapshot and its image inventory are checked and flushed to disk before
    the pointer names them, so an unusable target is never published, and a
    failure or interruption keeps the running release instead of leaving a new
    one whose previous target was never stored.
    """
    release = Path(tempfile.mkdtemp(prefix="release-", dir=state))
    target = release / "snapshot"
    # Keep links as links so the checks below reject them instead of silently
    # publishing whatever they point at.
    shutil.copytree(source, target, symlinks=True)
    save_json(target / "images.json", images)
    paths = [target / name for name in COMPOSE if (target / name).is_file()]
    if any(path.is_symlink() for path in paths):
        raise ValueError("Unexpected link in saved Compose files.")
    atomic(target / "SHA256SUMS", "".join(f"{hash_file(p)}  {p.name}\n" for p in paths).encode())
    # Check the target before it can be named, then put its files, its own
    # directory and its parent on disk so a crash right after the cutover still
    # finds a complete release.
    checked_release(state, target)
    sync_tree(target)
    fsync_directory(release)
    atomic(state / "previous", (str(target.resolve()) + "\n").encode())
    # The pointer rename itself has to survive that crash as well.
    fsync_directory(state)
    saved, _ = previous_release(state)
    if saved != target.resolve():
        raise ValueError("The saved NAS Chat release does not match the rollback pointer.")
    return target


def apply_files(project, flag):
    args, env = compose(project)
    # Pin the preflight value on cutover and the previous running value on rollback.
    env["CHAT_EXEC_ENABLED"] = flag
    # DSM image mounts and container recreation precede Compose health waiting.
    run(*args, "up", "-d", "--no-build", "--wait", "--wait-timeout", "180",
        env=env, timeout=900, kill_group=True)


def verify_service(project, service, *probe):
    args, env = compose(project)
    start = time.monotonic()
    print(f"Starting {service} post-cutover probe.")
    try:
        run(*args, "exec", "-T", service, *probe, env=env, timeout=120, kill_group=True)
    finally:
        print(f"{service} compose exec elapsed: {time.monotonic() - start:.3f}s")


def rollout(project, state, candidate, expected_images=None, *, restoring=False):
    live = current_chat(project, required=False)
    if not live:
        containers = output(DOCKER, "ps", "-aq", "--no-trunc", "--filter", f"label=com.docker.compose.project={PROJECT}")
        for container in containers.splitlines():
            if not re.fullmatch(r"[0-9a-f]{64}", container):
                raise ValueError("Could not verify the stopped Compose project.")
            check_project_container(project, container)
    container, old_flag, network = live or (None, None, "bridge")
    with tempfile.TemporaryDirectory(prefix=".transition-", dir=state) as temp:
        old = Path(temp) / "previous"
        snapshot(project, old)
        check_templates(old)
        config, flag = preflight(project, candidate, network)
        for service in SERVICES:
            actual = nas_image_id(config["services"][service]["image"])
            if expected_images and actual != expected_images[service]:
                raise ValueError(f"The rendered Compose tag for {service} differs from the release image ID.")
        target_image = config["services"]["chat"]["image"]
        prefix = "agent-nas/chat:"
        if not target_image.startswith(prefix):
            raise ValueError("Expected a tagged NAS release image for the pre-cutover snapshot.")
        # A stopped upgrade still has an installed release that must stay
        # reachable; a first install has nothing to return to.
        installed = (project / COMPOSE[0]).is_file() and (project / COMPOSE[1]).is_file()
        if live and not installed:
            raise ValueError("Cannot snapshot the running NAS Chat release.")
        if live:
            backup_data(DOCKER, container, release_name(target_image[len(prefix):]))
        else:
            saved = backup_data(DOCKER, None, release_name(target_image[len(prefix):]), offline_image=target_image)
            if saved is None:
                if restoring:
                    raise ValueError("The Chat data volume is missing. Restore its verified backup before rollback.")
                # A first install has no data volume yet. An installed Chat that ran before has, and without it
                # Compose would start an empty system in its place.
                if chat_ran_before(DOCKER, containers, state):
                    raise ValueError("The Chat data volume is missing from an installed Chat. "
                                     "Restore its verified backup before upgrading.")
        if current_chat(project, required=False) != live or executor_flag(render_config(project, candidate)) != flag:
            raise ValueError("The live Chat container or its operator switch changed during backup.")
        if installed and not restoring:
            # Publish the release that is still running (or was left stopped by
            # the last apply) before the cutover. Rolling back after an
            # interrupted switch must reach it, and a failed write must not
            # leave a healthy new release without a previous target.
            old_config = render_config(project, old)
            previous_images = {name: nas_image_id(old_config["services"][name]["image"]) for name in SERVICES}
            keep = False
            running = running_image(container) if live else None
            if running is not None and previous_images["chat"] != running:
                # The files on disk are not the release that is running: a switch was interrupted after it
                # installed its candidate. That candidate was never verified and must not become the rollback
                # target. The saved release that matches the running image stays the target, and its files are
                # also what a failed cutover returns to.
                match = running_release(state, running)
                if match is None:
                    raise ValueError("The Compose files on disk are not the release that is running, and no saved "
                                     "release matches it. Roll back, or restore the Compose files of the running "
                                     "release, before applying again.")
                shutil.rmtree(old)
                shutil.copytree(match[0], old, symlinks=True)
                previous_images, keep = match[1], True
            if not keep:
                publish_previous(state, old, previous_images)
        try:
            install_snapshot(project, candidate)
            apply_files(project, flag)
            if (candidate / INTEROP).is_file():
                check_interop(render_config(project, project))
            if flag == "1":
                verify_service(project, "chat", "node", "/app/services/chat/scripts/check-executor.mjs")
            if has_relay(config) and (candidate / COMPOSE[2]).is_file():
                verify_service(project, "documents", "node", RELAY_PATH, "--check-local")
            if current_chat(project)[1] != flag:
                raise ValueError("Chat feature switch changed unexpectedly.")
        except Exception:
            print("Candidate failed. Restoring the previous configuration.", file=sys.stderr)
            if live:
                install_snapshot(project, old)
                apply_files(project, old_flag)
            else:
                try:
                    args, env = compose(project, candidate)
                    run(*args, "stop", env=env, timeout=90)
                finally:
                    install_snapshot(project, old)
            raise
        print(f"NAS Chat release is healthy. CHAT_EXEC_ENABLED={flag}.")


def apply(project, state, bundle):
    # Image uploads transfer the archive separately. Configuration bundles
    # from assemble.py include client TLS exactly when setting a VMM origin.
    build = bundle / "build.json"
    tls = bundle / "tls"
    if tls.is_symlink():
        raise ValueError("Unexpected TLS directory link.")
    if build.exists() or build.is_symlink():
        verify_manifest(bundle, BUILD_FILES, omit_files=(ARCHIVE,))
    else:
        paths = ["nas.json", *COMPOSE]
        if tls.is_dir():
            paths.extend(f"tls/{name}" for name in TLS_FILES)
        verify_manifest(bundle, paths)
    check_templates(bundle)
    check_templates(project)
    data = json.loads((bundle / "nas.json").read_text())
    if not isinstance(data, dict) or set(data) - {"release", "imageIds", "vmmUrl", "chatUid", "poolUrl"}:
        raise ValueError("Unexpected NAS release field.")
    if bool(data.get("vmmUrl")) != tls.is_dir() or (tls.is_dir() and build.exists()):
        raise ValueError("A VMM origin requires a configuration bundle with client TLS.")
    release = release_name(data["release"])
    images = data["imageIds"]
    if set(images) != set(SERVICES):
        raise ValueError("Expected immutable image IDs for all three Chat services.")
    for name, digest in images.items():
        image_id(digest)
        tag = f"agent-nas/{name}:{release}"
        if nas_image_id(tag) != digest:
            raise ValueError(f"Preload the verified release image {tag}.")
    url = data.get("vmmUrl")
    installed = render_config(project, project)["services"]["chat"] if (project / COMPOSE[0]).exists() else None
    pool = data.get("poolUrl", (installed or {}).get("environment", {}).get("CHAT_EXEC_POOL_URL") or None)
    if pool is not None and (not isinstance(pool, str) or not re.fullmatch(r"https://[A-Za-z0-9.:-]+/?", pool)
                             or not urlsplit(pool).hostname or not (url or installed)):
        raise ValueError("Expected a private HTTPS origin and configured VMM connector for poolUrl.")
    uid = data.get("chatUid", 1000)
    with tempfile.TemporaryDirectory(prefix=".candidate-", dir=state) as temp:
        candidate = Path(temp)
        prepare_interop(project, bundle, candidate, installed)
        shutil.copyfile(bundle / COMPOSE[0], candidate / COMPOSE[0])
        (candidate / COMPOSE[1]).write_text(sync_release_template((bundle / COMPOSE[1]).read_text(), release))
        if url:
            if not isinstance(url, str) or not re.fullmatch(r"https://[A-Za-z0-9.:-]+/?", url) or not urlsplit(url).hostname:
                raise ValueError("Expected a private HTTPS origin for vmmUrl.")
            if type(uid) is not int or not 1 <= uid <= 65534:
                raise ValueError("Invalid Chat container UID.")
            client = client_assets(bundle, release, uid)
            (candidate / COMPOSE[2]).write_text(sync_connector_template(
                (bundle / COMPOSE[2]).read_text(), url, client, pool))
        elif installed and (project / COMPOSE[2]).is_file():
            # Retain the installed endpoint/key directory, while upgrading its
            # Compose wiring so the document transport can use that same identity.
            installed_url, installed_client = vmm_connector(installed)
            (candidate / COMPOSE[2]).write_text(sync_connector_template(
                (bundle / COMPOSE[2]).read_text(), installed_url, installed_client, pool))
        rollout(project, state, candidate, images)


def main():
    require_root()
    if len(sys.argv) not in (3, 4):
        raise ValueError("Usage: nas.sh apply PROJECT_DIR BUNDLE, or nas.sh rollback PROJECT_DIR")
    project = Path(sys.argv[2]).resolve(strict=True)
    for key in ("DOCKER_HOST", "DOCKER_CONTEXT", "COMPOSE_FILE", "COMPOSE_PROJECT_NAME", "COMPOSE_ENV_FILES"):
        os.environ.pop(key, None)
    if not (project / ".env").is_file() or not (project / ".env.tunnel").is_file():
        raise ValueError("Prepare the NAS project .env and .env.tunnel files before applying or rolling back Chat.")
    if (project / COMPOSE[0]).exists() != (project / COMPOSE[1]).exists():
        raise ValueError("The NAS Chat project has an incomplete Compose configuration.")
    state = project / ".chat-executor-deploy"
    with lock(state):
        if sys.argv[1] == "apply" and len(sys.argv) == 4:
            apply(project, state, Path(sys.argv[3]).resolve(strict=True))
        elif sys.argv[1] == "rollback" and len(sys.argv) == 3:
            previous, images = previous_release(state)
            rollout(project, state, previous, images, restoring=True)
        else:
            raise ValueError("Unknown deployment action.")


if __name__ == "__main__":
    def interrupt(_signum, _frame):
        raise InterruptedError("The NAS deployment was interrupted.")

    signal.signal(signal.SIGTERM, interrupt)
    signal.signal(signal.SIGHUP, interrupt)
    try:
        main()
    except (ValueError, OSError, KeyError, subprocess.SubprocessError) as error:
        sys.exit(f"NAS deployment failed: {error}")
