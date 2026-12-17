import io
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

import capabilities
import runner


class CommandInputTests(unittest.TestCase):
    def test_accepts_multiline_utf8_at_the_byte_limit(self):
        prefix = "printf '中文'\n# ".encode()
        payload = prefix + b"a" * (runner.MAX_COMMAND_BYTES - len(prefix))
        self.assertEqual(runner.read_command(io.BytesIO(payload)), payload.decode())

    def test_rejects_empty_oversize_nul_and_invalid_utf8(self):
        invalid = (b"", b"a" * (runner.MAX_COMMAND_BYTES + 1), b"printf ok\x00", b"printf \xff")
        for payload in invalid:
            with self.subTest(size=len(payload), prefix=payload[:12]), self.assertRaises(ValueError):
                runner.read_command(io.BytesIO(payload))

    def test_refuses_root_user_or_group(self):
        for uid, gid in [(0, 1000), (1000, 0)]:
            with (
                self.subTest(uid=uid, gid=gid),
                patch.object(os, "geteuid", return_value=uid),
                patch.object(os, "getegid", return_value=gid),
                patch.object(sys, "stderr", io.StringIO()),
            ):
                self.assertEqual(runner.main(), 126)


class KernelConstraintTests(unittest.TestCase):
    EMPTY_CAPABILITIES = "CapEff:\t0000000000000000\nCapBnd:\t0000000000000000\n"

    def test_accepts_complete_proc_evidence_without_prctl(self):
        status = f"{self.EMPTY_CAPABILITIES}NoNewPrivs:\t1\nSeccomp:\t2\n"
        with (
            patch.object(sys, "platform", "linux"),
            patch.object(runner.ctypes, "CDLL") as lib,
            patch.object(Path, "read_text", return_value=status),
        ):
            self.assertTrue(runner.kernel_constraints_available())
            lib.assert_not_called()

    def test_rejects_incomplete_capabilities_and_invalid_proc_evidence(self):
        for status in (
            "CapEff:\t0\nSeccomp:\t2\nNoNewPrivs:\t1\n",
            "CapEff:\t20\nCapBnd:\t0\nSeccomp:\t2\nNoNewPrivs:\t1\n",
            "CapEff:\t0\nCapBnd:\t20\nSeccomp:\t2\nNoNewPrivs:\t1\n",
            f"{self.EMPTY_CAPABILITIES}Seccomp:\t1\n",
            f"{self.EMPTY_CAPABILITIES}NoNewPrivs:\t0\n",
            f"{self.EMPTY_CAPABILITIES}Seccomp:\tbad\n",
            f"{self.EMPTY_CAPABILITIES}NoNewPrivs:\n",
            f"{self.EMPTY_CAPABILITIES}Seccomp:\t2\nSeccomp:\t2\nNoNewPrivs:\t1\n",
        ):
            with (
                self.subTest(status=status),
                patch.object(sys, "platform", "linux"),
                patch.object(runner.ctypes, "CDLL") as lib,
                patch.object(Path, "read_text", return_value=status),
            ):
                self.assertFalse(runner.kernel_constraints_available())
                lib.assert_not_called()

    def test_queries_only_missing_proc_fields_on_old_kernels(self):
        for available, option, result, expected in (
            ("Seccomp:\t2\n", runner.PR_GET_NO_NEW_PRIVS, 1, True),
            ("Seccomp:\t2\n", runner.PR_GET_NO_NEW_PRIVS, 0, False),
            ("NoNewPrivs:\t1\n", runner.PR_GET_SECCOMP, 2, True),
            ("NoNewPrivs:\t1\n", runner.PR_GET_SECCOMP, -1, False),
        ):
            libc = Mock()
            libc.prctl.return_value = result
            with (
                self.subTest(available=available, option=option, result=result),
                patch.object(sys, "platform", "linux"),
                patch.object(runner.ctypes, "CDLL", return_value=libc),
                patch.object(Path, "read_text", return_value=self.EMPTY_CAPABILITIES + available),
            ):
                self.assertEqual(runner.kernel_constraints_available(), expected)
                libc.prctl.assert_called_once_with(option, 0, 0, 0, 0)

    def test_refuses_to_execute_when_restrictions_are_missing(self):
        with (
            patch.object(os, "geteuid", return_value=1000),
            patch.object(os, "getegid", return_value=1000),
            patch.object(runner, "kernel_constraints_available", return_value=False),
            patch.object(sys, "stderr", io.StringIO()),
            patch.object(os, "execve") as execve,
        ):
            self.assertEqual(runner.main(), 126)
            execve.assert_not_called()


