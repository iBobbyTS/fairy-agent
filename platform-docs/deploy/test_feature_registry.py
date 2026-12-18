import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import check
from feature_registry import REGISTRY, apply_switches, explicit_env, load_registry, rules_for
from feature_rules import evaluate, summarize


class RegistryTests(unittest.TestCase):
    def test_example_is_never_read_and_only_explicit_switches_are_exported(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "features.yaml"
            path.write_text(REGISTRY.read_text())
            config = path.parent / "config"
            config.mkdir()
            (config / "features.example.yaml").write_text("invalid example")
            target = config / "features.production.yaml"
            target.write_text("version: 1\nswitches: {chat.resumable: true, ambient.exec: false}")
            self.assertEqual(list(explicit_env(rules_for("local", path), "chat")), [])
            production = rules_for("production", path)
            self.assertEqual(list(explicit_env(production, "chat")), ["CHAT_RESUMABLE_UPLOADS=1"])
            row = next(r for r in evaluate({"chat": {}}, production) if r["id"] == "chat.resumable")
            self.assertEqual((row["requested"], row["status"]), ("on", "off"))
            for bad in ("chat.local-uploads: true", "chat.unknown: false", "memory.dream: true",
                        "chat.resumable: 1", "chat.resumable: true, chat.resumable: false"):
                (config / "features.local.yaml").write_text("version: 1\nswitches: {" + bad + "}")
                with self.subTest(bad=bad), self.assertRaises(ValueError):
                    rules_for("local", path)

    def test_rejects_ambiguous_or_unsafe_declarations(self):
        original = REGISTRY.read_text()
        cases = [
            ("version: 1", "version: 1\nversion: 1"),
            ("chat.resumable:", "chat.exec:"),
            ("category: semantic-search", "unknown: field"),
            ("validator: embedding", "validator: arbitrary"),
            ("validator: embedding", "validator: !!python/name:os.system"),
            ("default: false", "default: 'false'"),
            ("default: false", ""),
            ("CHAT_FILE_EMBEDDING_ENABLED", "CHAT_HISTORY_EMBEDDING_ENABLED"),
            ("requires: [chat.project-search]", "requires: [chat.absent]"),
            ("requires: [chat.project-search]", "requires: [chat.history-search]"),
            ("fixed_off: []", "fixed_off: [chat.project-search]"),
            ("peers: [connector]", "peers: [ambient]"),
        ]
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "features.yaml"
            for before, after in cases:
                with self.subTest(replacement=after), self.assertRaises(ValueError):
                    data = original.replace(before, after, 1)
                    if after == "requires: [chat.history-search]":
                        data = data.replace("requires: [chat.project-search]", "requires: [chat.file-search]")
                    path.write_text(data)
                    load_registry(path)

    def test_forward_dependencies_are_resolved_without_changing_display_order(self):
        rules = dict(reversed(list(rules_for("local").items())))
        rows = evaluate({"chat": {"CHAT_HISTORY_EMBEDDING_ENABLED": "1"}}, rules)
        self.assertEqual([row["id"] for row in rows], list(rules))
        history = next(row for row in rows if row["id"] == "chat.history-search")
        self.assertEqual(history["status"], "off")
        self.assertIn("CHAT_PROJECT_EMBEDDING_KEY", history["reason"])

    def test_local_policy_does_not_pin_production_or_override_live_observations(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        path = Path(tmp.name) / "features.yaml"
        path.write_text(REGISTRY.read_text())
        local, production = rules_for("local", path), rules_for("production", path)
        self.assertEqual(local.keys(), production.keys())
        self.assertTrue(local["chat.exec"]["explicit_only"])
        self.assertNotIn("explicit_only", production["chat.exec"])
        self.assertFalse(production["chat.exec"]["fixed"])
        values = {"CHAT_EXEC_ENABLED": "1", "CHAT_RESUMABLE_UPLOADS": "1"}
        before = values.copy()
        apply_switches("chat", values, {"CHAT_EXEC_ENABLED", "CHAT_RESUMABLE_UPLOADS", "CHAT_FILE_EMBEDDING_ENABLED"}, path=path)
        self.assertEqual(values, {"CHAT_EXEC_ENABLED": "0", "CHAT_RESUMABLE_UPLOADS": "1",
                                  "CHAT_FILE_EMBEDDING_ENABLED": "0"})
        for rules in (local, production):
            rows = evaluate({"chat": before}, rules)
            self.assertEqual(next(r["status"] for r in rows if r["id"] == "chat.exec"), "on")
        (path.parent / "config").mkdir()
        (path.parent / "config/features.local.yaml").write_text(
            "version: 1\nswitches: {chat.exec: true, ambient.exec: true, chat.resumable: true, chat.local-uploads: true}")
        for service, flag in (("chat", "CHAT_EXEC_ENABLED"), ("ambient", "AMBIENT_EXEC_ENABLED"),
                              ("chat", "CHAT_ALLOW_LOCAL_UPLOADS")):
            env = {flag: "0"}
            apply_switches(service, env, {flag}, path=path)
            self.assertEqual(env[flag], "1")

    def test_nas_report_runs_offline_without_dependencies_or_secret_output(self):
        self.assertEqual(check.nas_program(False), (check.HERE / "nas_status.py").read_text())
        # Import the actual stdin payload without invoking its NAS inventory entry point.
        services = {"chat": {"CHAT_EXEC_ENABLED": "1", "CHAT_PROJECT_EMBEDDING_KEY": "fixture-private"},
                    "ambient": {"AMBIENT_EXEC_ENABLED": "1"}, "connector": {}}
        program = ("__name__ = 'fixture'\n" + check.nas_program(True) +
                   f"\nprint(json.dumps(feature_report({services!r})))\n")
        result = subprocess.run([sys.executable, "-I", "-S", "-B", "-"], input=program,
                                capture_output=True, text=True, check=True)
        self.assertNotIn("fixture-private", result.stdout + result.stderr)
        report = json.loads(result.stdout)
        self.assertEqual(report, summarize(services, rules_for("production")))
        rows = {row["id"]: row for row in report["features"]}
        self.assertEqual(rows["memory.dream"]["status"], "unknown")
        self.assertFalse(rows["ambient.exec"]["fixed"])
