"""Map workspace credentials to Compose projects. Never source the workspace file."""
import argparse
import json
import os
from pathlib import Path
import re
import shlex
import stat
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = Path(os.environ.get("FAIRY_WORKSPACE", HERE.parents[1]))
LOCAL = "http://localhost:8780"
PROJECTS = {"model-management": "fairy-model-management", "chat": "agent-chat", "connector": "fairy-connector"}
KEYS = {"model-management": {"DEEPSEEK_API_KEY": "deepseek", "OPENCODE_GO_API_KEY": "opencodego"},
        "chat": {"CHAT_PROJECT_EMBEDDING_KEY": "modelstudio_api_key"}}
CLIENTS = ("OUTLOOK_CLIENT_ID", "OUTLOOK_CLIENT_SECRET", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET")


def read_env(path):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
        raise ValueError(f"Expected a private regular file (0600): {path}")
    values = {}
    for number, line in enumerate(path.read_text().splitlines(), 1):
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        name, sep, value = line.partition("=")
        name = name.strip()
        if not sep or not re.fullmatch(r"[A-Za-z_]\w*", name) or name in values:
            raise ValueError(f"Invalid or duplicate assignment at {path}:{number}")
        values[name] = value.strip()
    return values


def project_values(source, project, environment):
    def get(key):
        value = source.get(key, "")
        if value[:1] in ("'", '"') and value.endswith(value[0]):
            value = value[1:-1]
        if value and (not re.fullmatch(r"[a-zA-Z0-9_./~+=:@%-]+", value) or value == "local-dev-unconfigured"):
            raise ValueError(f"Invalid value format for {key}")
        return value

    if project != "connector":
        return {name: get(f"{prefix}_{environment}") for name, prefix in KEYS.get(project, {}).items()}
    values = {key: get(key) for key in CLIENTS}
    for provider in ("OUTLOOK", "GOOGLE"):
        if bool(values[provider + "_CLIENT_ID"]) != bool(values[provider + "_CLIENT_SECRET"]):
            raise ValueError(f"Incomplete {provider} credentials")
    if environment == "production":
        host = json.loads((ROOT / "web-frontend/wrangler.jsonc").read_text())["vars"]["APP_HOST"]
        if not re.fullmatch(r"[a-z0-9.-]+", host) or "." not in host:
            raise ValueError("Invalid production APP_HOST")
        origin = "https://" + host
    else:
        origin = LOCAL
    for provider, route in (("OUTLOOK", "outlook"), ("GMAIL", "gmail"), ("GOOGLE_CHAT", "google-chat")):
        values[provider + "_REDIRECT_URI"] = f"{origin}/api/connectors/{route}/callback"
    if environment == "develop" and get("OUTLOOK_REDIRECT_URI"):
        uri = get("OUTLOOK_REDIRECT_URI")
        if uri not in (values["OUTLOOK_REDIRECT_URI"], values["OUTLOOK_REDIRECT_URI"].replace("localhost", "127.0.0.1")):
            raise ValueError("Unexpected local OUTLOOK_REDIRECT_URI")
        values["OUTLOOK_REDIRECT_URI"] = uri
    return values


def render_local(state, project, assignments, templates, *, output_dir=None):
    from feature_registry import apply_switches

    settings = read_env(state / "local.env")
    allowed = set()
    for template in templates:
        allowed.update(re.findall(r"\$\{([A-Z][A-Z0-9_]*)", Path(template).read_text()))
        if project == "model-management" and re.search(r"(?m)^ +MODEL_DEFAULT_MEMORY_MODEL:\s*$", Path(template).read_text()):
            allowed.add("MODEL_DEFAULT_MEMORY_MODEL")
    values = {k: v for k, v in settings.items() if k in allowed}
    if project == "ambient":
        values.pop("DEEPSEEK_API_KEY", None)
    source = ROOT / ".env"
    if source.exists() or source.is_symlink():
        values.update(project_values(read_env(source), project, "develop"))
        if project == "memory" and values.get("DREAM_EMBEDDING_URL"):
            values["DREAM_EMBEDDING_KEY"] = project_values(read_env(source), "chat", "develop")["CHAT_PROJECT_EMBEDDING_KEY"]
    for item in assignments:
        name, value = item.split("=", 1)
        if name not in allowed:
            raise ValueError(f"Unknown Compose variable {name}")
        values[name] = value
    # An explicit local migration target, including an empty one, overrides fresh-install seeding.
    if project == "model-management" and "MODEL_DEFAULT_MEMORY_MODEL" in values:
        values.pop("MODEL_SEED_MEMORY_FROM_CHAT", None)
    apply_switches(project, values, allowed)
    target = (output_dir or state / "env") / (project + ".env")
    with tempfile.NamedTemporaryFile(mode="w", dir=target.parent, delete=False) as stream:
        try:
            for name, value in values.items():
                stream.write(f"{name}={value}\n")
            stream.flush()
            os.replace(stream.name, target)
        finally:
            Path(stream.name).unlink(missing_ok=True)
    return target


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    local = commands.add_parser("local")
    local.add_argument("state", type=Path)
    local.add_argument("project", choices=[*PROJECTS, "ambient", "memory"])
    local.add_argument("--set", action="append", default=[])
    local.add_argument("--template", action="append", required=True)
    commands.add_parser("check")
    sync = commands.add_parser("sync")
    sync.add_argument("project", choices=PROJECTS)
    sync.add_argument("--nas", required=True)
    sync.add_argument("--port", type=int, default=os.environ.get("FAIRY_NAS_SSH_PORT"))
    sync.add_argument("--apply", action="store_true", help="write the selected NAS env, default is preview")
    args = parser.parse_args()
    if args.action == "local":
        render_local(args.state, args.project, args.set, args.template)
        return
    source = read_env(ROOT / ".env")
    if args.action == "check":
        for environment in ("develop", "production"):
            for project in PROJECTS:
                values = project_values(source, project, environment)
                print(environment, project, " ".join(k + ("=set" if v else "=empty") for k, v in values.items()))
        return
    values = project_values(source, args.project, "production")
    if not all(values.values()):
        raise ValueError("Missing production credentials for " + args.project)
    if not re.fullmatch(r"[\w@][\w.@-]*", args.nas):
        parser.error("Invalid NAS host")
    command = ["ssh", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=10"]
    if os.environ.get("FAIRY_NAS_SSH_CONFIG"):
        command.extend(["-F", os.environ["FAIRY_NAS_SSH_CONFIG"]])
    if args.port is not None:
        if not 1 <= args.port <= 65535:
            parser.error("Invalid SSH port")
        command.extend(["-p", str(args.port)])
    remote = (HERE / "install_credentials.py").read_text()
    command.extend([args.nas, "sudo -n python3 -I -B -c " + shlex.quote(remote)])
    payload = {"project": PROJECTS[args.project], "values": values, "apply": args.apply}
    result = subprocess.run(command, input=json.dumps(payload), capture_output=True, text=True, timeout=60)
    if result.returncode or result.stdout.strip() not in ("unchanged", "would update", "updated"):
        raise ValueError("NAS sync failed. Check SSH, sudo, private project directory and existing .env")
    print(args.project, result.stdout.strip())


if __name__ == "__main__":
    try:
        main()
    except ValueError as error:
        sys.exit(str(error))
    except (OSError, subprocess.SubprocessError):
        sys.exit("Credential operation failed. Check file access and SSH.")
