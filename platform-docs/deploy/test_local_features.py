import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import feature_status
from feature_registry import rules_for
from feature_rules import evaluate

REGISTRY = rules_for("local")


def by_id(services):
    return {row["id"]: row for row in evaluate(services, REGISTRY)}


class LocalFeatureTests(unittest.TestCase):
    def test_unique_features_and_absent_stack(self):
        rows = by_id({})
        self.assertEqual(len(rows), len(REGISTRY))
        self.assertEqual({row["status"] for row in rows.values()}, {"unknown"})
        for feature in REGISTRY.values():
            for dependency in feature["requires"]:
                self.assertIn(dependency, rows)

    def test_embedding_flags_need_a_provider(self):
        chat = {"CHAT_FILE_EMBEDDING_ENABLED": "1", "CHAT_HISTORY_EMBEDDING_ENABLED": "true",
                "CHAT_PROJECT_EMBEDDING_KEY": "private-example"}
        for endpoint in ("", "http://example.test", "https://user:private-example@example.test"):
            chat["CHAT_PROJECT_EMBEDDING_URL"] = endpoint
            rows = by_id({"chat": chat})
            self.assertEqual(rows["chat.file-search"]["status"], "off")
            self.assertIn("chat.project-search", rows["chat.file-search"]["reason"])
            self.assertNotIn("private-example", json.dumps(rows))
        chat["CHAT_PROJECT_EMBEDDING_URL"] = "https://example.test/embed"
        rows = by_id({"chat": chat})
        self.assertEqual(rows["chat.project-search"]["status"], "on")
        self.assertEqual(rows["chat.file-search"]["status"], "on")
        self.assertEqual(rows["chat.history-search"]["status"], "off")

    def test_cross_service_configuration(self):
        chat = {"FAIRY_CONNECTOR_URL": "http://connector", "FAIRY_CHAT_CONNECTOR_TOKEN": "shared",
                "CHAT_DOCUMENT_SOCKET": "/documents.sock", "CHAT_SANDBOX_SOCKET": "/python.sock"}
        services = {"chat": chat, "sandbox": {}, "connector": {"FAIRY_CHAT_CONNECTOR_TOKEN": "other"},
                    "memory": {"DREAM_CODE_TOKEN": "client"}}
        rows = by_id(services)
        self.assertEqual(rows["chat.documents"]["status"], "unknown")
        self.assertEqual(rows["chat.sandbox"]["status"], "on")
        self.assertEqual(rows["chat.connector"]["status"], "off")
        self.assertEqual(rows["memory.dream"]["status"], "on")
        services["connector"]["FAIRY_CHAT_CONNECTOR_TOKEN"] = "shared"
        self.assertEqual(by_id(services)["chat.connector"]["status"], "on")

    def test_live_selects_multiple_projects_but_not_unrelated_containers(self):
        def container(project, service):
            labels = {"com.docker.compose.project": project, "com.docker.compose.service": service}
            return {"Config": {"Labels": labels, "Env": ["TOKEN=private=example"]}, "State": {"Status": "running"}}
        listing = "a agent-chat\nb fairy-memory\nc another-project\n"
        data = [container("agent-chat", "chat"), container("fairy-memory", "memory")]
        with patch.object(feature_status, "docker", side_effect=[listing, json.dumps(data)]) as run:
            services = feature_status.live("fixture")
        self.assertEqual(set(services), {"chat", "memory"})
        self.assertEqual(run.call_args_list[0].args.count("--filter"), 1)
        run.assert_called_with("fixture", "inspect", "--type", "container", "a", "b")

    def test_planned_uses_real_compose_without_overwriting_settings(self):
        platform = Path(__file__).resolve().parents[1]
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for project in ("chat", "memory", "connector", "ambient", "model-management"):
                (root / project).symlink_to(platform.parent / project, target_is_directory=True)
            # Use an isolated operator checkout, never the developer's private overrides.
            fixture = root / "platform-docs"
            (fixture / "config").mkdir(parents=True)
            shutil.copy(platform / "features.yaml", fixture)
            shutil.copytree(platform / "local-stack", fixture / "local-stack")
            (fixture / "deploy").mkdir()
            for name in ("credentials.py", "feature_status.py", "feature_rules.py", "feature_registry.py"):
                shutil.copy(platform / "deploy" / name, fixture / "deploy")
            (fixture / "config/features.local.yaml").write_text(
                "version: 1\nswitches: {chat.history-search: true, chat.resumable: false}\n")
            (fixture / "config/features.production.yaml").write_text("invalid production file")
            state = root / ".fairy-stack"
            (state / "env").mkdir(parents=True)
            generated = state / "env/chat.env"
            generated.write_text("preserve")
            source = root / ".env"
            source.touch(mode=0o600)
            source.write_text("modelstudio_api_key_develop=not-for-output\n")
            local = state / "local.env"
            local.touch(mode=0o600)
            settings = ("MODEL_ADMIN_TOKEN=admin\nFAIRY_INTEROP_TOKEN=interop\nDREAM_CODE_TOKEN=code\n"
                        "MODEL_SERVICE_TOKEN=model\nFAIRY_CHAT_CONNECTOR_TOKEN=bridge\nCONNECTOR_ENCRYPTION_KEY=key\n"
                        "CHAT_EXEC_ENABLED=1\nCHAT_ALLOW_LOCAL_UPLOADS=1\nCHAT_RESUMABLE_UPLOADS=1\n"
                        "CHAT_HISTORY_EMBEDDING_ENABLED=0\nCHAT_PROJECT_EMBEDDING_URL=https://example.test/embed\n")
            local.write_text(settings)
            result = subprocess.run([fixture / "local-stack/fairy-stack.sh", "features", "--planned", "--json"],
                                    capture_output=True, text=True, check=True,
                                    env={"PATH": os.environ["PATH"], "HOME": os.environ["HOME"],
                                         "FAIRY_WORKSPACE": directory, "CHAT_EXEC_ENABLED": "1",
                                         "CHAT_RESUMABLE_UPLOADS": "1", "CHAT_HISTORY_EMBEDDING_ENABLED": "0"})
            self.assertNotIn("not-for-output", result.stdout + result.stderr)
            data = json.loads(result.stdout)
            self.assertEqual(data["source"], "planned")
            self.assertEqual(data["counts"]["unknown"], 0)
            self.assertEqual(sum(data["counts"].values()), len(REGISTRY))
            enabled = {row["id"] for row in data["features"] if row["status"] == "on"}
            self.assertEqual(enabled, {"chat.project-search", "chat.history-search",
                                       "chat.sandbox", "chat.documents", "chat.connector", "memory.dream"})
            self.assertEqual(local.read_text(), settings)
            self.assertEqual(generated.read_text(), "preserve")
            self.assertEqual(set(state.iterdir()), {local, state / "env"})
            (fixture / "config/features.local.yaml").write_text(
                "version: 1\nswitches: {chat.resumable: true, chat.local-uploads: true, ambient.exec: true}\n")
            result = subprocess.run([fixture / "local-stack/fairy-stack.sh", "features", "--planned", "--json"],
                                    capture_output=True, text=True, check=True, env={
                                        "PATH": os.environ["PATH"], "HOME": os.environ["HOME"],
                                        "FAIRY_WORKSPACE": directory, "CHAT_ALLOW_LOCAL_UPLOADS": "0"})
            enabled = {row["id"] for row in json.loads(result.stdout)["features"] if row["status"] == "on"}
            self.assertTrue({"chat.resumable", "chat.local-uploads", "ambient.exec"} <= enabled)
            self.assertNotIn("chat.exec", enabled)
            self.assertNotIn("not-for-output", result.stdout + result.stderr)
