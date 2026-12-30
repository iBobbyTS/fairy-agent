import contextlib
import json
import os
import select
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import call, patch

import assemble
import backup
import build_nas
import common
import guest
import nas


CHAT = Path(__file__).resolve().parents[2]


def sign_snapshot(directory):
    (directory / "SHA256SUMS").write_text("".join(
        f"{common.hash_file(directory / n)}  {n}\n" for n in nas.COMPOSE if (directory / n).is_file()))


class NasBundle(unittest.TestCase):
    def test_docker_sources_include_ui_exports_and_executor(self):
        build_nas.check_context()
        dockerfile = CHAT / "Dockerfile"
        original = Path.read_text
        def omit_merge(path):
            source = original(path)
            return source.replace(" packages/contracts/document-merge.ts", "") if path == dockerfile else source
        with patch.object(Path, "read_text", omit_merge), self.assertRaisesRegex(ValueError, "document-merge.ts"):
            build_nas.check_context()
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            for name in ("packages/ui", "packages/contracts", "services/chat/executor"):
                (root / name).mkdir(parents=True)
            for name in ("client.mjs", "client.d.mts", "broker-target.mjs", "broker-target.d.mts"):
                (root / "services/chat/executor" / name).touch()
            (root / "packages/ui/package.json").write_text(json.dumps({"exports": {"./new.ts": "./new.ts"}}))
            (root / "packages/ui/new.ts").touch()
            (root / "packages/contracts/package.json").write_text(json.dumps({"exports": {"./chat": "./chat.ts"}}))
            rules = root / "services/chat/Dockerfile.dockerignore"
            rules.write_text("**\n!packages/ui/package.json\n!packages/contracts/package.json\n!packages/contracts/chat.ts\n")
            with self.assertRaisesRegex(ValueError, "packages/contracts/chat.ts"):
                build_nas.check_context(root)
            (root / "packages/contracts/chat.ts").touch()
            with self.assertRaisesRegex(ValueError, "packages/ui/new.ts"):
                build_nas.check_context(root)

    def test_monorepo_shared_sources_bracket_chat_only_builds(self):
        def simulate(*args, **kwargs):
            if args[:3] == ("node", "tools/shared.mjs", "check"):
                raise subprocess.CalledProcessError(1, args)

        with tempfile.TemporaryDirectory() as temp, contextlib.ExitStack() as stack:
            target = Path(temp) / "bundle"
            source = "a" * 40
            capture = stack.enter_context(patch.object(build_nas, "output", side_effect=[
                source, json.dumps(["tools/shared.mjs", "packages/ui/colors.css"]), ""]))
            stack.enter_context(patch.object(build_nas, "target_image"))
            commands = stack.enter_context(patch.object(build_nas, "run", side_effect=simulate))
            save = stack.enter_context(patch.object(build_nas, "save_archive"))
            with self.assertRaises(subprocess.CalledProcessError):
                build_nas.build("fixture", target, None)
            save.assert_not_called()
            sync, *builds, check = commands.call_args_list
            root = CHAT.parent.parent
            self.assertEqual(capture.call_args, call("git", "-C", root.parent, "status", "--porcelain", "--",
                                                     "chat", "tools/shared.mjs", "packages/ui/colors.css"))
            self.assertEqual(sync, call("node", "tools/shared.mjs", "sync", "chat", cwd=root.parent))
            self.assertEqual(check, call("node", "tools/shared.mjs", "check", "chat", cwd=root.parent))
            self.assertEqual([command.args[command.args.index("--target") + 1] for command in builds],
                             ["chat", "sandbox", "documents-relay"])
            for command in builds:
                self.assertEqual(command.args[:3], ("docker", "buildx", "build"))
                self.assertEqual(command.args[-1], root)
                self.assertIn(CHAT / "Dockerfile", command.args)
                self.assertIn(f"org.opencontainers.image.revision={source}", command.args)

    def test_missing_overlay_is_rejected_even_if_manifest_matches(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            for name in nas.BUILD_FILES:
                (path / name).write_text(name)
            manifest = path / "SHA256SUMS"
            manifest.write_text("".join(f"{common.hash_file(path / n)}  {n}\n" for n in nas.BUILD_FILES))
            (path / nas.INTEROP).unlink()
            with self.assertRaisesRegex(ValueError, "integrity check"):
                build_nas.check(path)
            manifest.write_text("".join(f"{common.hash_file(path / n)}  {n}\n" for n in nas.BUILD_FILES if n != nas.INTEROP))
            with self.assertRaisesRegex(ValueError, "SHA256SUMS"):
                build_nas.check(path)
            with self.assertRaisesRegex(ValueError, "SHA256SUMS"):
                nas.apply(path, path, path)

    def test_configuration_bundles_require_complete_checksums_before_image_inspection(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(nas, "nas_image_id") as inspect:
            root = Path(temp)
            config = root / "config.json"
            bundle = root / "config"
            images = {"chat": "sha256:" + "a" * 64, "sandbox": "sha256:" + "b" * 64,
                      "documents": "sha256:" + "c" * 64}
            common.save_json(config, {"release": "candidate", "imageIds": images})
            with patch.object(sys, "argv", ["assemble.py", "nas", str(bundle), str(config)]):
                assemble.assemble()
            local = {f"agent-nas/{name}:candidate": digest for name, digest in images.items()}
            inspect.side_effect = local.__getitem__
            with patch.object(nas, "rollout") as rollout:
                nas.apply(root, root, bundle)
                rollout.assert_called_once()
                self.assertCountEqual(inspect.call_args_list, [call(tag) for tag in local])
                self.assertEqual(rollout.call_args.args[3], images)

                for tag in list(local):
                    with self.subTest(tag=tag), patch.dict(local, {tag: "sha256:" + "f" * 64}):
                        rollout.reset_mock()
                        with self.assertRaisesRegex(ValueError, f"Preload the verified release image {tag}"):
                            nas.apply(root, root, bundle)
                        rollout.assert_not_called()

                rollout.reset_mock()
                inspect.reset_mock()
                (bundle / "SHA256SUMS").unlink()
                with self.assertRaisesRegex(ValueError, "SHA256SUMS"):
                    nas.apply(root, root, bundle)
                inspect.assert_not_called()
                rollout.assert_not_called()

    def test_configuration_manifest_binds_the_client_tls_files(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(nas, "nas_image_id") as inspect:
            root = Path(temp)
            config, bundle, tls = root / "config.json", root / "bundle", root / "client"
            tls.mkdir()
            for name in nas.TLS_FILES:
                (tls / name).write_text("fixture")
            common.save_json(config, {"vmmUrl": "https://vm:8443"})
            with patch.object(sys, "argv", ["assemble.py", "nas", str(bundle), str(config), "--tls", str(tls)]):
                assemble.assemble()
            (bundle / "tls/chat.pem").write_text("changed")
            with self.assertRaisesRegex(ValueError, "integrity check failed for tls/chat.pem"):
                nas.apply(root, root, bundle)
            inspect.assert_not_called()

    def test_classic_and_containerd_stores_identify_the_same_image_config(self):
        config = "sha256:" + "a" * 64
        classic = {"Id": config, "Os": "linux", "Architecture": "amd64"}
        containerd = {**classic, "Id": "sha256:" + "b" * 64,
                      "Descriptor": {"annotations": {"config.digest": config}}}
        for image in (classic, containerd):
            with self.subTest(image=image):
                self.assertEqual(common.image_identity(json.dumps([image])), ("linux/amd64", config))

    def test_verified_image_manifest_rejects_a_changed_compose_file(self):
        images = {service: "sha256:" + str(index) * 64
                  for index, service in enumerate(nas.SERVICES)}
        with tempfile.TemporaryDirectory() as temp:
            bundle = Path(temp)
            for name in nas.BUILD_FILES:
                (bundle / name).write_text(name)
            common.save_json(bundle / "nas.json", {"release": "candidate-1", "imageIds": images})
            (bundle / "SHA256SUMS").write_text("".join(
                f"{common.hash_file(bundle / name)}  {name}\n" for name in nas.BUILD_FILES))
            with patch("builtins.print") as emit:
                build_nas.check(bundle)
            self.assertEqual(emit.call_args_list, [
                call(f"agent-nas/{service}:candidate-1", images[service]) for service in nas.SERVICES])
            (bundle / "compose.yaml").write_text("changed after export")
            with self.assertRaisesRegex(ValueError, "integrity check failed for compose.yaml"):
                build_nas.check(bundle)
            (bundle / nas.ARCHIVE).unlink()
            with patch.object(nas, "nas_image_id") as inspect:
                with self.assertRaisesRegex(ValueError, "integrity check failed for compose.yaml"):
                    nas.apply(bundle, bundle, bundle)
                inspect.assert_not_called()


class NasConfiguration(unittest.TestCase):
    def test_separate_network_render_and_restore_without_copying_secrets(self):
        with tempfile.TemporaryDirectory() as temp:
            project = Path(temp).resolve()
            candidate = project / "candidate"
            candidate.mkdir()
            (project / ".env").write_text("CHAT_EXEC_ENABLED=0\n")
            (project / ".env.tunnel").write_text("TUNNEL_TOKEN=dummy\n")
            private = project / ".env.interop"
            common.atomic(private, b"FAIRY_INTEROP_TOKEN=" + b"i" * 32 + b"\nFAIRY_CHAT_CONNECTOR_TOKEN=" + b"c" * 32 + b"\n")
            (candidate / nas.COMPOSE[0]).write_bytes((CHAT / nas.COMPOSE[0]).read_bytes())
            (candidate / nas.COMPOSE[1]).write_text(nas.sync_release_template(
                (CHAT / nas.COMPOSE[1]).read_text(), "next"))
            (candidate / nas.COMPOSE[2]).write_text(nas.sync_connector_template(
                (CHAT / nas.COMPOSE[2]).read_text(), "https://vm:8443", "/private/client", "https://pool:8444"))
            nas.prepare_interop(project, CHAT, candidate, None)
            with patch.dict(os.environ, {"FAIRY_INTEROP_TOKEN": "wrong"}), patch.object(nas, "DOCKER", "docker"):
                data = nas.render_config(project, candidate)
            with patch.object(nas, "output", return_value="bridge"):
                nas.check_interop(data)
            env = data["services"]["chat"]["environment"]
            self.assertEqual(env["FAIRY_INTEROP_TOKEN"], "i" * 32)
            self.assertEqual(env["CHAT_EXEC_POOL_URL"], "https://pool:8444")
            self.assertEqual(env["CHAT_EXEC_ENABLED"], "0")
            for service, limit in (("sandbox", 112), ("documents", 128)):
                nproc = data["services"][service]["ulimits"]["nproc"]
                self.assertEqual(nproc if isinstance(nproc, int) else nproc["soft"], limit)
            nas.install_snapshot(project, candidate)
            saved = project / "saved"
            nas.snapshot(project, saved)
            self.assertEqual({p.name for p in saved.iterdir()}, set(nas.COMPOSE))
            self.assertNotIn("i" * 32, (saved / nas.INTEROP).read_text())
            (candidate / nas.INTEROP).unlink()
            nas.install_snapshot(project, candidate)
            self.assertFalse((project / nas.INTEROP).exists())
            nas.install_snapshot(project, saved)
            self.assertTrue((project / nas.INTEROP).is_file())
            self.assertTrue(private.is_file())

    def test_no_silent_interop_loss_or_implicit_shell_opt_in(self):
        with tempfile.TemporaryDirectory() as temp:
            project = Path(temp)
            with patch.dict(os.environ, {"FAIRY_INTEROP_TOKEN": "i" * 32}):
                nas.prepare_interop(project, CHAT, project, None)
                self.assertFalse((project / nas.INTEROP).exists())
            with self.assertRaisesRegex(ValueError, "disconnect"):
                nas.prepare_interop(project, CHAT, project, {"networks": {"fairy-services": {}}})
            env = project / ".env.interop"
            common.atomic(env, b"", 0o644)
            with self.assertRaisesRegex(ValueError, "private"):
                nas.prepare_interop(project, CHAT, project, None)
            env.chmod(0o600)
            env.write_text("CHAT_EXEC_ENABLED=0\n")
            with self.assertRaisesRegex(ValueError, "unique FAIRY"):
                nas.prepare_interop(project, CHAT, project, None)
            env.write_text("FAIRY_INTEROP_TOKEN=a\nFAIRY_CHAT_CONNECTOR_TOKEN=b\n")
            with self.assertRaisesRegex(ValueError, "merged network"):
                nas.prepare_interop(project, CHAT, project, {"networks": {"fairy-services": {}}})
            with self.assertRaisesRegex(ValueError, "requires a release"):
                nas.prepare_interop(project, project, project, None)

    def test_invalid_interop_blocks_backup_and_cutover(self):
        with tempfile.TemporaryDirectory() as temp, contextlib.ExitStack() as stack:
            project = Path(temp)
            (project / nas.INTEROP).touch()
            stack.enter_context(patch.object(nas, "current_chat", return_value=("a" * 64, "1", "agent-chat_default")))
            stack.enter_context(patch.object(nas, "render_config", return_value={"services": {"chat": {}}}))
            archive = stack.enter_context(patch.object(nas, "backup_data"))
            cutover = stack.enter_context(patch.object(nas, "apply_files"))
            with self.assertRaisesRegex(ValueError, "network"):
                nas.rollout(project, project, project)
            archive.assert_not_called()
            cutover.assert_not_called()

    def test_compose_timeout_closes_plugin_before_rollback(self):
        # Model the docker CLI and its plugin sharing an output pipe. Killing
        # only the CLI leaves the plugin writing to the next rollout.
        script = ("import os, signal; signal.alarm(5); "
                  "pid = os.fork(); signal.alarm(5); "
                  "pid or print(123, flush=True); signal.pause()")
        reader, writer = os.pipe()
        with os.fdopen(reader, "rb") as stream:
            with os.fdopen(writer, "wb") as output, self.assertRaises(subprocess.TimeoutExpired):
                common.run(sys.executable, "-c", script, stdout=output, timeout=1, kill_group=True)
            self.assertEqual(stream.readline(), b"123\n")
            self.assertTrue(select.select([stream], [], [], 1)[0], "compose plugin still running")
            self.assertEqual(stream.read(), b"")

    def test_external_budgets_do_not_change_health_gates_or_swallow_failures(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(nas, "run") as command:
            nas.apply_files(Path(temp), "0")
            self.assertTrue(command.call_args.kwargs["kill_group"])
            self.assertEqual(command.call_args.kwargs["timeout"], 900)
            self.assertEqual(command.call_args.args[-2:], ("--wait-timeout", "180"))
            command.side_effect = subprocess.TimeoutExpired("probe", 120)
            with self.assertRaises(subprocess.TimeoutExpired):
                nas.verify_service(Path(temp), "documents", "node", nas.RELAY_PATH, "--check-local")
            self.assertEqual(command.call_args.kwargs["timeout"], 120)
            self.assertEqual(command.call_args.args[-1], "--check-local")

    def test_current_chat_uses_default_network_alongside_the_private_model_network(self):
        project = Path("/volume1/docker/agent-chat")
        container = "a" * 64
        with patch.object(nas, "output", side_effect=[
            container, str(project), "CHAT_EXEC_ENABLED=1",
            json.dumps({"fairy-models": {}, "agent-chat_default": {}}),
        ]):
            self.assertEqual(nas.current_chat(project), (container, "1", "agent-chat_default"))

    def test_source_templates_are_rendered_without_switch_modifications(self):
        base = (CHAT / nas.COMPOSE[0]).read_text()
        release = nas.sync_release_template((CHAT / nas.COMPOSE[1]).read_text(), "candidate-1")
        connector = nas.sync_connector_template((CHAT / nas.COMPOSE[2]).read_text(),
                                                "https://10.2.3.4:8443", "/private/client")
        self.assertIn('CHAT_EXEC_ENABLED: ${CHAT_EXEC_ENABLED:-0}', base)
        for service in nas.SERVICES:
            self.assertIn(f"agent-nas/{service}:candidate-1", release)
        self.assertNotIn("CHAT_RELEASE", release)
        self.assertIn(nas.EXECUTOR_DEFAULT, connector)
        self.assertIn(nas.EXECUTOR_DEFAULT, (CHAT / "compose.executor-container.yaml").read_text())
        self.assertIn('CHAT_EXEC_VMM_URL: "https://10.2.3.4:8443"', connector)
        self.assertIn('source: "/private/client"', connector)
        self.assertIn("read_only: true", connector)
        self.assertIn("create_host_path: false", connector)

    def test_pool_origin_overrides_only_chat_executor_transport(self):
        connector = nas.sync_connector_template((CHAT / nas.COMPOSE[2]).read_text(),
                                                "https://10.2.3.4:8443", "/private/client",
                                                "https://10.2.3.2:8444")
        chat, documents = connector.split("\n  documents:")
        self.assertIn('CHAT_EXEC_VMM_URL: "https://10.2.3.4:8443"', chat)
        self.assertIn('CHAT_EXEC_POOL_URL: "https://10.2.3.2:8444"', chat)
        self.assertNotIn("CHAT_EXEC_POOL_URL", documents)
        self.assertIn("environment: *vmm-client", documents)

    def test_config_preserves_manual_switch_even_with_inherited_environment(self):
        with tempfile.TemporaryDirectory() as temp:
            project = Path(temp)
            (project / ".env").write_bytes(b"# Owned by operator\nCHAT_EXEC_ENABLED=0\nDUMMY=example\n")
            (project / ".env.tunnel").write_text("TUNNEL_TOKEN=dummy")
            (project / nas.COMPOSE[0]).write_bytes((CHAT / nas.COMPOSE[0]).read_bytes())
            (project / nas.COMPOSE[1]).write_text(nas.sync_release_template(
                (CHAT / nas.COMPOSE[1]).read_text(), "candidate-1"))
            (project / nas.COMPOSE[2]).write_text(nas.sync_connector_template(
                (CHAT / nas.COMPOSE[2]).read_text(), "https://10.2.3.4:8443", "/private/client"))
            original = (project / ".env").read_bytes()
            with patch.dict(os.environ, {"CHAT_EXEC_ENABLED": "1", "CHAT_RELEASE": "wrong",
                                         "COMPOSE_FILE": "wrong", "DOCKER_HOST": "wrong"}):
                with patch.object(nas, "DOCKER", "docker"):
                    args, env = nas.compose(project)
                self.assertNotIn("CHAT_EXEC_ENABLED", env)
                self.assertNotIn("CHAT_RELEASE", env)
                self.assertNotIn("COMPOSE_FILE", env)
                self.assertNotIn("DOCKER_HOST", env)
            try:
                data = json.loads(subprocess.check_output(
                    [*map(str, args), "config", "--format", "json"], env=env, text=True))
            except FileNotFoundError:
                self.skipTest("Docker Compose unavailable")
            self.assertEqual(data["services"]["chat"]["environment"]["CHAT_EXEC_ENABLED"], "0")
            self.assertEqual(data["services"]["chat"]["image"], "agent-nas/chat:candidate-1")
            docs = data["services"]["documents"]
            self.assertEqual(docs["command"], ["node", nas.RELAY_PATH])
            self.assertEqual(docs["build"]["target"], "documents-relay")
            self.assertEqual(docs["network_mode"], "bridge")
            self.assertEqual(nas.vmm_connector(docs), nas.vmm_connector(data["services"]["chat"]))
            self.assertEqual((project / ".env").read_bytes(), original)
            (project / ".env").write_text("# Use the default\n")
            config = json.loads(subprocess.check_output([*map(str, args), "config", "--format", "json"],
                                                        env=env, text=True))
            self.assertEqual(nas.executor_flag(config), "1")

    def test_preflight_requires_a_connector_for_an_enabled_executor(self):
        fake = {"services": {"chat": {"environment": {"CHAT_EXEC_ENABLED": "1"}}}}
        with patch.object(nas, "output", return_value=json.dumps(fake)):
            with self.assertRaisesRegex(ValueError, "requires a VMM connector"):
                nas.preflight(Path("/test/project"), Path("/test/snapshot"), "agent-chat_default")

    def test_document_relay_needs_connector_even_with_task_tool_off(self):
        config = {"services": {"chat": {"environment": {"CHAT_EXEC_ENABLED": "0"}},
                               "documents": {"command": ["node", nas.RELAY_PATH]}}}
        with tempfile.TemporaryDirectory() as temp, patch.object(nas, "render_config", return_value=config):
            with self.assertRaisesRegex(ValueError, "requires a VMM connector"):
                nas.preflight(Path(temp), Path(temp), "agent-chat_default")

    def test_preflight_stops_on_unhealthy_executor_but_respects_explicit_off(self):
        with tempfile.TemporaryDirectory() as temp:
            snapshot = Path(temp)
            (snapshot / nas.COMPOSE[2]).touch()
            values = {"CHAT_EXEC_ENABLED": "1", "CHAT_EXEC_BACKEND": "vmm", "CHAT_EXEC_VMM_URL": "https://vm:8443",
                      **{f"CHAT_EXEC_VMM_{kind}_FILE": f"/run/chat-executor/{kind}" for kind in ("CA", "CERT", "KEY")}}
            config = {"services": {"chat": {"image": "agent-nas/chat:candidate-1", "environment": values,
                "volumes": [{"type": "bind", "source": "/private/client", "target": "/run/chat-executor", "read_only": True}]}}}
            with patch.object(nas, "render_config", return_value=config), patch.object(
                    nas, "run", side_effect=subprocess.CalledProcessError(1, ["check-executor"])) as probe:
                with self.assertRaises(subprocess.CalledProcessError):
                    nas.preflight(snapshot, snapshot, "agent-chat_default")
                self.assertIn("/app/services/chat/scripts/check-executor.mjs", probe.call_args.args)
                probe.reset_mock()
                values["CHAT_EXEC_ENABLED"] = "0"
                self.assertEqual(nas.preflight(snapshot, snapshot, "agent-chat_default")[1], "0")
                probe.assert_not_called()
                config["services"]["documents"] = dict(config["services"]["chat"], network_mode="bridge",
                    image="agent-nas/documents:candidate-1", command=["node", nas.RELAY_PATH])
                with self.assertRaises(subprocess.CalledProcessError):
                    nas.preflight(snapshot, snapshot, "agent-chat_default")
                self.assertIn(nas.RELAY_PATH, probe.call_args.args)
                self.assertIn("--check", probe.call_args.args)

    def test_rollout_activates_verified_default_and_restores_old_flag_on_failure(self):
        with tempfile.TemporaryDirectory() as temp:
            project = Path(temp)
            candidate = project / "candidate"
            candidate.mkdir()
            for directory in (project, candidate):
                for name in nas.COMPOSE[:3]:
                    (directory / name).write_text(str(directory))
            cfg = {"services": {name: {"image": f"agent-nas/{name}:candidate-1"} for name in nas.SERVICES}}
            cfg["services"]["chat"]["environment"] = {"CHAT_EXEC_ENABLED": "1"}
            with patch.object(nas, "current_chat", return_value=("a" * 64, "0", "agent-chat_default")), patch.object(
                    nas, "preflight", return_value=(cfg, "1")), patch.object(nas, "render_config", return_value=cfg), patch.object(
                    nas, "nas_image_id", return_value="sha256:" + "b" * 64), patch.object(nas, "running_image", return_value="sha256:" + "b" * 64), patch.object(
                    nas, "backup_data"), patch.object(
                    nas, "apply_files") as cutover, patch.object(nas, "run", side_effect=ValueError("post-cutover probe failed")):
                with self.assertRaisesRegex(ValueError, "post-cutover probe failed"):
                    nas.rollout(project, project, candidate)
                self.assertEqual(cutover.call_args_list, [call(project, "1"), call(project, "0")])
                self.assertEqual((project / nas.COMPOSE[0]).read_text(), str(project))

    def test_cold_rollback_applies_saved_images_without_a_running_chat(self):
        images = {name: "sha256:" + char * 64 for name, char in zip(nas.SERVICES, "abcd")}
        cfg = {"services": {name: {"image": f"agent-nas/{name}:previous"} for name in nas.SERVICES}}
        with tempfile.TemporaryDirectory() as temp, contextlib.ExitStack() as stack:
            project = Path(temp).resolve()
            state = project / ".chat-executor-deploy"
            previous = state / "release-saved" / "snapshot"
            previous.mkdir(parents=True)
            (state / "previous").write_text(str(previous))
            common.save_json(previous / "images.json", images)
            for name in nas.COMPOSE[:2]:
                (project / name).write_text("failed release")
                (previous / name).write_text("saved release")
            sign_snapshot(previous)
            for name in (".env", ".env.tunnel"):
                (project / name).touch()
            stack.enter_context(patch.object(nas.sys, "argv", ["nas.py", "rollback", temp]))
            stack.enter_context(patch.object(nas, "require_root"))
            stack.enter_context(patch.object(nas, "current_chat", side_effect=[None, None, ("a" * 64, "0", "agent-chat_default")]))
            stack.enter_context(patch.object(nas, "output", return_value="b" * 64))
            ownership = stack.enter_context(patch.object(nas, "check_project_container"))
            preflight = stack.enter_context(patch.object(nas, "preflight", return_value=(cfg, "0")))
            stack.enter_context(patch.object(nas, "render_config", return_value=cfg))
            stack.enter_context(patch.object(nas, "nas_image_id", side_effect=images.values()))
            archive = stack.enter_context(patch.object(nas, "backup_data"))
            cutover = stack.enter_context(patch.object(nas, "apply_files"))
            nas.main()
            ownership.assert_called_once_with(project, "b" * 64)
            preflight.assert_called_once_with(project, previous, "bridge")
            archive.assert_called_once_with(nas.DOCKER, None, "previous", offline_image="agent-nas/chat:previous")
            cutover.assert_called_once_with(project, "0")
            self.assertEqual((project / nas.COMPOSE[0]).read_text(), "saved release")
            self.assertEqual((state / "previous").read_text(), str(previous))

    def test_bootstrap_accepts_configured_project_without_legacy_compose(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(nas, "require_root"):
            project = Path(temp).resolve()
            for name in (".env", ".env.tunnel"):
                (project / name).touch()
            with patch.object(nas.sys, "argv", ["nas.py", "apply", temp, temp]), patch.object(nas, "apply") as apply:
                nas.main()
                apply.assert_called_once_with(project, project / ".chat-executor-deploy", project)

    def test_cold_rollback_does_not_start_with_a_missing_data_volume(self):
        cfg = {"services": {name: {"image": f"agent-nas/{name}:previous"} for name in nas.SERVICES}}
        with tempfile.TemporaryDirectory() as temp, contextlib.ExitStack() as stack:
            project = Path(temp)
            stack.enter_context(patch.object(nas, "current_chat", return_value=None))
            stack.enter_context(patch.object(nas, "output", return_value=""))
            stack.enter_context(patch.object(nas, "preflight", return_value=(cfg, "0")))
            stack.enter_context(patch.object(nas, "nas_image_id", return_value="sha256:" + "a" * 64))
            stack.enter_context(patch.object(nas, "backup_data", return_value=None))
            cutover = stack.enter_context(patch.object(nas, "apply_files"))
            with self.assertRaisesRegex(ValueError, "data volume is missing"):
                nas.rollout(project, project, project, restoring=True)
            cutover.assert_not_called()


class GuestConfiguration(unittest.TestCase):
    def test_guest_uses_a_private_interface_and_explicit_geometry(self):
        entry = {"release": "candidate-1", "nodeVersion": "v24.22.3", "imageId": "sha256:" + "f" * 64,
                 "listenHost": "10.2.3.4", "chatPeerIp": "10.2.3.2", "clientFingerprint256": "aa:" * 31 + "aa"}
        with tempfile.TemporaryDirectory() as temp:
            bundle = Path(temp)
            common.save_json(bundle / "release.json", entry)
            config = guest.read_release(bundle)
            self.assertEqual(config["slotCount"], 1)
            self.assertEqual(config["workBytes"], 4 * guest.GIB)
            self.assertEqual(config["idleMs"], 24 * 60 * 60 * 1000)
            self.assertEqual(config["clientFingerprint256"], "aa" * 32)
            entry["listenHost"] = "0.0.0.0"
            common.save_json(bundle / "release.json", entry)
            with self.assertRaisesRegex(ValueError, "private IPv4"):
                guest.read_release(bundle)

    def test_guest_accepts_an_explicit_idle_duration(self):
        entry = {"release": "candidate-1", "nodeVersion": "v24.22.3", "imageId": "sha256:" + "f" * 64,
                 "listenHost": "10.2.3.4", "chatPeerIp": "10.2.3.2", "clientFingerprint256": "a" * 64}
        with tempfile.TemporaryDirectory() as temp:
            bundle = Path(temp)
            common.save_json(bundle / "release.json", {**entry, "idleMs": 60_000})
            self.assertEqual(guest.read_release(bundle)["idleMs"], 60_000)
            for invalid in (False, 0, 2 ** 53):
                with self.subTest(invalid=invalid):
                    common.save_json(bundle / "release.json", {**entry, "idleMs": invalid})
                    with self.assertRaisesRegex(ValueError, "Invalid idleMs"):
                        guest.read_release(bundle)

    def test_document_parser_requires_pinned_image_and_bounded_private_ipc(self):
        entry = {"release": "candidate-docs", "nodeVersion": "v24.22.3", "imageId": "sha256:" + "f" * 64,
                 "listenHost": "10.2.3.4", "chatPeerIp": "10.2.3.2", "clientFingerprint256": "aa" * 32,
                 "documentsImageId": "sha256:" + "a" * 64}
        with tempfile.TemporaryDirectory() as tmp:
            bundle = Path(tmp)
            common.save_json(bundle / "release.json", entry)
            self.assertEqual(guest.read_release(bundle)["documentsImageId"], entry["documentsImageId"])
            common.save_json(bundle / "release.json", {**entry, "documentsImageId": "latest"})
            with self.assertRaisesRegex(ValueError, "immutable"):
                guest.read_release(bundle)
        volume = {"Driver": "local", "Mountpoint": str(guest.VAR / "docker/volumes" / guest.DOCUMENT_VOLUME / "_data"),
                  "Options": guest.DOCUMENT_OPTIONS}
        for options, should_pass in ((volume, True), ({**volume, "Options": {}}, False)):
            with patch.object(guest, "docker", side_effect=[entry["documentsImageId"],
                    '["name=seccomp,profile=builtin"]', guest.DOCUMENT_VOLUME, json.dumps(options)]):
                if should_pass:
                    guest.prepare_documents(entry["documentsImageId"])
                else:
                    with self.assertRaisesRegex(ValueError, "IPC volume"):
                        guest.prepare_documents(entry["documentsImageId"])

    def test_documents_first_boot_switch_and_failed_upgrade_rollback(self):
        image = "sha256:" + "f" * 64
        doc_image = "sha256:" + "a" * 64
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            units = root / "units"
            units.mkdir()
            for name, doc in (("legacy", False), ("new", True), ("broken", True)):
                release = root / "releases" / name
                release.mkdir(parents=True)
                spec = {"listenHost": "10.0.0.40", "chatPeerIp": "10.0.0.10", "port": 8443}
                if doc:
                    spec["documentsImageId"] = doc_image
                    (release / "documents.env").write_text(f"DOCUMENTS_IMAGE={doc_image}\n")
                common.save_json(release / "release.json", spec)
                common.save_json(release / "broker.json", {"docker": {"imageId": image}})
            with contextlib.ExitStack() as stack:
                stack.enter_context(patch.object(guest, "ROOT", root))
                stack.enter_context(patch.object(guest, "UNITS", units))
                stack.enter_context(patch.object(guest, "prepare_documents"))
                stack.enter_context(patch.object(guest, "docker", return_value=image))
                stack.enter_context(patch.object(guest, "output", return_value="LISTEN 0 128 10.0.0.40:8443 0.0.0.0:*"))
                control = stack.enter_context(patch.object(guest, "run"))
                probe = stack.enter_context(patch.object(guest, "documents_ready", return_value=True))
                dropin = units / (guest.BROKER + ".d/10-peer.conf")
                guest.activate("new")
                self.assertIn("Wants=" + guest.DOCUMENTS, dropin.read_text())
                self.assertIn(call("systemctl", "restart", guest.DOCUMENTS), control.call_args_list)
                guest.activate("legacy")
                self.assertNotIn(guest.DOCUMENTS, dropin.read_text())
                self.assertIn(call("systemctl", "stop", guest.DOCUMENTS), control.call_args_list)
                probe.side_effect = ValueError("socket unavailable")
                with self.assertRaisesRegex(ValueError, "socket unavailable"):
                    guest.activate("broken")
                self.assertEqual(guest.current_release(), "legacy")
                self.assertNotIn(guest.DOCUMENTS, dropin.read_text())
                self.assertEqual(control.call_args_list[-2], call("systemctl", "stop", guest.DOCUMENTS))

    def test_bundle_digest_covers_exact_fixed_inputs_and_detects_tampering(self):
        with tempfile.TemporaryDirectory() as temp:
            bundle = Path(temp)
            (bundle / "node.tar.xz").write_bytes(b"runtime archive")
            digest = common.hash_file(bundle / "node.tar.xz")
            (bundle / "SHA256SUMS").write_text(f"{digest}  node.tar.xz\n")
            self.assertEqual(common.verify_manifest(bundle, ["node.tar.xz"]), {"node.tar.xz": digest})
            (bundle / "node.tar.xz").write_bytes(b"altered archive")
            with self.assertRaisesRegex(ValueError, "integrity check"):
                common.verify_manifest(bundle, ["node.tar.xz"])


class ChatBackup(unittest.TestCase):
    def test_archive_after_reflink_has_no_freeze_or_size_limit(self):
        container, helper = "a" * 64, "c" * 64
        destination = "agent-chat-backup-candidate-1-testattempt"
        events = []

        def capture(_docker, actual, action):
            self.assertEqual(actual, container)
            events.append("paused")
            action()
            events.append("unpaused")

        def command(*args, **kwargs):
            script = args[6]
            events.append(script)
            if script in (backup.COMPRESS, backup.SEAL):
                self.assertNotIn("timeout", kwargs)

        with patch.object(backup, "verified_source", return_value=(Path("/test/docker"), "sha256:" + "b" * 64)), patch.object(
                backup.secrets, "token_hex", return_value="testattempt"), patch.object(
                backup, "output", side_effect=["", destination, helper]), patch.object(
                backup, "verified_volume", return_value={"Mountpoint": "/test/backup"}), patch.object(
                backup, "freeze_and_archive", side_effect=capture), patch.object(backup, "run", side_effect=command), patch.object(
                backup.subprocess, "run"):
            self.assertEqual(backup.backup_data("docker", container, "candidate-1"), destination)
        self.assertEqual(events, [backup.PREPARE, "paused", backup.CAPTURE, "unpaused", backup.COMPRESS, backup.SEAL])

    def test_offline_copy_only_restarts_the_exact_previous_chat_and_checks_writers(self):
        container, helper = "a" * 64, "c" * 64
        with patch.object(backup, "volume_users", side_effect=[helper, helper + "\n" + container]), patch.object(
                backup, "run") as docker:
            with self.assertRaisesRegex(ValueError, "Chat was started"):
                backup.archive_offline("docker", container, helper, lambda: None)
        self.assertEqual([item.args for item in docker.call_args_list],
                         [("docker", "stop", "--time", "30", container), ("docker", "start", container)])

    def test_offline_copy_waits_for_the_stopped_chat_to_leave_the_volume(self):
        container, helper = "a" * 64, "c" * 64
        with patch.object(backup, "volume_users", side_effect=[
                helper + "\n" + container, helper + "\n" + container, helper, helper]), patch.object(
                backup.time, "sleep") as pause, patch.object(backup, "run") as docker:
            backup.archive_offline("docker", container, helper, lambda: None)
        self.assertEqual(pause.call_count, 2)
        self.assertEqual([item.args for item in docker.call_args_list],
                         [("docker", "stop", "--time", "30", container), ("docker", "start", container)])

    def test_freeze_and_archive_always_thaws_the_exact_container(self):
        container = "a" * 64
        with patch.object(backup, "run") as docker_run, patch.object(
                backup, "output", side_effect=["true", "false"]), patch.object(
                backup.subprocess, "Popen") as watchdog:
            with self.assertRaisesRegex(ValueError, "archive failed"):
                def broken_archive():
                    raise ValueError("archive failed")
                backup.freeze_and_archive("docker", container, broken_archive)
            self.assertEqual([call.args[1:] for call in docker_run.call_args_list],
                             [("pause", container), ("unpause", container)])
            self.assertEqual(watchdog.call_args.args[0][-2], container)
            self.assertTrue(watchdog.call_args.kwargs["start_new_session"])
            watchdog.return_value.terminate.assert_called_once()

    def test_watchdog_stays_armed_when_thaw_fails(self):
        container = "a" * 64
        failure = subprocess.CalledProcessError(1, ["docker", "unpause"])
        with patch.object(backup, "run", side_effect=[None, failure]), patch.object(
                backup, "output", side_effect=["true", "true"]), patch.object(
                backup.subprocess, "Popen") as watchdog:
            with self.assertRaises(subprocess.CalledProcessError):
                backup.freeze_and_archive("docker", container, lambda: None)
            watchdog.return_value.terminate.assert_not_called()

    def test_uncertain_pause_keeps_watchdog_even_when_initial_status_is_unpaused(self):
        container = "a" * 64
        failure = subprocess.TimeoutExpired(["docker", "pause"], 8)
        with patch.object(backup, "run", side_effect=failure), patch.object(
                backup, "output", return_value="false"), patch.object(
                backup.subprocess, "Popen") as watchdog:
            with self.assertRaises(subprocess.TimeoutExpired):
                backup.freeze_and_archive("docker", container, lambda: None)
            watchdog.return_value.terminate.assert_not_called()

    def test_existing_attempt_volume_prevents_freeze(self):
        with contextlib.ExitStack() as stack:
            stack.enter_context(patch.object(backup, "verified_source", return_value=(Path("/test/docker"), "sha256:" + "b" * 64)))
            stack.enter_context(patch.object(backup.secrets, "token_hex", return_value="testattempt"))
            docker_out = stack.enter_context(patch.object(backup, "output", return_value="agent-chat-backup-candidate-1-testattempt"))
            freeze = stack.enter_context(patch.object(backup, "freeze_and_archive"))
            with self.assertRaisesRegex(ValueError, "already exists"):
                backup.backup_data("docker", "a" * 64, "candidate-1")
            self.assertEqual(docker_out.call_args.args[:3], ("docker", "volume", "ls"))
            freeze.assert_not_called()

    def test_backup_refuses_a_DSM_share_used_as_a_volume(self):
        volume = {"Name": "archive", "Driver": "local", "Scope": "local",
                  "Mountpoint": "/test/docker/volumes/archive/_data", "Labels": {},
                  "Options": {"device": "/volume1/share", "o": "bind", "type": "none"}}
        with patch.object(backup, "output", return_value=json.dumps([volume])):
            with self.assertRaisesRegex(ValueError, "Unexpected volume identity"):
                backup.verified_volume("docker", "archive", Path("/test/docker"), {})

    def test_archive_failure_blocks_production_compose_changes(self):
        with tempfile.TemporaryDirectory() as temp:
            project = Path(temp)
            (project / ".env").write_bytes(b"CHAT_EXEC_ENABLED=0\n")
            (project / "compose.yaml").write_bytes(b"# live\n")
            (project / "compose.nas.yaml").write_bytes(b"# live NAS config\n")
            cfg = {"services": {name: {"image": f"agent-nas/{name}:candidate-1"} for name in nas.SERVICES}}
            with contextlib.ExitStack() as stack:
                stack.enter_context(patch.object(nas, "current_chat", return_value=("a" * 64, "0", "agent-chat_default")))
                stack.enter_context(patch.object(nas, "preflight", return_value=(cfg, "0")))
                stack.enter_context(patch.object(nas, "render_config", return_value=cfg))
                stack.enter_context(patch.object(nas, "nas_image_id", return_value="sha256:" + "b" * 64))
                stack.enter_context(patch.object(nas, "backup_data", side_effect=ValueError("archive not completed")))
                cutover = stack.enter_context(patch.object(nas, "apply_files"))
                with self.assertRaisesRegex(ValueError, "archive not completed"):
                    nas.rollout(project, project, project)
                cutover.assert_not_called()
            self.assertEqual((project / "compose.yaml").read_bytes(), b"# live\n")
            self.assertEqual((project / ".env").read_bytes(), b"CHAT_EXEC_ENABLED=0\n")


class NasRollbackTarget(unittest.TestCase):
    def images(self, release):
        digits = {"previous": "abc", "candidate-1": "def"}[release]
        return {name: "sha256:" + digit * 64 for name, digit in zip(nas.SERVICES, digits)}

    def config(self, release, flag="0"):
        config = {"services": {name: {"image": f"agent-nas/{name}:{release}"} for name in nas.SERVICES}}
        config["services"]["chat"]["environment"] = {"CHAT_EXEC_ENABLED": flag}
        return config

    def image_for(self, reference):
        release = reference.rsplit(":", 1)[-1]
        return self.images(release)[reference.split("/")[1].split(":")[0]]

    def saved(self, state):
        pointer = Path((state / "previous").read_text().strip())
        return pointer, json.loads((pointer / "images.json").read_text())

    def layout(self, temp):
        root = Path(temp).resolve()
        project = root / "project"
        state = project / ".chat-executor-deploy"
        state.mkdir(parents=True)
        for name in (".env", ".env.tunnel"):
            (project / name).touch()
        candidate = root / "candidate"
        candidate.mkdir()
        for name in nas.COMPOSE[:2]:
            (project / name).write_text(f"previous {name}")
            (candidate / name).write_text(f"candidate {name}")
        return project, state, candidate

    def rollout_patches(self, stack, candidate_config, previous_config):
        stack.enter_context(patch.object(nas, "preflight",
                                         return_value=(candidate_config, nas.executor_flag(candidate_config))))
        stack.enter_context(patch.object(
            nas, "render_config",
            side_effect=lambda _project, directory:
                candidate_config if Path(directory).name != "previous" else previous_config))
        stack.enter_context(patch.object(nas, "nas_image_id", side_effect=self.image_for))
        stack.enter_context(patch.object(nas, "running_image", return_value=self.images("previous")["chat"]))
        stack.enter_context(patch.object(nas, "backup_data"))
        return stack.enter_context(patch.object(nas, "run"))

    def test_integrated_snapshot_rejects_missing_or_modified_overlay(self):
        with tempfile.TemporaryDirectory() as temp:
            project, state, _ = self.layout(temp)
            (project / nas.INTEROP).write_text("private overlay")
            source = Path(temp) / "source"
            nas.snapshot(project, source)
            saved = nas.publish_previous(state, source, self.images("previous"))
            (saved / nas.INTEROP).write_text("modified")
            with self.assertRaisesRegex(ValueError, "integrity check"):
                nas.previous_release(state)
            (saved / nas.INTEROP).unlink()
            with self.assertRaisesRegex(ValueError, "SHA256SUMS"):
                nas.previous_release(state)

    def test_hard_interruption_during_cutover_keeps_the_published_previous_release(self):
        previous, candidate_config = self.config("previous", "1"), self.config("candidate-1", "1")
        with tempfile.TemporaryDirectory() as temp, contextlib.ExitStack() as stack:
            project, state, candidate = self.layout(temp)
            stack.enter_context(patch.object(nas, "current_chat", return_value=("a" * 64, "1", "agent-chat_default")))
            self.rollout_patches(stack, candidate_config, previous)
            stack.enter_context(patch.object(nas, "apply_files", side_effect=KeyboardInterrupt))
            with self.assertRaises(KeyboardInterrupt):
                nas.rollout(project, state, candidate, self.images("candidate-1"))
            # The switch already installed the candidate files and the process
            # died before any health check or restore could run.
            self.assertEqual((project / nas.COMPOSE[0]).read_text(), f"candidate {nas.COMPOSE[0]}")
            saved, images = self.saved(state)
            self.assertEqual(saved.parent.parent, state)
            self.assertEqual((saved / nas.COMPOSE[0]).read_text(), f"previous {nas.COMPOSE[0]}")
            self.assertEqual((saved / nas.COMPOSE[1]).read_text(), f"previous {nas.COMPOSE[1]}")
            self.assertEqual(images, self.images("previous"))

    def test_stopped_upgrade_publishes_the_stopped_release_and_cold_rollback_returns_to_it(self):
        previous, candidate_config = self.config("previous"), self.config("candidate-1")
        with tempfile.TemporaryDirectory() as temp, contextlib.ExitStack() as stack:
            project, state, candidate = self.layout(temp)
            stack.enter_context(patch.object(nas, "current_chat", side_effect=[
                None, None, ("a" * 64, "0", "agent-chat_default")]))
            stack.enter_context(patch.object(nas, "output", return_value=""))
            self.rollout_patches(stack, candidate_config, previous)
            cutover = stack.enter_context(patch.object(nas, "apply_files"))
            nas.rollout(project, state, candidate, self.images("candidate-1"))
            cutover.assert_called_once_with(project, "0")
            self.assertEqual((project / nas.COMPOSE[0]).read_text(), f"candidate {nas.COMPOSE[0]}")
            saved, images = self.saved(state)
            self.assertEqual((saved / nas.COMPOSE[0]).read_text(), f"previous {nas.COMPOSE[0]}")
            self.assertEqual(images, self.images("previous"))
            cutover.reset_mock()
            with contextlib.ExitStack() as rollback:
                rollback.enter_context(patch.object(nas.sys, "argv", ["nas.py", "rollback", str(project)]))
                rollback.enter_context(patch.object(nas, "require_root"))
                rollback.enter_context(patch.object(nas, "current_chat", side_effect=[
                    None, None, ("a" * 64, "0", "agent-chat_default")]))
                rollback.enter_context(patch.object(nas, "output", return_value=""))
                rollback.enter_context(patch.object(nas, "preflight", return_value=(previous, "0")))
                rollback.enter_context(patch.object(nas, "render_config", return_value=previous))
                rollback.enter_context(patch.object(nas, "nas_image_id", side_effect=self.image_for))
                archive = rollback.enter_context(patch.object(nas, "backup_data"))
                nas.main()
            cutover.assert_called_once_with(project, "0")
            archive.assert_called_once_with(nas.DOCKER, None, "previous", offline_image="agent-nas/chat:previous")
            self.assertEqual((project / nas.COMPOSE[0]).read_text(), f"previous {nas.COMPOSE[0]}")
            self.assertEqual((project / nas.COMPOSE[1]).read_text(), f"previous {nas.COMPOSE[1]}")

    def test_failed_rollback_pointer_write_keeps_the_running_release(self):
        previous, candidate_config = self.config("previous", "1"), self.config("candidate-1", "1")
        with tempfile.TemporaryDirectory() as temp, contextlib.ExitStack() as stack:
            project, state, candidate = self.layout(temp)
            stack.enter_context(patch.object(nas, "current_chat", return_value=("a" * 64, "1", "agent-chat_default")))
            self.rollout_patches(stack, candidate_config, previous)
            cutover = stack.enter_context(patch.object(nas, "apply_files"))

            def atomic(path, data, mode=0o600):
                if Path(path).name == "previous":
                    raise OSError("No space left on device")
                return common.atomic(path, data, mode)

            stack.enter_context(patch.object(nas, "atomic", side_effect=atomic))
            with self.assertRaisesRegex(OSError, "No space left"):
                nas.rollout(project, state, candidate, self.images("candidate-1"))
            cutover.assert_not_called()
            self.assertEqual((project / nas.COMPOSE[0]).read_text(), f"previous {nas.COMPOSE[0]}")
            self.assertFalse((state / "previous").exists())

    def test_first_install_creates_no_rollback_target_and_rollback_refuses(self):
        candidate_config = self.config("candidate-1")
        with tempfile.TemporaryDirectory() as temp, contextlib.ExitStack() as stack:
            project = Path(temp).resolve()
            state = project / ".chat-executor-deploy"
            state.mkdir()
            for name in (".env", ".env.tunnel"):
                (project / name).touch()
            candidate = project / "candidate"
            candidate.mkdir()
            for name in nas.COMPOSE[:2]:
                (candidate / name).write_text(f"candidate {name}")
            stack.enter_context(patch.object(nas, "current_chat", side_effect=[
                None, None, ("a" * 64, "0", "agent-chat_default")]))
            stack.enter_context(patch.object(nas, "output", return_value=""))
            self.rollout_patches(stack, candidate_config, candidate_config)
            cutover = stack.enter_context(patch.object(nas, "apply_files"))
            nas.rollout(project, state, candidate, self.images("candidate-1"))
            cutover.assert_called_once_with(project, "0")
            self.assertFalse((state / "previous").exists())
            cutover.reset_mock()
            with contextlib.ExitStack() as rollback:
                rollback.enter_context(patch.object(nas.sys, "argv", ["nas.py", "rollback", str(project)]))
                rollback.enter_context(patch.object(nas, "require_root"))
                with self.assertRaisesRegex(ValueError, "No saved NAS Chat release"):
                    nas.main()
            cutover.assert_not_called()

    def test_warm_rollback_keeps_the_saved_release_instead_of_replacing_it(self):
        previous = self.config("previous")
        with tempfile.TemporaryDirectory() as temp, contextlib.ExitStack() as stack:
            project, state, _candidate = self.layout(temp)
            saved = state / "release-b" / "snapshot"
            saved.mkdir(parents=True)
            for name in nas.COMPOSE[:2]:
                (saved / name).write_text(f"previous {name}")
            sign_snapshot(saved)
            common.save_json(saved / "images.json", self.images("previous"))
            (state / "previous").write_text(str(saved) + "\n")
            stack.enter_context(patch.object(nas.sys, "argv", ["nas.py", "rollback", str(project)]))
            stack.enter_context(patch.object(nas, "require_root"))
            stack.enter_context(patch.object(nas, "current_chat", return_value=("a" * 64, "0", "agent-chat_default")))
            stack.enter_context(patch.object(nas, "preflight", return_value=(previous, "0")))
            stack.enter_context(patch.object(nas, "render_config", return_value=previous))
            stack.enter_context(patch.object(nas, "nas_image_id", side_effect=self.image_for))
            stack.enter_context(patch.object(nas, "backup_data"))
            cutover = stack.enter_context(patch.object(nas, "apply_files"))
            nas.main()
            cutover.assert_called_once_with(project, "0")
            self.assertEqual((state / "previous").read_text().strip(), str(saved))
            self.assertEqual([path.name for path in state.iterdir() if path.name.startswith("release-")],
                             ["release-b"])
            self.assertEqual((project / nas.COMPOSE[0]).read_text(), f"previous {nas.COMPOSE[0]}")

    def test_reapplying_after_an_interrupted_switch_keeps_the_running_release_to_roll_back_to(self):
        previous, candidate_config = self.config("previous", "1"), self.config("candidate-1", "1")
        with tempfile.TemporaryDirectory() as temp, contextlib.ExitStack() as stack:
            project, state, candidate = self.layout(temp)
            stack.enter_context(patch.object(nas, "current_chat", return_value=("a" * 64, "1", "agent-chat_default")))
            stack.enter_context(patch.object(nas, "preflight", return_value=(candidate_config, "1")))
            # What the files on disk resolve to follows their content, as it does on the NAS.
            stack.enter_context(patch.object(nas, "render_config", side_effect=lambda _project, directory:
                candidate_config if "candidate" in (Path(directory) / nas.COMPOSE[0]).read_text() else previous))
            stack.enter_context(patch.object(nas, "nas_image_id", side_effect=self.image_for))
            # Chat keeps running the previous release throughout.
            stack.enter_context(patch.object(nas, "running_image", return_value=self.images("previous")["chat"]))
            stack.enter_context(patch.object(nas, "backup_data"))
            cutover = stack.enter_context(patch.object(nas, "apply_files",
                side_effect=[KeyboardInterrupt, ValueError("unhealthy"), None]))
            # The first switch installed the candidate files and was interrupted before Chat changed.
            with self.assertRaises(KeyboardInterrupt):
                nas.rollout(project, state, candidate, self.images("candidate-1"))
            self.assertEqual((project / nas.COMPOSE[0]).read_text(), f"candidate {nas.COMPOSE[0]}")
            target, images = self.saved(state)
            self.assertEqual(images, self.images("previous"))
            # Applying again finds the candidate on disk. It is unverified, so it does not become the rollback
            # target: the saved release that is running stays, and a failed cutover returns to that release.
            with self.assertRaisesRegex(ValueError, "unhealthy"):
                nas.rollout(project, state, candidate, self.images("candidate-1"))
            self.assertEqual(self.saved(state), (target, self.images("previous")))
            self.assertEqual([item.args for item in cutover.call_args_list],
                             [(project, "1"), (project, "1"), (project, "1")])
            self.assertEqual((project / nas.COMPOSE[0]).read_text(), f"previous {nas.COMPOSE[0]}")
            self.assertEqual((project / nas.COMPOSE[1]).read_text(), f"previous {nas.COMPOSE[1]}")
            self.assertEqual(nas.previous_release(state)[1], self.images("previous"))

    def test_reapplying_after_an_interrupted_switch_needs_a_saved_release_that_runs(self):
        previous, candidate_config = self.config("previous", "1"), self.config("candidate-1", "1")
        for saved in (None, "candidate-1"):
            with self.subTest(saved=saved), tempfile.TemporaryDirectory() as temp, contextlib.ExitStack() as stack:
                project, state, candidate = self.layout(temp)
                if saved:
                    release = state / "release-other" / "snapshot"
                    release.mkdir(parents=True)
                    for name in nas.COMPOSE[:2]:
                        (release / name).write_text(f"{saved} {name}")
                    sign_snapshot(release)
                    common.save_json(release / "images.json", self.images(saved))
                    (state / "previous").write_text(str(release))
                # The candidate is on disk while the previous release keeps running.
                for name in nas.COMPOSE[:2]:
                    (project / name).write_text(f"candidate {name}")
                stack.enter_context(patch.object(nas, "current_chat", return_value=("a" * 64, "1", "agent-chat_default")))
                stack.enter_context(patch.object(nas, "preflight", return_value=(candidate_config, "1")))
                stack.enter_context(patch.object(nas, "render_config", return_value=candidate_config))
                stack.enter_context(patch.object(nas, "nas_image_id", side_effect=self.image_for))
                stack.enter_context(patch.object(nas, "running_image", return_value=self.images("previous")["chat"]))
                stack.enter_context(patch.object(nas, "backup_data"))
                cutover = stack.enter_context(patch.object(nas, "apply_files"))
                with self.assertRaisesRegex(ValueError, "no saved release matches it"):
                    nas.rollout(project, state, candidate, self.images("candidate-1"))
                cutover.assert_not_called()

    def test_a_stopped_upgrade_does_not_start_an_installed_chat_without_its_data_volume(self):
        candidate_config = self.config("candidate-1")
        evidence = {"container": "", "saved release": "", "backup": "agent-chat-backup-old-123456"}
        for kind, volumes in evidence.items():
            with self.subTest(evidence=kind), tempfile.TemporaryDirectory() as temp, contextlib.ExitStack() as stack:
                project, state, candidate = self.layout(temp)
                stack.enter_context(patch.object(nas, "current_chat", return_value=None))
                # The stopped project lists its container, or none, and then its volumes.
                stack.enter_context(patch.object(nas, "output", side_effect=["b" * 64 if kind == "container" else "", volumes]))
                stack.enter_context(patch.object(nas, "check_project_container"))
                stack.enter_context(patch.object(nas, "preflight", return_value=(candidate_config, "0")))
                stack.enter_context(patch.object(nas, "render_config", return_value=candidate_config))
                stack.enter_context(patch.object(nas, "nas_image_id", side_effect=self.image_for))
                stack.enter_context(patch.object(nas, "backup_data", return_value=None))
                cutover = stack.enter_context(patch.object(nas, "apply_files"))
                if kind == "saved release":
                    (state / "previous").write_text(str(state / "release-gone"))
                with self.assertRaisesRegex(ValueError, "data volume is missing"):
                    nas.rollout(project, state, candidate, self.images("candidate-1"))
                cutover.assert_not_called()
                self.assertEqual((project / nas.COMPOSE[0]).read_text(), f"previous {nas.COMPOSE[0]}")

    def test_a_first_install_without_a_data_volume_proceeds(self):
        candidate_config = self.config("candidate-1")
        with tempfile.TemporaryDirectory() as temp, contextlib.ExitStack() as stack:
            project, state, candidate = self.layout(temp)
            # No container, no saved release and no backup: nothing says this project ran Chat before.
            stack.enter_context(patch.object(nas, "current_chat",
                side_effect=[None, None, ("a" * 64, "0", "agent-chat_default")]))
            stack.enter_context(patch.object(nas, "output", side_effect=["", ""]))
            stack.enter_context(patch.object(nas, "run"))
            stack.enter_context(patch.object(nas, "preflight", return_value=(candidate_config, "0")))
            stack.enter_context(patch.object(nas, "render_config", return_value=candidate_config))
            stack.enter_context(patch.object(nas, "nas_image_id", side_effect=self.image_for))
            stack.enter_context(patch.object(nas, "backup_data", return_value=None))
            cutover = stack.enter_context(patch.object(nas, "apply_files"))
            nas.rollout(project, state, candidate, self.images("candidate-1"))
            cutover.assert_called_once_with(project, "0")
            self.assertEqual((project / nas.COMPOSE[0]).read_text(), f"candidate {nas.COMPOSE[0]}")

    def release_tree(self, root, release="previous", inventory=True):
        directory = Path(root) / "release-saved" / "snapshot"
        directory.mkdir(parents=True)
        for name in nas.COMPOSE[:2]:
            (directory / name).write_text(f"{release} {name}")
        sign_snapshot(directory)
        if inventory:
            common.save_json(directory / "images.json", self.images(release))
        return directory

    def test_publish_previous_checks_and_syncs_the_snapshot_before_the_pointer(self):
        with tempfile.TemporaryDirectory() as temp, contextlib.ExitStack() as stack:
            state = Path(temp).resolve() / "state"
            state.mkdir()
            source = Path(temp).resolve() / "source"
            source.mkdir()
            for name in nas.COMPOSE[:2]:
                (source / name).write_text(name)
            pointer = state / "previous"
            synced = []

            def write(path, data, mode=0o600):
                common.atomic(path, data, mode)
                if path == pointer:
                    synced.append(pointer)

            stack.enter_context(patch.object(common, "fsync_file", side_effect=synced.append))
            stack.enter_context(patch.object(common, "fsync_directory", side_effect=synced.append))
            stack.enter_context(patch.object(nas, "fsync_directory", side_effect=synced.append))
            stack.enter_context(patch.object(nas, "atomic", side_effect=write))
            saved = nas.publish_previous(state, source, self.images("previous"))
            self.assertEqual(pointer.read_text().strip(), str(saved))
            files = [saved / name for name in (*nas.COMPOSE[:2], "images.json", "SHA256SUMS")]
            self.assertCountEqual(synced[:len(files)], files)
            self.assertEqual(synced[len(files):], [saved, saved.parent, pointer, state])

            with patch.object(common, "fsync_directory", side_effect=OSError("snapshot sync failed")):
                with self.assertRaisesRegex(OSError, "snapshot sync failed"):
                    nas.publish_previous(state, source, self.images("candidate-1"))
            self.assertEqual(pointer.read_text().strip(), str(saved))

    def test_publish_previous_refuses_a_bad_snapshot_without_moving_the_pointer(self):
        with tempfile.TemporaryDirectory() as temp:
            state = Path(temp).resolve() / "state"
            state.mkdir()
            good = self.release_tree(state)
            (state / "previous").write_text(str(good) + "\n")
            source = Path(temp).resolve() / "source"
            source.mkdir()
            (source / nas.COMPOSE[0]).write_text("base only")
            with self.assertRaisesRegex(ValueError, "incomplete"):
                nas.publish_previous(state, source, self.images("previous"))
            self.assertEqual((state / "previous").read_text().strip(), str(good))
            source = Path(temp).resolve() / "linked"
            source.mkdir()
            for name in nas.COMPOSE[:2]:
                (source / name).write_text(name)
            (source / "extra").symlink_to(source / nas.COMPOSE[0])
            with self.assertRaisesRegex(ValueError, "unexpected entry"):
                nas.publish_previous(state, source, self.images("previous"))
            self.assertEqual((state / "previous").read_text().strip(), str(good))

    def test_rollback_refuses_a_linked_pointer_or_release(self):
        with tempfile.TemporaryDirectory() as temp, contextlib.ExitStack() as stack:
            project = Path(temp).resolve()
            state = project / ".chat-executor-deploy"
            state.mkdir()
            for name in (".env", ".env.tunnel", nas.COMPOSE[0], nas.COMPOSE[1]):
                (project / name).write_text("installed")
            saved = self.release_tree(state)
            pointer = state / "previous"
            stack.enter_context(patch.object(nas.sys, "argv", ["nas.py", "rollback", str(project)]))
            stack.enter_context(patch.object(nas, "require_root"))
            cutover = stack.enter_context(patch.object(nas, "apply_files"))

            pointer.symlink_to(saved)
            with self.assertRaisesRegex(ValueError, "not a regular file"):
                nas.main()
            pointer.unlink()

            linked = state / "linked"
            linked.symlink_to(saved)
            pointer.write_text(str(linked) + "\n")
            with self.assertRaisesRegex(ValueError, "Unexpected rollback path"):
                nas.main()

            linked.unlink()
            copied = state / "release-copy" / "snapshot"
            copied.mkdir(parents=True)
            for name in nas.COMPOSE[:2]:
                (copied / name).write_text("copied")
            (state / "release-copy" / "link").symlink_to(copied)
            pointer.write_text(str(state / "release-copy" / "link") + "\n")
            with self.assertRaisesRegex(ValueError, "Unexpected rollback path"):
                nas.main()

            cutover.assert_not_called()
            self.assertEqual((project / nas.COMPOSE[0]).read_text(), "installed")

    def test_standalone_snapshot_requires_manifest_and_rejects_merged_configuration(self):
        with tempfile.TemporaryDirectory() as temp:
            state = Path(temp).resolve()
            saved = self.release_tree(state)
            (state / "previous").write_text(str(saved))
            (saved / "SHA256SUMS").unlink()
            with self.assertRaisesRegex(ValueError, "SHA256SUMS"):
                nas.previous_release(state)
            (saved / nas.COMPOSE[1]).write_text("networks: {fairy-services: {}}")
            sign_snapshot(saved)
            with self.assertRaisesRegex(ValueError, "Merged"):
                nas.previous_release(state)
            self.assertEqual((state / "previous").read_text(), str(saved))

    def test_rollback_refuses_a_symlinked_or_corrupt_image_inventory(self):
        with tempfile.TemporaryDirectory() as temp:
            state = Path(temp).resolve() / "state"
            state.mkdir()
            saved = self.release_tree(state, inventory=False)
            (state / "previous").write_text(str(saved) + "\n")
            with self.assertRaisesRegex(ValueError, "Missing or unexpected images.json"):
                nas.previous_release(state)
            (saved / "images.json").symlink_to(saved / nas.COMPOSE[0])
            with self.assertRaisesRegex(ValueError, "unexpected images.json"):
                nas.previous_release(state)
            (saved / "images.json").unlink()
            (saved / "images.json").write_text("{not json")
            with self.assertRaisesRegex(ValueError, "Invalid rollback image inventory"):
                nas.previous_release(state)
            (saved / "images.json").write_text('{"chat": "latest"}')
            with self.assertRaisesRegex(ValueError, "Invalid rollback image inventory"):
                nas.previous_release(state)

    def test_rollback_refuses_an_incomplete_or_invalid_saved_release(self):
        with tempfile.TemporaryDirectory() as temp, contextlib.ExitStack() as stack:
            project = Path(temp).resolve()
            state = project / ".chat-executor-deploy"
            saved = state / "release-saved" / "snapshot"
            saved.mkdir(parents=True)
            for name in (".env", ".env.tunnel", nas.COMPOSE[0], nas.COMPOSE[1]):
                (project / name).write_text("installed")
            (saved / nas.COMPOSE[0]).write_text("saved")
            (state / "previous").write_text(str(saved) + "\n")
            cutover = stack.enter_context(patch.object(nas, "apply_files"))
            stack.enter_context(patch.object(nas.sys, "argv", ["nas.py", "rollback", str(project)]))
            stack.enter_context(patch.object(nas, "require_root"))
            with self.assertRaisesRegex(ValueError, "incomplete"):
                nas.main()
            cutover.assert_not_called()
            (saved / nas.COMPOSE[1]).write_text("saved")
            sign_snapshot(saved)
            common.save_json(saved / "images.json", {"chat": "sha256:" + "a" * 64})
            with self.assertRaisesRegex(ValueError, "Invalid rollback image inventory"):
                nas.main()
            cutover.assert_not_called()
            self.assertEqual((project / nas.COMPOSE[0]).read_text(), "installed")


if __name__ == "__main__":
    unittest.main()