class CapabilityInventoryTests(unittest.TestCase):
    def test_document_toolchain_is_declared(self):
        for tool in ("ffmpeg", "ffprobe", "pdfimages", "pdffonts", "pdfinfo", "pdftoppm", "pdftotext", "qpdf"):
            self.assertIn(tool, capabilities.TOOLS)
        for library in ("python-docx", "python-pptx", "openpyxl", "Pillow", "pypdf", "reportlab"):
            self.assertIn(library, capabilities.PYTHON_LIBRARIES)


@unittest.skipIf(os.geteuid() == 0 or os.getegid() == 0, "The shell requires a non-root UID and GID.")
class ShellTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.work = Path(directory.name).resolve()

    def invoke(self, command, public_internet=False):
        shell_hook = self.work / "unexpected-hook"
        shell_hook.write_text("printf 'unexpected setup\\n'\n", encoding="utf-8")
        return subprocess.run(
            [sys.executable, "-I", "-B", "-c", """
import runpy
import sys
from pathlib import Path

entrypoint = runpy.run_path(sys.argv[1])['main']
entrypoint.__globals__['WORK_DIRECTORY'] = Path(sys.argv[2])
entrypoint.__globals__['kernel_constraints_available'] = lambda: True
sys.exit(entrypoint(public_internet=sys.argv[3] == "1"))
""", runner.__file__, str(self.work), str(int(public_internet))],
            input=command.encode(), capture_output=True, timeout=5,
            env={**os.environ, "BASH_ENV": str(shell_hook), "HOME": "/unexpected-home", "SAMPLE_SECRET": "hidden"},
        )

    def test_shell_cwd_environment_and_raw_result(self):
        result = self.invoke("""
if read -r unused; then exit 90; fi
if [[ -n ${SAMPLE_SECRET+x} ]]; then exit 91; fi
if [[ "$HOME" != "$PWD/home" || "$PIP_NO_INDEX" != 1 ]]; then exit 92; fi
printf '%s' '状态'
printf '%s' 'diagnostic' >&2
exit 37
""")
        self.assertEqual((result.returncode, result.stdout, result.stderr), (37, "状态".encode(), b"diagnostic"))
        self.assertTrue((self.work / "home").is_dir())

    def test_public_mode_uses_a_workspace_pip_without_an_index_override(self):
        first = self.invoke("""
test -z "${PIP_NO_INDEX+x}" && test "$TMPDIR" = "$PWD/tmp" &&
test "$(command -v pip)" = "$PWD/venv/bin/pip" &&
python -c 'import sys; assert sys.prefix != sys.base_prefix'
""", public_internet=True)
        self.assertEqual(first.returncode, 0, first.stderr)
        marker = self.work / "venv" / "existing"
        marker.touch()
        second = self.invoke('test -f venv/existing && pip --version', public_internet=True)
        self.assertEqual(second.returncode, 0, second.stderr)

    def test_work_files_persist_across_clean_shells(self):
        first = self.invoke("export TEMP_MARKER=discarded; printf persistent > result.txt")
        self.assertEqual(first.returncode, 0, first.stderr)
        second = self.invoke("if [[ -n ${TEMP_MARKER+x} ]]; then exit 93; fi; cat result.txt")
        self.assertEqual((second.returncode, second.stdout, second.stderr), (0, b"persistent", b""))
