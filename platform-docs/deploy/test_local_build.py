"""Isolated local-stack tests. No Git writes, real npm installs, VM or services."""
import fnmatch
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import local_build


class LocalBuildTests(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.root = Path(work.name).resolve() / "checkout"
        self.root.mkdir()

    def test_component_paths_and_shared_inputs(self):
        files = ["chat/start", "connector/start", "packages/ui/colors.css",
                 "packages/ui/layout.svelte", "packages/contracts/chat.ts",
                 "packages/contracts/document-merge.ts", "memory/services/memory/memory.py"]
        for name in files:
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("initial")

        def git(args, cwd):
            self.assertEqual(cwd, self.root)
            self.assertEqual(args[:7], ["git", "ls-files", "-z", "--cached", "--others",
                                        "--exclude-standard", "--"])
            return b"".join(os.fsencode(name) + b"\0" for name in files if any(
                name.startswith(p) if p.endswith("/") else fnmatch.fnmatchcase(name, p)
                for p in args[7:]))

        def snapshot():
            return {name: local_build.source_id(self.root, name)
                    for name in ("chat", "web-frontend", "memory", "connector")}

        with patch.object(subprocess, "check_output", side_effect=git):
            before = snapshot()
            for name, affected in zip(files, [{"chat"}, {"connector"}, {"chat", "web-frontend"},
                                              {"chat", "web-frontend"}, {"chat", "web-frontend"},
                                              {"chat", "web-frontend"}, {"memory"}]):
                (self.root / name).write_text("updated")
                after = snapshot()
                self.assertEqual({key for key in before if before[key] != after[key]}, affected)
                before = after
            path = self.root / "chat/start"
            path.chmod(0o755)
            self.assertNotEqual(snapshot()["chat"], before["chat"])
            path.unlink()
            deleted = snapshot()
            self.assertNotEqual(deleted["chat"], before["chat"])
            files.append("chat/new\nfile")
            (self.root / files[-1]).write_text("updated")
            self.assertNotEqual(snapshot()["chat"], before["chat"])
            self.assertNotEqual(snapshot()["chat"], deleted["chat"])

    def test_dependency_stamps_and_failed_reinstall(self):
        built = self.root / "portal.built"
        lock = self.root / "package-lock.json"
        lock.write_text('{"packages":{"node_modules/lib":{},"node_modules/extra":{"optional":true}}}')
        (self.root / "package.json").write_text('{"workspaces":["app"]}')
        (self.root / "app").mkdir()
        app = self.root / "app/package.json"
        app.write_text("{}")
        module = self.root / "node_modules/lib/package.json"
        module.parent.mkdir(parents=True)
        module.touch()
        with patch.object(subprocess, "run", side_effect=lambda *a, **kw: module.touch()) as ci:
            local_build.ensure_deps(self.root, b"v24", built)
            ci.assert_called_once_with(["npm", "ci", "--include=dev"], cwd=self.root, check=True)
            built.touch()
            local_build.ensure_deps(self.root, b"v24", built)
            self.assertTrue(built.exists())
            module.unlink()
            local_build.ensure_deps(self.root, b"v24", built)
            self.assertFalse(built.exists())
            lock.write_text(lock.read_text() + "\n")
            local_build.ensure_deps(self.root, b"v24", built)
            app.write_text('{"version":"2"}')
            local_build.ensure_deps(self.root, b"v24", built)
            local_build.ensure_deps(self.root, b"v26", built)
            self.assertEqual(ci.call_count, 5)
            ci.side_effect = subprocess.CalledProcessError(1, "npm")
            with self.assertRaises(subprocess.CalledProcessError):
                local_build.ensure_deps(self.root, b"v27", built)
            self.assertFalse((self.root / "node_modules/.fairy-deps").exists())


# Run the real shell dispatcher and helper against a private fixture. Every VM,
# network, npm, and process-control operation is replaced before sourcing the script.
MOCKS = r"""
python3() {
  case "$2" in
    */local_build.py) "$PYTHON" "$@" ;;
    */feature_status.py) echo preview ;;
    */credentials.py)
      if [ "$5" = memory ]; then
        grep '^DREAM_' "$4/local.env" > "$4/env/memory.env"
      fi ;;
    *) return 0 ;;
  esac
}
kill() {
  if [ "$1" = -0 ]; then [ -e "$HOME/alive" ]; return; fi
  echo "signal $*"; rm -f "$HOME/alive"
}
ps() { echo " ${GROUP_ID:-$3} node ${COMMAND:-node_modules/wrangler/bin/wrangler.js} dev --config wrangler.portal-local.jsonc --local"; }
lsof() { [ "$1" = -a ] || return 1; echo "n${OWNER:-$HOME/web-frontend}"; }
nohup() { :; }
curl() { :; }
colima() { echo '{"name":"fairy","status":"Running"}'; }
docker() {
  case "$3" in
    info) echo 4 ;;
    image) echo existing ;;
    build) echo "image build: ${*:4}" ;;
    compose)
      [ -z "${MODEL_ADMIN_TOKEN-}${FAIRY_INTEROP_TOKEN-}" ] || return 1
      if [ "$5" = "$HOME/memory" ]; then echo "memory compose: ${*:12}"; fi ;;
  esac
}
column() { cat; }
stat() { echo 600; }
source "$0" "$@"
"""


class StackTests(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.root = Path(work.name).resolve() / "checkout"
        self.root.mkdir()
        self.state = self.root / ".fairy-stack"
        self.state.mkdir()
        self.web = self.root / "web-frontend"
        self.vars = self.web / ".dev.vars"
        self.script = Path(__file__).resolve().parents[1] / "local-stack/fairy-stack.sh"
        self.secrets = {"private-shadow", "private-sentinel"}
        for project in ("chat", "model-management", "model-management/web", "web-frontend"):
            directory = self.root / project
            directory.mkdir()
            (directory / "package.json").write_text("{}")
            (directory / "package-lock.json").write_text('{"packages":{"":{}}}')
        self.stub("git", '[ "$1" != ls-files ] || printf "%spackage-lock.json\\0" "$7"')
        self.stub("node", 'if [ "$1" = --version ]; then echo v24; else echo "$*"; fi')
        self.stub("npm", r"""
echo "npm $*"
if [ "$1" = ci ]; then mkdir -p node_modules; fi
if [ "$2" = build:portal ]; then
  mkdir -p .portal-build/__portal apps/web/.portal-shell
  echo js >.portal-build/__portal/chat.js
  echo js >.portal-build/__portal/model-settings.js
  echo js >apps/web/.portal-shell/portal.mjs
fi""")

    def stub(self, name, script):
        target = self.root / name
        target.write_text("#!/bin/bash\n" + script + "\n")
        target.chmod(0o700)

    def settings(self, admin="private-admin", interop="private-interop"):
        path = self.state / "local.env"
        self.secrets.update((admin, interop, "private-token", "private-dream", "private-model", "private-key"))
        path.touch(mode=0o600)
        path.write_text(f"MODEL_ADMIN_TOKEN={admin}\nFAIRY_INTEROP_TOKEN={interop}\n"
                        "FAIRY_CHAT_CONNECTOR_TOKEN=private-token\nDREAM_CHAT_TOKEN=private-dream\n"
                        "MODEL_SERVICE_TOKEN=private-model\nCONNECTOR_ENCRYPTION_KEY=private-key\n")

    def stack(self, *args, success=True, **extra):
        env = {"HOME": str(self.root), "FAIRY_WORKSPACE": str(self.root),
               "TMPDIR": str(self.root), "PYTHON": sys.executable,
               "PATH": f"{self.root}:/usr/bin:/bin", "MODEL_ADMIN_TOKEN": "private-shadow",
               "FAIRY_INTEROP_TOKEN": "private-shadow", **extra}
        proc = subprocess.run(["/bin/bash", "-c", MOCKS, self.script, *args], cwd=self.root,
                              env=env, capture_output=True, text=True, timeout=20)
        output = proc.stdout + proc.stderr
        self.assertFalse(any(secret in output for secret in self.secrets), "Stack printed a credential")
        self.assertEqual(proc.returncode == 0, success, output)
        return output

    def test_parent_state_and_preview_have_no_side_effects(self):
        previous = self.root.parent / ".fairy-stack"
        previous.mkdir()
        (previous / "local.env").touch(mode=0o600)
        (previous / "local.env").write_text("private-sentinel")
        result = self.stack("up", success=False)
        self.assertIn("FAIRY_STACK_HOME", result)
        self.assertNotIn("tools/shared.mjs", result)
        self.assertEqual(self.stack("features", "--planned").strip(), "preview")
        self.assertEqual(list(self.state.iterdir()), [])
        self.assertEqual((previous / "local.env").read_text(), "private-sentinel")
        self.state = previous
        self.settings()
        result = self.stack("up", FAIRY_STACK_HOME=str(previous))
        self.assertIn("Starting Portal", result)
        self.assertFalse((self.root / ".fairy-stack/local.env").exists())

    def test_explicitly_disabled_dream_stops_only_memory_and_keeps_volumes(self):
        self.settings()
        settings = self.state / "local.env"
        disabled = settings.read_text().replace("private-dream", "") + "DREAM_AMBIENT_TOKEN=\nDREAM_CODE_TOKEN=\n"
        settings.write_text(disabled)
        result = self.stack("up")
        self.assertEqual(settings.read_text(), disabled)
        self.assertIn("memory compose: down\n", result)
        self.assertNotIn("Starting memory", result)
        self.assertIn("Starting chat", result)
        self.assertIn("Starting Portal", result)

    def test_chat_and_ambient_build_from_same_checkout(self):
        self.settings()
        output = self.stack("build")
        commands = [line for line in output.splitlines() if line.startswith("image build:")]
        chat = [line for line in commands if "fairy-local/chat" in line]
        self.assertEqual(len(chat), 3)
        self.assertEqual({line.split("--target ")[1] for line in chat},
                         {f"{target} {self.root}/chat" for target in ("chat", "sandbox", "documents")})
        ambient, = [line for line in commands if "fairy-local/ambient:" in line]
        self.assertTrue(ambient.endswith(f"--build-context chat={self.root}/chat {self.root}/ambient"))

    def test_foreign_pid_does_not_receive_signals(self):
        self.settings()
        (self.state / "portal.pid").write_text("777")
        (self.root / "alive").touch()
        for options in ({"OWNER": "/other/checkout"}, {"COMMAND": "other.js"}, {"GROUP_ID": "987"}):
            result = self.stack("restart", success=False, **options)
            self.assertIn("Unverified Portal", result)
            self.assertNotIn("signal", result)
            self.assertFalse(self.vars.exists())

    def test_reuse_missing_assets_modules_and_token_rotation(self):
        self.settings()
        result = self.stack("up")
        self.assertLess(result.index("tools/shared.mjs sync"), result.index("npm ci"))
        self.assertEqual(result.count("npm ci"), 4)
        self.assertIn("http://127.0.0.1:8782/health", result)
        self.assertIn("memory compose: up --detach --no-build --wait", result)
        self.assertEqual(stat.S_IMODE(self.vars.stat().st_mode), 0o600)
        self.assertEqual(self.vars.read_text(),
                         "MODEL_ADMIN_TOKEN=private-admin\nFAIRY_INTEROP_TOKEN=private-interop\n")
        (self.root / "alive").touch()
        result = self.stack("up")
        self.assertIn("already running", result)
        self.assertNotIn("npm", result)
        for admin, interop in [("private-new", "private-interop"), ("private-new", "private-second")]:
            self.settings(admin, interop)
            pid = (self.state / "portal.pid").read_text().strip()
            result = self.stack("up")
            self.assertIn("signal -- -" + pid, result)
            self.assertIn("Starting Portal", result)
            self.assertNotIn("npm", result)
            self.assertEqual(self.vars.read_text(), f"MODEL_ADMIN_TOKEN={admin}\nFAIRY_INTEROP_TOKEN={interop}\n")
            self.assertNotIn("private-", (self.state / "portal.built").read_text())
            (self.root / "alive").touch()
        (self.web / ".portal-build/__portal/chat.js").unlink()
        self.assertIn("Building Portal bundles", self.stack("up"))
        shutil.rmtree(self.web / "node_modules")
        result = self.stack("up")
        self.assertEqual(result.count("npm ci"), 1)
        self.assertIn("Building Portal bundles", result)
