import argparse
import json
import os
import subprocess
import unittest
from unittest.mock import patch

import check
import feature_rules
import nas_status as nas


class CheckTests(unittest.TestCase):
    def test_candidates_share_one_commit_but_only_their_own_build_inputs(self):
        real_capture = check.capture
        for repo, dirty, expected in [("web-frontend", "chat", []),
                                      ("web-frontend", "packages/contracts/document-merge.ts", ["web-frontend"]),
                                      ("chat", "packages/contracts/document-merge.ts", ["chat"]),
                                      ("web-frontend", "packages/ui/colors.css", ["web-frontend"]),
                                      ("ambient", "chat", ["chat"]),
                                      ("ambient", "tools/shared.mjs", ["chat"]),
                                      ("connector", "packages/ui/colors.css", [])]:
            with self.subTest(repo=repo, dirty=dirty):
                args = argparse.Namespace(repo=[repo], chat_bundle=None)
                def capture(*cmd):
                    if cmd[:2] == ("git", "rev-parse"):
                        return f"{check.ROOT}\ncommit"
                    if cmd[:2] == ("git", "status"):
                        return " M dirty" if dirty in cmd[cmd.index("--") + 1:] else ""
                    self.assertNotEqual(cmd[0], "git")
                    return real_capture(*cmd)
                with patch.object(check, "capture", side_effect=capture) as run, patch("builtins.print"):
                    errors = check.check_sources(args)
                self.assertEqual(errors, ["uncommitted candidate: " + name for name in expected])
                self.assertEqual(sum(c.args[:2] == ("git", "rev-parse") for c in run.call_args_list), 1)
                self.assertEqual(args.source_commit, "commit")

    def test_code_delegation_requires_a_dedicated_token_on_both_clients(self):
        services = {name: {"FAIRY_CODE_URL": "https://code.test", "FAIRY_INTEROP_TOKEN": "shared"}
                    for name in ("chat", "ambient")}
        self.assertEqual(feature_rules.code(services), "缺少 FAIRY_CODE_TOKEN")
        for name in services:
            services[name]["FAIRY_CODE_TOKEN"] = "dedicated"
        self.assertEqual(feature_rules.code(services), "")
        for name in services:
            for missing in (None, "", "   "):
                with patch.dict(services[name], FAIRY_CODE_TOKEN=missing):
                    self.assertEqual(feature_rules.code(services), "缺少 FAIRY_CODE_TOKEN")

    def test_latest_deployment_not_list_order_and_no_split_traffic(self):
        old = {"created_on": "2026-12-01", "versions": [{"version_id": "a", "percentage": 100}]}
        new = {"created_on": "2026-12-15", "versions": [{"version_id": "b", "percentage": 100}]}
        self.assertEqual(check.active_version([new, old]), "b")
        self.assertEqual(check.active_version([old, new]), "b")
        new["versions"][0]["percentage"] = 99
        with self.assertRaises(ValueError):
            check.active_version([old, new])

    def test_missing_local_binding_or_secret_is_not_success(self):
        config = {"vpc_services": [], "vars": {"APP_HOST": "test", "DSH_DEVICE_HOST": "code", "DSH_FORWARD_HOST": "fwd"}}
        errors = check.binding_errors(config, [{"type": "secret_text", "name": "MODEL_ADMIN_TOKEN"}])
        self.assertIn("VPC binding missing or changed: NAS_CONNECTOR", errors)
        self.assertIn("Worker secret missing: FAIRY_INTEROP_TOKEN", errors)
        self.assertNotIn("Worker secret missing: MODEL_ADMIN_TOKEN", errors)

    def test_drift_does_not_print_credentials(self):
        spec = {"image": "a", "networks": {"peer": {"aliases": ["fairy-chat"]}},
                "environment": {"FAIRY_INTEROP_TOKEN": "do-not-print"}, "ulimits": {"nproc": 112},
                "volumes": [{"type": "volume", "source": "model", "target": "/config", "read_only": True}]}
        live = {"Config": {"Env": ["FAIRY_INTEROP_TOKEN=do-not-print"], "Image": "a"},
                "NetworkSettings": {"Networks": {"private": {"Aliases": ["fairy-chat"]}}},
                "HostConfig": {"Ulimits": [{"Name": "nproc", "Soft": 112}]},
                "Mounts": [{"Destination": "/config", "Type": "volume", "Name": "models", "RW": False}]}
        def diff():
            return nas.differences(spec, live, {"peer": {"name": "private"}}, {"model": {"name": "models"}})
        self.assertFalse(diff())
        live["Config"]["Env"] = []
        live["NetworkSettings"]["Networks"] = {}
        live["Mounts"][0]["RW"] = True
        live["HostConfig"]["Ulimits"] = []
        self.assertEqual(diff(), ["environment", "network/aliases", "mounts", "nproc"])

    def test_oauth_optional_but_not_fake_or_incomplete(self):
        env = {}
        def state():
            return nas.oauth(env, "OUTLOOK", {"OUTLOOK": "outlook"})
        self.assertEqual(state(), "not configured")
        env["OUTLOOK_CLIENT_ID"] = "client"
        self.assertEqual(state(), "invalid")
        env["OUTLOOK_REDIRECT_URI"] = "https://fairy.ibobby.app/api/connectors/outlook/callback"
        env["OUTLOOK_CLIENT_SECRET"] = "local-dev-unconfigured"
        self.assertEqual(state(), "invalid")
        env["OUTLOOK_CLIENT_SECRET"] = "fixture"
        self.assertEqual(state(), "present (not tested)")

    def test_connector_compose_without_oauth_still_requires_service_secrets(self):
        path = check.ROOT / "connector/compose.nas.yaml"
        cmd = ["docker-compose", "--env-file", "/dev/null", "-f", str(path), "config", "--format", "json"]
        env = {"PATH": os.environ["PATH"], "FAIRY_INTEROP_TOKEN": "i" * 64,
               "CONNECTOR_ENCRYPTION_KEY": "e" * 44, "CONNECTOR_IMAGE": "fairy/connector:test"}
        data = json.loads(subprocess.check_output(cmd, env=env))
        config = data["services"]["connector"]["environment"]
        self.assertEqual(config["OUTLOOK_CLIENT_ID"], "")
        self.assertEqual(config["GOOGLE_CLIENT_ID"], "")
        for key in ["CONNECTOR_ENCRYPTION_KEY", "FAIRY_INTEROP_TOKEN"]:
            result = subprocess.run(cmd, capture_output=True, env={k: v for k, v in env.items() if k != key})
            self.assertNotEqual(result.returncode, 0)

    def test_failure_never_falls_through_to_green(self):
        with patch.object(check.sys, "argv", ["check.py", "smoke", "--scope", "nas"]), patch(
                "check.capture", side_effect=subprocess.TimeoutExpired("SSH", 10)), patch("builtins.print"):
            self.assertEqual(check.main(), 1)
