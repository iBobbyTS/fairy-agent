#!/usr/bin/env python3
"""Fairy operator checks. No publish, config write, image pull, stop or restart."""
import argparse
import json
import re
import subprocess
import sys
from pathlib import Path
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
WEB = ROOT / "web-frontend"
BUILDER = ROOT / "chat/services/chat/executor/deploy/build_nas.py"
NAS_TARGETS = {"NAS_CHAT": ("127.0.0.1", 8781), "NAS_MODELS": ("model-management", 8782),
               "NAS_AMBIENT": ("fairy-ambient", 8784), "NAS_CONNECTOR": ("fairy-connector", 8789)}


def capture(*args, cwd=ROOT, stdin=None, timeout=60):
    # Never relay stderr: Docker/SSH and Wrangler errors can include private configuration.
    return subprocess.run(args, cwd=cwd, input=stdin, capture_output=True, text=True,
                          timeout=timeout, check=True).stdout.strip()


def wrangler(*args):
    return capture(WEB / "node_modules/.bin/wrangler", *args, cwd=WEB)


def active_version(deployments):
    versions = max(deployments, key=lambda d: d["created_on"])["versions"]
    if len(versions) != 1 or versions[0]["percentage"] != 100:
        raise ValueError("expected one Worker at 100%")
    return versions[0]["version_id"]


def binding_errors(config, bindings):
    resources = {b["name"]: b for b in bindings}
    expected = {b["binding"]: b["service_id"] for b in config["vpc_services"]}
    errors = []
    for key in set(NAS_TARGETS) | set(expected):
        entry = resources.get(key, {})
        if key not in expected or entry.get("type") != "vpc_service" or entry.get("service_id") != expected[key]:
            errors.append("VPC binding missing or changed: " + key)
    for key in ("MODEL_ADMIN_TOKEN", "FAIRY_INTEROP_TOKEN", "BRIDGE_KEY_MAC1", "BRIDGE_KEY_PC1"):
        if resources.get(key, {}).get("type") != "secret_text":
            errors.append("Worker secret missing: " + key)
    for key in ("APP_HOST", "DSH_DEVICE_HOST", "DSH_FORWARD_HOST"):
        if resources.get(key, {}).get("text") != config["vars"][key]:
            errors.append("Worker hostname differs: " + key)
    return errors


def check_edge(args):
    config = json.loads((WEB / "wrangler.jsonc").read_text())
    version = active_version(json.loads(wrangler("deployments", "list", "--json")))
    print("Worker 100%:", version)
    if args.expect_worker and version != args.expect_worker:
        raise ValueError("unexpected Worker version")
    details = json.loads(wrangler("versions", "view", version, "--json"))
    errors = binding_errors(config, details["resources"]["bindings"])
    tunnels = set()
    for binding in config["vpc_services"]:
        key = binding["binding"]
        if key not in NAS_TARGETS:
            continue
        raw = wrangler("vpc", "service", "get", binding["service_id"])
        fields = dict(re.findall(r"(?m)^ +([A-Za-z0-9 ]+): +([^\n]+)$", raw))
        if (fields.get("Hostname") or fields.get("IPv4"), int(fields["HTTP Port"])) != NAS_TARGETS[key]:
            errors.append("unexpected VPC destination: " + key)
        tunnels.add(fields["Tunnel ID"])
    if len(tunnels) != 1:
        errors.append("NAS services do not share one Tunnel")
    for name in ("APP_HOST", "DSH_DEVICE_HOST", "DSH_FORWARD_HOST"):
        host = config["vars"][name]
        response = capture("curl", "-q", "-sS", "--max-time", "15", "-o", "/dev/null",
                           "-w", "%{http_code} %{redirect_url}", "https://" + host + "/")
        status, _, target = response.partition(" ")
        url = urlsplit(target)
        if (status != "302" or url.scheme != "https" or not (url.hostname or "").endswith(".cloudflareaccess.com")
                or not url.path.startswith("/cdn-cgi/access/login/" + host)):
            errors.append("unexpected anonymous Access response: " + name)
    return errors


def nas_program(include_features):
    inventory = (HERE / "nas_status.py").read_text()
    if not include_features:
        return inventory
    from feature_registry import rules_for

    # Only validated public declarations and stdlib checks go to the NAS.
    # Raw container environments stay inside the inventory process.
    rules = rules_for("production")
    evaluator = (HERE / "feature_rules.py").read_text()
    return (evaluator + "\n\ndef feature_report(services):\n"
            f"    return summarize(services, {rules!r})\n\n" + inventory)


