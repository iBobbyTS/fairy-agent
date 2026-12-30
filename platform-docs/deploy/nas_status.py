"""Read-only DSM inventory and smoke probes. Run over stdin; never export Docker inspect/config."""
import json
import os
import shutil
import sqlite3
import subprocess
import sys
from pathlib import Path

DOCKER = "/usr/local/bin/docker"
PROJECTS = {
    "agent-chat": ("chat", "documents", "sandbox", "tunnel"),
    "fairy-ambient": ("ambient",),
    "fairy-connector": ("connector",),
    "fairy-model-management": ("model-management",),
}


def output(*cmd, **kwargs):
    return subprocess.run(cmd, capture_output=True, text=True, timeout=45, check=True, **kwargs).stdout.strip()


def config(project):
    root = Path("/volume1/docker") / project
    args = [DOCKER, "compose", "-p", project, "--project-directory", root]
    env = {"PATH": os.environ["PATH"]}
    files = [".env"]
    if project == "agent-chat":
        files.extend([".env.tunnel", ".env.interop"])
    for name in files:
        path = root / name
        if path.is_symlink() or not path.is_file() or path.stat().st_mode & 0o077:
            raise ValueError("missing or non-private environment file")
    args += ["--env-file", root / ".env"]
    if (root / "compose.interop.yaml").is_file():
        args += ["--env-file", root / ".env.interop"]
    if project == "fairy-model-management":
        env["MODEL_RELEASE"] = (root / "release").read_text().strip()
    for name in ("compose.yaml", "compose.nas.yaml", "compose.executor-vmm.yaml",
                 "compose.interop.yaml", "compose.executor.yaml"):
        if (root / name).is_file():
            args += ["-f", root / name]
    return json.loads(output(*args, "config", "--format", "json", env=env))


def differences(spec, live, networks, volumes):
    """Return field names only. Values can include credentials and private paths."""
    fields = []
    actual = live["Config"]
    if actual["Image"] != spec["image"]:
        fields.append("image")
    values = dict(x.split("=", 1) for x in actual["Env"])
    if any(values.get(k) != v for k, v in spec.get("environment", {}).items()):
        fields.append("environment")
    if live["HostConfig"].get("PortBindings") or spec.get("ports"):
        fields.append("published ports")
    attached = live["NetworkSettings"]["Networks"]
    for key, opts in spec.get("networks", {}).items():
        name = networks[key]["name"]
        aliases = (opts or {}).get("aliases", [])
        if name not in attached or not set(aliases).issubset(attached[name].get("Aliases") or []):
            fields.append("network/aliases")
    for mount in spec.get("volumes", []):
        if mount["type"] not in ("volume", "bind"):
            continue
        source = mount["source"]
        if mount["type"] == "volume":
            source = volumes[source]["name"]
        if not any(m["Destination"] == mount["target"] and m["Type"] == mount["type"] and
                   (m.get("Name") or m["Source"]) == source and m["RW"] != mount.get("read_only", False)
                   for m in live["Mounts"]):
            fields.append("mounts")
    limit = spec.get("ulimits", {}).get("nproc")
    if limit is not None:
        soft = limit if isinstance(limit, int) else limit["soft"]
        if not any(u["Name"] == "nproc" and u["Soft"] == soft for u in live["HostConfig"].get("Ulimits") or []):
            fields.append("nproc")
    return fields


def oauth(env, provider, redirects):
    credentials = [env.get(provider + suffix, "") for suffix in ("_CLIENT_ID", "_CLIENT_SECRET")]
    if not any(credentials):
        return "not configured"
    if not all(credentials) or "local-dev-unconfigured" in credentials:
        return "invalid"
    base = "https://fairy.ibobby.app/api/connectors/"
    if any(env.get(k + "_REDIRECT_URI") != base + name + "/callback" for k, name in redirects.items()):
        return "invalid"
    return "present (not tested)"


PROBE = """
const env = process.env;
for (const path of ["/internal/health", "/chat-portal.js",
                    "http://fairy-ambient:8784/api/ambient/assistants",
                    "http://fairy-ambient:8784/api/ambient/sources",
                    "http://fairy-connector:8789/api/connectors/accounts"]) {
  const peer = path.startsWith("http:");
  const response = await fetch(peer ? path : "http://127.0.0.1:8781" + path, {
    headers: peer ? {authorization: "Bearer " + env.FAIRY_INTEROP_TOKEN} : {},
    redirect: "error", signal: AbortSignal.timeout(6000)
  });
  if (!response.ok) process.exit(1);
  if (path.endsWith(".js")) {
    const bytes = await response.arrayBuffer();
    if (!bytes.byteLength || !response.headers.get("content-type")?.includes("javascript")) process.exit(1);
    console.log((await import("node:crypto")).createHash("sha256").update(Buffer.from(bytes)).digest("hex"));
  } else await response.json();
}
"""


