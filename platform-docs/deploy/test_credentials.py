import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import credentials
from install_credentials import install


class CredentialTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.env = self.root / ".env"
        self.env.touch(mode=0o600)
        self.source = {key: "client~.test" for key in credentials.CLIENTS}
        for prefix in ("deepseek", "modelstudio_api_key", "opencodego"):
            self.source[prefix + "_develop"] = "dev-" + prefix
            self.source[prefix + "_production"] = "prod-" + prefix
        self.source["OUTLOOK_REDIRECT_URI"] = "http://localhost:8780/api/connectors/outlook/callback"
        self.env.write_text("".join(f"{k}={v}\n" for k, v in self.source.items()))

    def test_environment_selection(self):
        for environment, prefix in (("develop", "dev-"), ("production", "prod-")):
            models = credentials.project_values(self.source, "model-management", environment)
            self.assertEqual(models, {"DEEPSEEK_API_KEY": prefix + "deepseek", "OPENCODE_GO_API_KEY": prefix + "opencodego"})
            self.assertEqual(credentials.project_values(self.source, "chat", environment),
                             {"CHAT_PROJECT_EMBEDDING_KEY": prefix + "modelstudio_api_key"})
            clients = credentials.project_values(self.source, "connector", environment)
            for key in credentials.CLIENTS:
                self.assertEqual(clients[key], self.source[key])
            origin = "http://localhost:8780" if environment == "develop" else "https://fairy.ibobby.app"
            for route in ("outlook", "gmail", "google-chat"):
                self.assertEqual(clients[route.upper().replace("-", "_") + "_REDIRECT_URI"],
                                 origin + "/api/connectors/" + route + "/callback")

    def test_local_compose_projects(self):
        state = self.root / "state"
        (state / "env").mkdir(parents=True)
        local = state / "local.env"
        local.touch(mode=0o600)
        local.write_text("OUTLOOK_CLIENT_SECRET=stale\nCONNECTOR_ENCRYPTION_KEY=stable\nFAIRY_INTEROP_TOKEN=service\n"
                         "DEEPSEEK_API_KEY=stale\nMODEL_ADMIN_TOKEN=admin\nMODEL_SERVICE_TOKEN=report\n"
                         "CHAT_PROJECT_EMBEDDING_URL=https://example.test/embedding\n")
        for project, template, assignment in [
            ("connector", "connector/compose.nas.yaml", "CONNECTOR_IMAGE=fixture"),
            ("model-management", "model-management/compose.yaml", "MODEL_RELEASE=test"),
            ("ambient", "ambient/compose.nas.yaml", "AMBIENT_IMAGE=fixture"),
            ("chat", "chat/services/chat/compose.yaml", "CHAT_EXEC_ENABLED=0"),
        ]:
            compose = credentials.ROOT / template
            with patch.object(credentials, "ROOT", self.root):
                credentials.render_local(state, project, [assignment], [compose])
            path = state / "env" / (project + ".env")
            values = credentials.read_env(path)
            self.assertNotIn("stale", values.values())
            self.assertEqual("GOOGLE_CLIENT_SECRET" in values, project == "connector")
            self.assertEqual("DEEPSEEK_API_KEY" in values, project == "model-management")
            self.assertEqual("CHAT_PROJECT_EMBEDDING_KEY" in values, project == "chat")
            result = subprocess.run(["docker-compose", "--env-file", path, "-f", compose, "config", "--format", "json"],
                                    env={"PATH": os.environ["PATH"]}, capture_output=True, check=True)
            actual = json.loads(result.stdout)["services"][project]["environment"]
            if project == "chat":
                self.assertEqual(actual["CHAT_PROJECT_EMBEDDING_URL"], "https://example.test/embedding")
            if project == "connector":
                self.assertEqual(actual["OUTLOOK_CLIENT_SECRET"], "client~.test")
                self.assertEqual(actual["CONNECTOR_ENCRYPTION_KEY"], "stable")

    def test_standalone_memory_ignores_workspace_credentials(self):
        state = self.root / "state"
        (state / "env").mkdir(parents=True)
        local = state / "local.env"
        local.touch(mode=0o600)
        local.write_text("DREAM_CHAT_TOKEN=chat\nDREAM_CODE_TOKEN=code\n"
                         "DREAM_EMBEDDING_URL=https://example.test/obsolete\nDREAM_EMBEDDING_KEY=stale\n")
        self.env.write_text("not an assignment\n")  # Memory has no reason to parse this file.
        compose = credentials.ROOT / "memory/services/memory/compose.yaml"
        with patch.object(credentials, "ROOT", self.root):
            path = credentials.render_local(state, "memory", [], [compose])
        self.assertEqual(credentials.read_env(path), {"DREAM_CHAT_TOKEN": "chat", "DREAM_CODE_TOKEN": "code"})

    @patch("os.geteuid", return_value=0)
    def test_sync_preserves_private_settings_and_backup(self, uid):
        # Exercise writes only in the private fixture, also on non-root CI runners.
        real_lstat = Path.lstat
        def root_owned(path):
            info = list(real_lstat(path))
            info[4] = 0
            return os.stat_result(info)
        owner = patch.object(Path, "lstat", root_owned)
        owner.start()
        self.addCleanup(owner.stop)
        original = "# retained\nCONNECTOR_ENCRYPTION_KEY=stable\nexport GOOGLE_CLIENT_SECRET=old"
        self.env.write_text(original)
        update = credentials.project_values(self.source, "connector", "production")
        self.assertEqual(install(self.root, update, False), "would update")
        self.assertEqual(self.env.read_text(), original)
        self.assertEqual(install(self.root, update, True), "updated")
        self.assertEqual(install(self.root, update, True), "unchanged")
        self.assertEqual((self.root / ".env.before-credentials").read_text(), original)
        self.assertEqual(credentials.read_env(self.env), {"CONNECTOR_ENCRYPTION_KEY": "stable", **update})
        self.env.chmod(0o644)
        with self.assertRaises(ValueError):
            install(self.root, update, True)

    def test_sync_refuses_operator_owned_project_or_env_even_with_sudo(self):
        original = self.env.read_bytes()
        real_lstat = Path.lstat
        for operator_owned in (self.root, self.env):
            def ownership(path):
                info = list(real_lstat(path))
                info[4] = 1026 if path == operator_owned else 0
                return os.stat_result(info)
            with patch.dict(os.environ, SUDO_UID="1026"), patch("os.geteuid", return_value=0), patch.object(
                    Path, "lstat", ownership), self.assertRaisesRegex(ValueError, "root-owned"):
                install(self.root, {"KEY": "value"}, True)
        with patch("os.geteuid", return_value=1026), self.assertRaisesRegex(ValueError, "Root"):
            install(self.root, {"KEY": "value"}, False)
        self.assertEqual(self.env.read_bytes(), original)
        self.assertFalse((self.root / ".env.before-credentials").exists())

    def test_incomplete_or_unsafe_input(self):
        for bad in ("", "bad\nINJECT=x", "$(cmd)"):
            with self.assertRaises(ValueError):
                credentials.project_values({**self.source, "GOOGLE_CLIENT_SECRET": bad}, "connector", "develop")
        self.env.write_text("KEY=one\nKEY=two\n")
        with self.assertRaises(ValueError):
            credentials.read_env(self.env)

    def test_ssh_arguments_exclude_credentials(self):
        result = subprocess.CompletedProcess([], 0, "would update\n")
        with patch.object(credentials, "ROOT", self.root), patch.object(credentials.sys, "argv",
                ["credentials.py", "sync", "model-management", "--nas", "fixture"]), patch(
                "credentials.subprocess.run", return_value=result) as run, patch("builtins.print"):
            credentials.main()
        self.assertNotIn("prod-deepseek", str(run.call_args.args))
        body = json.loads(run.call_args.kwargs["input"])
        self.assertFalse(body["apply"])
        self.assertEqual(body["values"], {"DEEPSEEK_API_KEY": "prod-deepseek", "OPENCODE_GO_API_KEY": "prod-opencodego"})
