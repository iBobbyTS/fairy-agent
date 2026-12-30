"""Offline executor contract checks. Never start a VM, systemd unit, container or build."""

from contextlib import ExitStack
import json
import os
from pathlib import Path
import stat
import subprocess
import unittest
from unittest.mock import Mock, patch

import yaml

import executor_vm as vm


HERE = Path(__file__).resolve().parent
NODE = "sha256:" + "a" * 64
TASK = "sha256:" + "b" * 64


class ExecutorTest(unittest.TestCase):
    def test_consumers_get_only_their_own_socket_and_default_off(self):
        for name in ("chat", "ambient"):
            flag = name.upper() + "_EXEC_ENABLED"
            overlay = HERE / "compose" / f"{name}-executor.local.yaml"
            expected = {"type": "bind", "source": f"/run/fairy-executor/{name}",
                        "read_only": True, "target": "/run/chat-executor"}
            # Compose may omit false defaults in JSON. The overlay must explicitly forbid path creation.
            volumes = yaml.safe_load(overlay.read_text())["services"][name]["volumes"]
            self.assertEqual(volumes, [{**expected, "bind": {"create_host_path": False}}])
            for enabled in (None, "1"):
                env = {"PATH": os.environ["PATH"], "HOME": os.environ["HOME"]}
                if enabled:
                    env[flag] = enabled
                command = ["docker-compose", "--env-file", "/dev/null", "-f", "-",
                           "-f", overlay, "config", "--format", "json"]
                base = {"services": {name: {"image": "test"}}}
                result = subprocess.check_output(command, env=env, text=True, input=json.dumps(base))
                services = json.loads(result)["services"]
                self.assertEqual(list(services), [name])
                service = services[name]
                self.assertEqual(service["environment"], {flag: enabled or "0", "CHAT_EXEC_BACKEND": "container",
                                                          "CHAT_EXEC_SOCKET": "/run/chat-executor/executor.sock"})
                mount, = service["volumes"]
                self.assertIs(mount["bind"].get("create_host_path", False), False)
                self.assertEqual({key: value for key, value in mount.items() if key != "bind"}, expected)
                self.assertNotIn("privileged", service)
                self.assertNotIn("ports", service)

    def test_separate_offline_ledger_and_slots(self):
        uids = set()
        for name in ("chat", "ambient"):
            config = vm.configuration(name, TASK)
            self.assertEqual(config["backend"], "container")
            self.assertNotIn("publicNetwork", config)
            self.assertEqual(config["listen"], {"gid": 1000, "socketPath": f"/run/fairy-executor/{name}/executor.sock"})
            docker = config["docker"]
            self.assertEqual(docker["imageId"], TASK)
            self.assertEqual(docker["instanceId"], "fairy-" + name)
            self.assertNotIn("allowNprocFallback", docker)
            slot, = docker["slots"]
            uids.add(slot["uid"])
            for path in (slot["root"], docker["inputRoot"], config["dbPath"]):
                self.assertEqual(Path(path).parent, vm.DISK / "fairy-executor" / name)
            self.assertEqual(config["limits"]["workBytes"], 1024**3)
            self.assertEqual(config["limits"]["totalInputBytes"], 1024**3)
        self.assertEqual(len(uids), 2)

    @patch.object(vm.os, "geteuid", return_value=0)
    @patch.object(vm.socket, "gethostname", return_value="colima-fairy")
    def test_reject_non_vm_disk(self, _hostname, _uid):
        for mount in ("host virtiofs /", "/dev/vdb1 ext4 /other", "/dev/vda1 ext4 /"):
            with patch.object(vm, "run", side_effect=["colima-fairy", mount]), \
                    patch.object(Path, "stat", side_effect=[Mock(st_dev=1), Mock(st_dev=2)]):
                with self.assertRaisesRegex(RuntimeError, "ext4 data disk"):
                    vm.check_vm()

    def test_mismatched_or_unprotected_loop_mount_blocks_teardown(self):
        home = vm.ROOT / "chat"
        for flags, backing in (("rw,nodev", home), ("rw,nosuid", home), ("rw,nodev,nosuid", vm.ROOT / "ambient")):
            with patch.object(vm, "running", return_value=None), patch.object(Path, "is_mount", return_value=True), \
                    patch.object(Path, "read_text", return_value=str(backing / "slot.img")), \
                    patch.object(vm, "run", side_effect=["", f"7:0 ext4 / {flags}"]) as run:
                with self.assertRaisesRegex(RuntimeError, "Unexpected work disk"):
                    vm.stop("chat")
                self.assertNotIn("umount", [call.args[0] for call in run.call_args_list])

    def test_refuse_unrelated_service_or_unreconciled_task(self):
        with patch.object(vm, "run", return_value="LoadState=loaded\nActiveState=active\nTransient=no"):
            with self.assertRaisesRegex(RuntimeError, "unrelated unit"):
                vm.stop("ambient")
        with patch.object(vm, "running", return_value=None), patch.object(vm, "run", return_value="abc"):
            with self.assertRaisesRegex(RuntimeError, "Unreconciled"):
                vm.stop("ambient")

    def test_ready_requires_private_socket_and_exact_offline_protocol(self):
        info = Mock(st_mode=stat.S_IFSOCK | 0o660, st_uid=0, st_gid=1000)
        good = {"backend": "container", "protocol": 1, "ready": True}
        with patch.object(Path, "lstat", return_value=info), patch.object(vm, "run") as run:
            run.return_value = json.dumps(good)
            self.assertTrue(vm.ready("chat"))
            for change in ({"network": "public-ipv4"}, {"backend": "vmm"}, {"ready": 1}, {"protocol": 2}):
                run.return_value = json.dumps({**good, **change})
                self.assertFalse(vm.ready("chat"))
            run.return_value = json.dumps(good)
            info.st_mode |= 0o006
            self.assertFalse(vm.ready("chat"))

    def test_isolation_probe_gates_start_and_disabled_broker_stops(self):
        with ExitStack() as stack:
            for name in ("check_vm", "private_root", "prepare_node"):
                stack.enter_context(patch.object(vm, name))
            stack.enter_context(patch.object(vm.os, "umask"))
            stack.enter_context(patch.object(vm.os, "open", return_value=10))
            stack.enter_context(patch.object(vm.fcntl, "flock"))
            start = stack.enter_context(patch.object(vm, "start"))
            stop = stack.enter_context(patch.object(vm, "stop"))
            run = stack.enter_context(patch.object(vm, "run"))
            images = [f"{NODE} linux/arm64", "arm64", f"{TASK} linux/arm64", "arm64"]
            run.side_effect = [*images, subprocess.CalledProcessError(2, "probe")]
            with self.assertRaises(subprocess.CalledProcessError):
                vm.main("up", "chat", NODE, TASK, {}, "probe")
            start.assert_not_called()
            stop.assert_called_once_with("ambient")
            self.assertEqual(run.call_args.kwargs["input"], "probe")
            run.side_effect = [*images, "ok"]
            vm.main("up", "chat", NODE, TASK, {}, "probe")
            start.assert_called_once()
            self.assertEqual(start.call_args.args[0], "chat")


if __name__ == "__main__":
    unittest.main()