def inspect_stack(phase, feature_report=None):
    result = {"errors": [], "images": {}, "warnings": []}
    errors = result["errors"]
    active = {}
    envs = {}
    for project, services in PROJECTS.items():
        try:
            desired = config(project)
        except (ValueError, OSError, subprocess.SubprocessError):
            errors.append(project + ": verify installed Compose configuration and private env files")
            return result
        if set(desired["services"]) != set(services):
            errors.append(project + ": unexpected Compose services")
        for service in services:
            name = project + "-" + service + "-1"
            try:
                live, = json.loads(output(DOCKER, "inspect", "--type", "container", name))
            except (ValueError, subprocess.SubprocessError):
                errors.append(name + ": container missing or Docker inspect unavailable")
                return result
            labels = live["Config"]["Labels"]
            if (labels.get("com.docker.compose.project") != project or
                    labels.get("com.docker.compose.service") != service or
                    labels.get("com.docker.compose.project.working_dir") != "/volume1/docker/" + project):
                raise ValueError("unexpected Compose owner")
            active[service] = live
            state = live["State"]
            spec = desired["services"][service]
            if state["Status"] != "running" or (spec.get("healthcheck") and state.get("Health", {}).get("Status") != "healthy"):
                errors.append(service + ": not running/healthy")
            fields = differences(spec, live, desired["networks"], desired.get("volumes", {}))
            if fields:
                errors.append(service + ": Compose drift: " + ", ".join(fields))
            image = output(DOCKER, "image", "inspect", "--format", "{{.Os}}/{{.Architecture}} {{.Id}}", spec["image"])
            if image != "linux/amd64 " + live["Image"]:
                errors.append(service + ": running image differs from linux/amd64 tag")
            result["images"][service] = live["Image"]
            envs[service] = dict(x.split("=", 1) for x in live["Config"]["Env"])
    if feature_report is not None:
        result["features"] = feature_report({name: env for name, env in envs.items()
                                             if active[name]["State"]["Status"] == "running"})
    if active["tunnel"]["HostConfig"]["NetworkMode"] != "container:" + active["chat"]["Id"]:
        errors.append("Tunnel namespace does not match current Chat")
    for name in ("chat", "ambient", "connector"):
        if "fairy-services" not in active[name]["NetworkSettings"]["Networks"]:
            errors.append(name + ": not on fairy-services")
    token = envs["chat"].get("FAIRY_INTEROP_TOKEN", "")
    peer = envs["chat"].get("FAIRY_CHAT_CONNECTOR_TOKEN", "")
    if (min(len(token), len(peer)) < 32 or token == peer or envs["connector"].get("FAIRY_CHAT_CONNECTOR_TOKEN") != peer or
            any(envs[s].get("FAIRY_INTEROP_TOKEN") != token for s in ("ambient", "connector"))):
        errors.append("service credentials missing or inconsistent")
    for provider, callbacks in [("OUTLOOK", {"OUTLOOK": "outlook"}), ("GOOGLE", {"GMAIL": "gmail", "GOOGLE_CHAT": "google-chat"})]:
        status = oauth(envs["connector"], provider, callbacks)
        if status == "invalid":
            errors.append(provider + ": placeholder, incomplete OAuth or unexpected callback")
        elif status == "not configured":
            result["warnings"].append(provider + ": OAuth disabled")
    for service in ("chat", "ambient"):
        if not all((envs[service].get(key) or "").strip() for key in ("FAIRY_CODE_URL", "FAIRY_CODE_TOKEN")):
            result["warnings"].append(service + ": Code delegation not configured")
    if envs["chat"].get("CHAT_EXEC_ENABLED") != "1" or envs["ambient"].get("AMBIENT_EXEC_ENABLED") != "1":
        errors.append("VMM disabled on integrated production stack")
    for unit in ("chat-executor-pool.service", "chat-executor-private-net.timer", "pkgctl-Virtualization.service"):
        if subprocess.run(["systemctl", "is-active", "--quiet", unit], timeout=10).returncode:
            errors.append(unit + ": inactive")
    if not os.access("/opt/chat-executor-pool/node", os.X_OK):
        errors.append("missing executor pool runtime")
    if phase == "preflight":
        path = json.loads(Path("/etc/chat-executor-pool/pool.json").read_text())["dbPath"]
        with sqlite3.connect(Path(path).as_uri() + "?mode=ro", uri=True, timeout=3) as db:
            busy = db.execute("SELECT count(*) FROM environments WHERE state != 'destroyed'").fetchone()[0]
        if busy:
            errors.append("execution workspaces still active: " + str(busy))
        if output(DOCKER, "ps", "--no-trunc", "-q", "--filter", "volume=agent-chat_data") != active["chat"]["Id"]:
            errors.append("Chat data volume ownership is not exclusive")
    result["free_gib"] = shutil.disk_usage("/volume1").free // (1024 ** 3)
    if not result["free_gib"]:
        errors.append("less than 1 GiB free")
    if not errors:
        for service, args in [("chat", ["/app/services/chat/scripts/check-executor.mjs"]),
                              ("documents", ["/app/runtime/documents-relay.mjs", "--check-local"]),
                              ("chat", ["--input-type=module", "-e", PROBE])]:
            try:
                value = output(DOCKER, "exec", active[service]["Id"], "node", *args)
                if args[-1] == PROBE:
                    result["chat_js_sha256"] = value
            except subprocess.SubprocessError:
                errors.append(service + ": probe failed: " + args[0])
    return result


if __name__ == "__main__":
    try:
        print(json.dumps(inspect_stack(sys.argv[1], globals().get("feature_report"))))
    except Exception as exc:
        # Do not forward subprocess output, exception messages, environment or provider data.
        print(json.dumps({"errors": ["NAS inventory failed: " + type(exc).__name__]}))