def check_nas(args):
    cmd = ["ssh", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=10"]
    if args.port:
        cmd += ["-p", str(args.port)]
    cmd += [args.nas, "sudo -n python3 -I -B - " + args.phase]
    report = json.loads(capture(*cmd, stdin=nas_program(args.features), timeout=240))
    print(json.dumps(report, indent=2))
    errors = report["errors"]
    if errors:
        return errors
    expected = {}
    for pair in args.expect_image:
        service, digest = pair.split("=", 1)
        if service in expected or not re.fullmatch(r"sha256:[a-f0-9]{64}", digest):
            raise ValueError("invalid or repeated expected image")
        expected[service] = digest
    if args.chat_bundle:
        bundle = args.chat_bundle.resolve(strict=True)
        capture(sys.executable, "-B", BUILDER, "check", bundle, timeout=180)
        if args.phase == "preflight":
            if not (bundle / "compose.interop.yaml").is_file():
                errors.append("candidate lacks separate compose.interop.yaml")
            if json.loads((bundle / "build.json").read_text())["sourceCommit"] != getattr(args, "source_commit", None):
                errors.append("Chat bundle differs from HEAD")
        else:
            for service, digest in json.loads((bundle / "nas.json").read_text())["imageIds"].items():
                if expected.setdefault(service, digest) != digest:
                    errors.append("conflicting expectations: " + service)
    for service, image in expected.items():
        if report["images"].get(service) != image:
            errors.append("unexpected running image: " + service)
    return errors


def check_sources(args):
    repos = set(args.repo or [])
    if not repos:
        if args.scope != "nas":
            repos.add("web-frontend")
        if args.scope != "edge":
            repos.update(("chat", "ambient", "connector", "model-management"))
    if "ambient" in repos or args.chat_bundle:
        repos.add("chat")
    root, args.source_commit = capture("git", "rev-parse", "--show-toplevel", "HEAD").splitlines()
    if Path(root).resolve() != ROOT:
        raise ValueError("Expected the Fairy monorepo root")
    print("source:", args.source_commit)
    errors = []
    for repo in sorted(repos):
        if not (ROOT / repo).is_dir() or (ROOT / repo).is_symlink():
            raise ValueError("Missing candidate directory: " + repo)
        paths = [repo]
        if repo in ("chat", "web-frontend"):
            paths.extend(json.loads(capture("node", "tools/shared.mjs", "inputs", repo)))
        if capture("git", "status", "--porcelain", "--untracked-files=normal", "--", *paths):
            errors.append("uncommitted candidate: " + repo)
    if "web-frontend" in repos:
        capture("node", "tools/shared.mjs", "check", "web-frontend")
    if "chat" in repos:
        print(capture(sys.executable, "-B", BUILDER, "check-context"))
    return errors


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("phase", choices=["preflight", "smoke"])
    cli.add_argument("--scope", choices=["all", "nas", "edge"], default="all")
    cli.add_argument("--features", action="store_true", help="include redacted feature configuration in NAS inventory")
    cli.add_argument("--nas", default="agent-nas", help="SSH host or alias, not a shell command")
    cli.add_argument("--port", type=int)
    cli.add_argument("--repo", action="append", choices=["chat", "ambient", "connector", "model-management", "memory", "web-frontend"])
    cli.add_argument("--chat-bundle", type=Path, help="preflight: candidate; smoke: expected running bundle")
    cli.add_argument("--expect-image", action="append", default=[], metavar="SERVICE=sha256:...")
    cli.add_argument("--expect-worker", help="expected active Worker UUID")
    args = cli.parse_args()
    if not re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_.@:-]*", args.nas) or (args.port is not None and not 1 <= args.port <= 65535):
        cli.error("invalid SSH host")
    if args.features and args.scope == "edge":
        cli.error("--features requires NAS inventory")
    if (args.scope == "edge" and (args.chat_bundle or args.expect_image)) or (args.scope == "nas" and args.expect_worker):
        cli.error("requested version comparison is outside scope")
    checks = []
    if args.phase == "preflight":
        checks.append(check_sources)
    if args.scope != "edge":
        checks.append(check_nas)
    if args.scope != "nas":
        checks.append(check_edge)
    failures = []
    for check in checks:
        try:
            issues = check(args)
            failures.extend(issues)
            print(check.__name__, "FAIL" if issues else "OK")
        except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as exc:
            failures.append(f"{check.__name__}: {type(exc).__name__}; verify inputs, SSH/sudo, Wrangler login and permissions")
    for issue in failures:
        print("BLOCK:", issue, file=sys.stderr)
    print("Manual gates: confirm idle Chat/Ambient and backup space before cutover; verify authenticated Portal after release.")
    return int(bool(failures))


if __name__ == "__main__":
    sys.exit(main())
