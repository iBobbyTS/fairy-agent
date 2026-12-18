"""Black-box checks for the optional Local Code gateway lifecycle."""
import json
import os
from pathlib import Path
import secrets
import shlex
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().with_name("local_gateway.py")
GATEWAY_URL = "http://host.lima.internal:8790"


class LocalGatewayCliTests(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.root = Path(work.name).resolve()
        self.state = self.root / "state"
        self.state.mkdir(mode=0o700)
        self.settings_file = self.state / "local.env"
        self.device_file = self.state / "code-devices.json"
        self.key_file = self.state / "bridge.key"
        self.key_file.write_text("a" * 64)
        self.key_file.chmod(0o600)
        self.device_payload = json.dumps([{
            "id": "synthetic", "label": "Synthetic", "port": 39391,
            "keyFile": str(self.key_file),
        }])
        self.device_file.write_text(self.device_payload)
        self.device_file.chmod(0o600)
        self.workspace = self.root / "workspace"
        gateway = self.workspace / "web-frontend/services/gateway"
        (gateway / "src").mkdir(parents=True)
        (gateway / "local-code.mjs").write_text("// isolated fixture\n")
        (gateway / "src/code-delegations.ts").write_text("// isolated fixture\n")
        self.token = secrets.token_urlsafe(36)
        self.unrelated = secrets.token_hex(24)
        binary = self.root / "bin"
        binary.mkdir()
        self.node_called = self.root / "node-called"
        self.node_args = self.root / "node-args"
        node = binary / "node"
        node.write_text("#!/bin/sh\n: > " + shlex.quote(str(self.node_called)) +
                        "\necho \"$@\" > " + shlex.quote(str(self.node_args)) + "\nexit 97\n")
        node.chmod(0o700)
        self.path = str(binary) + os.pathsep + "/usr/bin:/bin"

    def write_settings(self, *, url=GATEWAY_URL, token="present", mode=0o600):
        lines = ["UNRELATED_SETTING=synthetic"]
        if url is not None:
            lines.append("FAIRY_CODE_URL=" + url)
        if token == "present":
            lines.append("FAIRY_CODE_TOKEN=" + self.token)
        elif token is not None:
            lines.append("FAIRY_CODE_TOKEN=" + token)
        self.settings_file.write_text("\n".join(lines) + "\n")
        self.settings_file.chmod(mode)

    def run_cli(self, action):
        environment = {
            "PATH": self.path, "HOME": str(self.root), "TMPDIR": str(self.root),
            "LANG": "C.UTF-8", "UNRELATED_PRIVATE_VALUE": self.unrelated,
        }
        return subprocess.run([sys.executable, "-B", str(SCRIPT), action,
                               str(self.state), str(self.workspace)],
                              cwd=self.workspace, env=environment, capture_output=True,
                              text=True, timeout=15)

    def assert_not_leaked(self, result, node_was_called=False):
        output = result.stdout + result.stderr
        self.assertNotIn(self.token, output)
        self.assertNotIn(self.unrelated, output)
        for path in self.root.rglob("*"):
            if path == self.settings_file or path.is_symlink() or not path.is_file():
                continue
            contents = path.read_bytes()
            self.assertNotIn(self.token.encode(), contents,
                             "The CLI wrote the private token to " + str(path))
            self.assertNotIn(self.unrelated.encode(), contents,
                             "The CLI wrote an unrelated private value to " + str(path))
        self.assertEqual(self.node_called.exists(), node_was_called)

    def test_unconfigured_or_other_gateway_is_not_started(self):
        cases = {
            "missing URL": None,
            "empty URL": "",
            "another host": "http://127.0.0.1:8790",
            "another gateway": "https://gateway.invalid",
            "non-exact URL": GATEWAY_URL + "/",
        }
        for name, url in cases.items():
            with self.subTest(name):
                self.write_settings(url=url)
                up = self.run_cli("up")
                self.assertEqual(up.returncode, 0, up.stderr)
                self.assert_not_leaked(up)
                self.assertEqual(self.run_cli("status").returncode, 0)
                self.assertFalse(self.node_called.exists())
                down = self.run_cli("down")
                self.assertEqual(down.returncode, 0)
                self.assert_not_leaked(down)
                self.assertFalse(self.node_called.exists())

    def test_incomplete_or_unsafe_configuration_is_rejected(self):
        cases = [
            ("missing token", lambda: self.write_settings(token=None)),
            ("empty token", lambda: self.write_settings(token="")),
            ("missing devices", lambda: self.device_file.unlink()),
            ("world-readable devices", lambda: self.device_file.chmod(0o644)),
            ("unsafe settings file", lambda: self.write_settings(mode=0o644)),
        ]
        for name, arrange in cases:
            with self.subTest(name):
                self.write_settings()
                self.device_file.write_text(self.device_payload)
                self.device_file.chmod(0o600)
                arrange()
                up = self.run_cli("up")
                self.assertNotEqual(up.returncode, 0, "Incomplete configuration started the gateway")
                self.assert_not_leaked(up)
                status = self.run_cli("status")
                self.assertNotEqual(status.returncode, 0)
                self.assert_not_leaked(status)
                down = self.run_cli("down")
                self.assertEqual(down.returncode, 0)
                self.assertFalse(self.node_called.exists())

    def test_validation_failure_does_not_expose_token(self):
        self.write_settings()
        result = self.run_cli("up")
        self.assertNotEqual(result.returncode, 0)
        self.assertTrue(self.node_called.exists())
        self.assert_not_leaked(result, node_was_called=True)
        self.assertNotIn(self.token, self.node_args.read_text())


if __name__ == "__main__":
    unittest.main()
