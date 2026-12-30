"""Exercise first-run settings and real env rendering without Docker or a VM."""

import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


HERE = Path(__file__).resolve().parent
ROLES = {"DREAM_CHAT_TOKEN", "DREAM_AMBIENT_TOKEN", "DREAM_CODE_TOKEN"}
SEED = "MODEL_SEED_MEMORY_FROM_CHAT"


def values(path):
    return dict(line.split("=", 1) for line in path.read_text().splitlines()
                if line and not line.startswith("#"))


class LocalDreamTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.state = self.root / "state"
        self.settings = self.state / "local.env"
        for project in ("chat", "memory", "ambient", "connector", "model-management"):
            (self.root / project).symlink_to(HERE.parents[1] / project, target_is_directory=True)
        # Isolate the registry from any private feature overrides in the checkout.
        platform = self.root / "platform-docs"
        (platform / "deploy").mkdir(parents=True)
        shutil.copy(HERE.parent / "features.yaml", platform)
        for name in ("credentials.py", "feature_registry.py", "feature_rules.py"):
            shutil.copy(HERE.parent / "deploy" / name, platform / "deploy")
        self.script = platform / "local-stack/fairy-stack.sh"
        self.script.parent.mkdir()
        (self.script.parent / "compose").symlink_to(HERE / "compose", target_is_directory=True)

    def render(self, *, reject=None):
        # Load only the function definitions; never dispatch a stack operation.
        prefix, marker, _ = (HERE / "fairy-stack.sh").read_text().partition('\naction=${1:-up}')
        self.assertTrue(marker)
        command = prefix + r'''
if [ "$(uname)" = Linux ]; then
  stat() { command stat -c %a "$3"; }  # macOS stat -f %Lp
fi
action=up executor= managed_switches=
chat_id=test model_id=test memory_id=test connector_id=test ambient_id=test
ensure_local_env
render_projects 1
with_local_settings bash -c 'test -z "${MODEL_SEED_MEMORY_FROM_CHAT-}${DREAM_CHAT_TOKEN-}"'
'''
        result = subprocess.run(["bash", "-c", command, self.script], capture_output=True, text=True, env={
            "PATH": os.environ["PATH"], "PYTHONPATH": os.environ.get("PYTHONPATH", ""),
            "FAIRY_WORKSPACE": str(self.root), "FAIRY_STACK_HOME": str(self.state),
            "DREAM_CHAT_TOKEN": "not-for-output", SEED: "1",
        })
        output = result.stdout + result.stderr
        for marker in ("not-for-output", "fixture-dev", "fixture-prod"):
            self.assertFalse(marker in output)
        for key, value in values(self.settings).items():
            if key.endswith("_TOKEN") and value:
                self.assertFalse(value in output, key)
        if reject:
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(reject, result.stderr)
            return
        self.assertEqual(result.returncode, 0)
        files = list((self.state / "env").glob("*.env"))
        self.assertEqual(len(files), 5)
        for file in [self.settings, *files]:
            self.assertEqual(file.stat().st_mode & 0o777, 0o600)
        return {file.stem: values(file) for file in files}

    def test_fresh_settings_only_distribute_each_token_to_its_consumer_and_memory(self):
        rendered = self.render()
        local = values(self.settings)
        self.assertEqual({key for key in local if key.endswith("_TOKEN")},
                         ROLES | {"MODEL_ADMIN_TOKEN", "FAIRY_INTEROP_TOKEN", "MODEL_SERVICE_TOKEN",
                                  "FAIRY_CHAT_CONNECTOR_TOKEN"})
        tokens = [local[key] for key in local if key.endswith("_TOKEN")]
        self.assertEqual(len(set(tokens)), len(tokens))
        for role in ROLES:
            self.assertTrue(len(local[role]) == 64 and local[role].isalnum())
        for project, env in rendered.items():
            expected = {"chat": {"DREAM_CHAT_TOKEN"}, "ambient": {"DREAM_AMBIENT_TOKEN"}, "memory": ROLES}
            allowed = expected.get(project, set())
            self.assertEqual(ROLES.intersection(env), allowed)
            self.assertNotIn(SEED, env)
            for role in ROLES:
                self.assertEqual(local[role] in env.values(), role in allowed)
        models = rendered["model-management"]
        self.assertNotIn("MODEL_DEFAULT_MEMORY_MODEL", models)
        self.assertFalse(models.get("OPENCODE_GO_API_KEY") or models.get("DEEPSEEK_API_KEY"))
        self.assertFalse(any(rendered["memory"].get(key) for key in ("DREAM_API_URL", "DREAM_API_KEY", "DREAM_MODEL")))
        self.assertTrue(rendered == self.render())

    def test_development_keys_only_reach_model_manager_and_never_rewrite_chat_defaults(self):
        source = self.root / ".env"
        source.touch(mode=0o600)
        source.write_text("deepseek_develop=fixture-dev\ndeepseek_production=fixture-prod\n")
        self.render()
        with self.settings.open("a") as settings:
            settings.write("MODEL_DEFAULT_PROVIDER=deepseek-official\nMODEL_DEFAULT_MODEL=deepseek-flash\n")
        rendered = self.render()
        for project, env in rendered.items():
            self.assertEqual("fixture-dev" in env.values(), project == "model-management")
            self.assertFalse("fixture-prod" in env.values())
        models = rendered["model-management"]
        self.assertNotIn(SEED, models)
        self.assertEqual(models["MODEL_DEFAULT_PROVIDER"], "deepseek-official")
        self.assertEqual(models["MODEL_DEFAULT_MODEL"], "deepseek-flash")

    def test_obsolete_dream_settings_never_distribute_embedding_credentials_to_memory(self):
        source = self.root / ".env"
        source.touch(mode=0o600)
        source.write_text("modelstudio_api_key_develop=fixture-dev\n")
        self.render()
        self.assertFalse("DREAM_EMBEDDING_" in self.settings.read_text())
        with self.settings.open("a") as settings:
            settings.write("DREAM_EMBEDDING_URL=https://example.test/v1/embeddings\n"
                           "DREAM_EMBEDDING_MODEL=obsolete\nDREAM_EMBEDDING_KEY=stale\n"
                           "CHAT_PROJECT_EMBEDDING_URL=https://example.test/chat\n")
        rendered = self.render()
        self.assertEqual(rendered["chat"]["CHAT_PROJECT_EMBEDDING_URL"], "https://example.test/chat")
        self.assertEqual(rendered["chat"]["CHAT_PROJECT_EMBEDDING_KEY"], "fixture-dev")
        for project, env in rendered.items():
            self.assertFalse(any(key.startswith("DREAM_EMBEDDING_") for key in env), project)
            self.assertEqual("fixture-dev" in env.values(), project == "chat")
            self.assertFalse("stale" in env.values(), project)

    def test_existing_settings_are_never_backfilled(self):
        self.render()
        original = self.settings.read_text().splitlines()
        for missing, error in [(ROLES, "Missing Dream role"),
                               ({"FAIRY_CHAT_CONNECTOR_TOKEN"}, "FAIRY_CHAT_CONNECTOR_TOKEN")]:
            before = "\n".join(line for line in original if line.partition("=")[0] not in missing)
            self.settings.write_text(before)
            self.render(reject=error)
            self.assertEqual(self.settings.read_text(), before)

    def test_existing_disabled_or_partial_install_is_not_enrolled(self):
        self.render()
        settings = values(self.settings)
        settings["MODEL_DEFAULT_MEMORY_MODEL"] = ""
        settings["DREAM_CHAT_TOKEN"] = ""
        settings.pop("DREAM_AMBIENT_TOKEN")
        settings["DREAM_CODE_TOKEN"] = "existing-code-only"
        before = "".join(f"{key}={value}\n" for key, value in settings.items())
        self.settings.write_text(before)
        rendered = self.render()
        self.assertTrue(self.settings.read_text() == before)
        self.assertFalse(rendered["chat"]["DREAM_CHAT_TOKEN"])
        self.assertFalse("DREAM_AMBIENT_TOKEN" in rendered["ambient"])
        self.assertTrue(rendered["memory"]["DREAM_CODE_TOKEN"] == settings["DREAM_CODE_TOKEN"])
        self.assertFalse(SEED in rendered["model-management"])

    def test_explicit_memory_override_including_empty_disables_seed(self):
        self.render()
        before = self.settings.read_text() + SEED + "=1\n"
        for target in ("", "other-model"):
            self.settings.write_text(before + f"MODEL_DEFAULT_MEMORY_MODEL={target}\n")
            models = self.render()["model-management"]
            self.assertFalse(SEED in models)
            self.assertEqual(models["MODEL_DEFAULT_MEMORY_MODEL"], target)
