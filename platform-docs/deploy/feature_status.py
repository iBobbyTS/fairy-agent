"""Inspect local feature configuration without printing Docker metadata or env values."""
import argparse
import json
from pathlib import Path
import subprocess
import sys
import tempfile

from credentials import render_local
from feature_registry import rules_for
from feature_rules import summarize


PROJECTS = {
    "agent-chat": ("chat", "sandbox", "documents"),
    "fairy-connector": ("connector",),
    "fairy-ambient": ("ambient",),
    "fairy-memory": ("memory",),
    "fairy-model-management": ("model-management",),
}


def docker(context, *args):
    return subprocess.run(["docker", "--context", context, *args], capture_output=True, text=True,
                          check=True, timeout=30).stdout


def live(context):
    # Docker ANDs label filters. Select our projects before inspecting private metadata.
    listing = docker(context, "ps", "--filter", "label=com.docker.compose.project",
                     "--format", '{{.ID}} {{.Label "com.docker.compose.project"}}')
    entries = (line.partition(" ") for line in listing.splitlines())
    ids = [cid for cid, _, project in entries if project in PROJECTS]
    services = {}
    if not ids:
        return services
    for container in json.loads(docker(context, "inspect", "--type", "container", *ids)):
        config = container["Config"]
        labels = config["Labels"]
        project = labels.get("com.docker.compose.project")
        service = labels.get("com.docker.compose.service")
        if service not in PROJECTS.get(project, ()) or labels.get("com.docker.compose.oneoff", "").lower() == "true":
            continue
        if container["State"]["Status"] != "running":
            continue
        if service in services:
            raise ValueError("Ambiguous service")
        services[service] = dict(item.split("=", 1) for item in config["Env"])
    return services


def planned(context, state, projects, assignments):
    services = {}
    # Keep the real generated env directory untouched. Compose resolves overrides and defaults.
    with tempfile.TemporaryDirectory(dir=state) as directory:
        for (project, root, *templates), values in zip(projects, assignments):
            if project not in {names[0] for names in PROJECTS.values()}:
                raise ValueError("Unknown project")
            env = render_local(state, project, values, templates, output_dir=Path(directory))
            files = [arg for template in templates for arg in ("-f", template)]
            config = json.loads(docker(context, "compose", "--project-directory", root, "--env-file", env,
                                       *files, "config", "--format", "json"))
            for service in PROJECTS[config["name"]]:
                services[service] = config["services"][service].get("environment", {})
    return services


def report(services, source, as_json):
    result = summarize(services, rules_for("local"))
    counts = result["counts"]
    labels = {"on": "开启", "off": "关闭", "unknown": "未知"}
    if as_json:
        print(json.dumps({"source": source, **result}, ensure_ascii=False, indent=2))
        return
    title = "下次启动配置" if source == "planned" else "运行中容器配置"
    print(title + "：" + "，".join(f"{label} {counts[key]}" for key, label in labels.items()))
    for row in result["features"]:
        detail = f" — {row['reason']}" if row["reason"] else ""
        if "requested" in row:
            detail += f"（配置要求：{labels[row['requested']]}）"
        print(f"{labels[row['status']]}  {row['id']:<23} {row['title']}{detail}")
    print("仅检查配置，不代表已授权、模型已分配或服务健康。")


def main():
    parser = argparse.ArgumentParser(allow_abbrev=False)
    parser.add_argument("--context", required=True)
    parser.add_argument("--state", type=Path, required=True)
    parser.add_argument("--planned", action="store_true")
    parser.add_argument("--json", action="store_true")
    parser.add_argument("--project", action="append", nargs="+")
    parser.add_argument("--assignments", action="append", nargs="+")
    args = parser.parse_args()
    if args.planned:
        if not args.project or not args.assignments or len(args.project) != len(args.assignments):
            parser.error("Use fairy-stack.sh features --planned")
        services = planned(args.context, args.state, args.project, args.assignments)
        report(services, "planned", args.json)
    else:
        report(live(args.context), "live", args.json)


if __name__ == "__main__":
    try:
        main()
    except (OSError, KeyError, ValueError, subprocess.SubprocessError):
        sys.exit("无法读取功能配置。请检查本机 Docker、Compose 模板和私有配置文件。")
