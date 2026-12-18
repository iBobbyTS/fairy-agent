"""Load platform feature declarations locally. Only validated public rules travel to the NAS."""
import argparse
from graphlib import CycleError, TopologicalSorter
import json
from pathlib import Path
import sys
from typing import Annotated, Literal, Optional

try:
    import yaml
    from pydantic import BaseModel, ConfigDict, Field, ValidationError
except ImportError:
    sys.exit("Feature registry requires: python3 -m pip install -r platform-docs/deploy/requirements.txt")

from feature_rules import VALIDATORS

REGISTRY = Path(__file__).resolve().parents[1] / "features.yaml"
FeatureId = Annotated[str, Field(pattern=r"^[a-z][a-z0-9-]*[.][a-z][a-z0-9-]*$")]
EnvName = Annotated[str, Field(pattern=r"^[A-Z][A-Z0-9_]*$")]
Service = Literal["chat", "ambient", "connector", "memory", "model-management", "sandbox", "documents"]


class StrictLoader(yaml.SafeLoader):
    def construct_mapping(self, node, deep=False):
        mapping = super().construct_mapping(node, deep)
        if len(mapping) != len(node.value):
            raise ValueError(f"Duplicate registry key near line {node.start_mark.line + 1}")
        return mapping


class Model(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, str_strip_whitespace=True)


class Feature(Model):
    name: str = Field(min_length=1)
    category: str = Field(pattern=r"^[a-z][a-z0-9-]*$")
    service: Service
    peers: list[Service] = []
    env: list[EnvName] = []
    switch: Optional[EnvName] = None
    default: Optional[bool] = None
    requires: list[FeatureId] = []
    validator: Optional[str] = Field(default=None, json_schema_extra={"enum": [*VALIDATORS, None]})


class Policy(Model):
    fixed_off: list[FeatureId]
    explicit_only: list[FeatureId] = []


class Environments(Model):
    local: Policy
    production: Policy


class Registry(Model):
    version: Literal[1]
    environments: Environments
    features: dict[FeatureId, Feature] = Field(min_length=1)


class Overrides(Model):
    version: Literal[1]
    switches: dict[FeatureId, bool] = Field(json_schema_extra={"additionalProperties": False})


def read_yaml(path, model):
    if path.is_symlink():
        raise ValueError(f"Refusing symlink: {path}")
    try:
        data = yaml.load(path.read_text(encoding="utf-8"), Loader=StrictLoader)
        return model.model_validate(data)
    except yaml.YAMLError as exc:
        raise ValueError(f"Invalid YAML: {path}") from exc
    except ValidationError as exc:
        error = exc.errors(include_input=False)[0]
        raise ValueError(f"{path}: invalid field {error['loc']}: {error['msg']}") from exc


def load_registry(path=REGISTRY):
    registry = read_yaml(path, Registry)
    graph = TopologicalSorter()
    switches = set()
    for key, item in registry.features.items():
        if (item.switch is None) != (item.default is None):
            raise ValueError(f"{key}: switch and default must be specified together")
        if item.switch:
            pair = (item.service, item.switch)
            if pair in switches:
                raise ValueError(f"{key}: duplicate service switch")
            switches.add(pair)
        if item.validator is not None:
            if item.validator not in VALIDATORS:
                raise ValueError(f"{key}: unknown validator")
            if set(VALIDATORS[item.validator][0]).difference([item.service, *item.peers]):
                raise ValueError(f"{key}: missing validator service")
        if not (item.switch or item.env or item.peers or item.validator or item.requires):
            raise ValueError(f"{key}: missing condition")
        if set(item.requires).difference(registry.features):
            raise ValueError(f"{key}: unknown dependency")
        graph.add(key, *item.requires)
    try:
        graph.prepare()
    except CycleError as exc:
        raise ValueError("Feature dependency cycle") from exc
    for policy in (registry.environments.local, registry.environments.production):
        if set(policy.fixed_off).intersection(policy.explicit_only):
            raise ValueError("Conflicting switch policies")
        for key in policy.fixed_off + policy.explicit_only:
            if key not in registry.features or not registry.features[key].switch:
                raise ValueError(f"{key}: policy must reference a switch")
    return registry


def rules_for(environment, path=REGISTRY):
    if environment not in ("local", "production"):
        raise ValueError("Unknown feature environment")
    registry = load_registry(path)
    policy = getattr(registry.environments, environment)
    rules = {key: {**item.model_dump(), "fixed": key in policy.fixed_off}
             for key, item in registry.features.items()}
    for key in policy.explicit_only:
        rules[key]["explicit_only"] = True
    target = path.parent / "config" / f"features.{environment}.yaml"
    try:
        overrides = read_yaml(target, Overrides)
    except FileNotFoundError:
        return rules  # Fresh checkout: never fall back to the example or another environment.
    for key, enabled in overrides.switches.items():
        if key not in rules or not rules[key]["switch"]:
            raise ValueError(f"{target}: {key} is not a registered switch")
        if enabled and rules[key]["fixed"]:
            raise ValueError(f"{target}: {key} is fixed off")
        rules[key]["override"] = enabled
    if (environment == "local" and overrides.switches.get("chat.local-uploads")
            and not overrides.switches.get("chat.resumable")):
        raise ValueError("Local upload bypass requires an explicit chat.resumable opt-in")
    return rules


def apply_switches(project, values, allowed, *, path=REGISTRY):
    for item in rules_for("local", path).values():
        key = item["switch"]
        if item["service"] == project and key in allowed:
            if item["fixed"] or (item.get("explicit_only") and not item.get("override")):
                values[key] = "0"
            elif "override" in item or not values.get(key):
                values[key] = "1" if item.get("override", item["default"]) else "0"


def explicit_env(rules, service):
    for item in rules.values():
        if item["service"] == service and "override" in item:
            yield f"{item['switch']}={int(item['override'])}"


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    output = parser.add_mutually_exclusive_group()
    output.add_argument("--schema", action="store_true")
    output.add_argument("--override-schema", action="store_true")
    output.add_argument("--managed", action="store_true", help="list switches protected from shell overrides")
    output.add_argument("--local-executor", action="store_true", help="local executor services selected by private YAML")
    output.add_argument("--env", choices=("chat", "ambient", "connector", "memory", "model-management"),
                        help="emit only explicitly configured switch assignments for one service")
    parser.add_argument("--environment", choices=("local", "production"), default="local")
    args = parser.parse_args()
    try:
        if args.managed:
            for item in rules_for(args.environment).values():
                if item["fixed"] or item.get("explicit_only") or "override" in item:
                    print(item["switch"])
        elif args.local_executor:
            local = rules_for("local")
            clients = [name for name in ("chat", "ambient") if local[name + ".exec"].get("override")]
            print("both" if len(clients) == 2 else "".join(clients))
        elif args.env:
            for line in explicit_env(rules_for(args.environment), args.env):
                print(line)
        else:
            if args.schema or args.override_schema:
                result = (Overrides if args.override_schema else Registry).model_json_schema()
            else:
                result = rules_for(args.environment)
            print(json.dumps(result, ensure_ascii=False, indent=2))
    except (OSError, ValueError) as exc:
        sys.exit(str(exc))
