"""Verify the runner refuses unqualified source before importing DB fixtures."""

import contextlib
import importlib.util
import io
import os
from pathlib import Path
import subprocess
import sys
import types
import unittest
from unittest.mock import patch


DATABASE = Path(os.environ["MYSTICAT_BINDING_DB_WORKTREE"]).resolve()
RELEASE = subprocess.check_output(
    ["git", "-C", str(DATABASE), "rev-parse", "HEAD"], text=True,
).strip()
SPEC = importlib.util.spec_from_file_location(
    "binding_runner_provenance", Path(__file__).with_name("run.py"),
)
RUNNER = importlib.util.module_from_spec(SPEC)
with patch.dict(sys.modules, {"psycopg": types.ModuleType("psycopg")}):
    SPEC.loader.exec_module(RUNNER)


class FixtureImportReached(Exception):
    """The clean source passed preflight; stop before any fixture side effects."""


class ProvenanceTests(unittest.TestCase):
    def run_preflight(self, head=RELEASE, dirty="", git_root=DATABASE, ignored=""):
        original_import = __import__

        def guarded_import(name, *args, **kwargs):
            if name == "tests" or name.startswith("tests."):
                raise FixtureImportReached()
            return original_import(name, *args, **kwargs)

        def git(command, **_kwargs):
            if command[:3] != ["git", "-C", str(DATABASE)]:
                raise AssertionError("Unexpected process before fixture import")
            if "rev-parse" in command:
                return types.SimpleNamespace(stdout=f"{git_root}\n{head}\n")
            if "status" in command:
                return types.SimpleNamespace(
                    stdout=dirty + (ignored if "--ignored" in command else ""),
                )
            raise AssertionError("Unexpected Git command before fixture import")

        original_path = sys.path[:]
        try:
            with patch.object(RUNNER.subprocess, "run", side_effect=git), \
                    patch("builtins.__import__", side_effect=guarded_import), \
                    contextlib.redirect_stdout(io.StringIO()):
                RUNNER.run()
        finally:
            sys.path[:] = original_path

    def test_clean_release_reaches_fixtures_without_starting_them(self):
        with self.assertRaises(FixtureImportReached):
            self.run_preflight()

    def test_wrong_head_refuses_before_import(self):
        with self.assertRaisesRegex(SystemExit, r"^v5\.184\.0 requires the release worktree root at "):
            self.run_preflight(head="55fe224b2234ee5f01b976297e4e36f37b4d5e5d")

    def test_wrong_git_root_refuses_before_import(self):
        with self.assertRaisesRegex(SystemExit, r"^v5\.184\.0 requires the release worktree root at "):
            self.run_preflight(git_root=DATABASE.parent)

    def test_dirty_schema_refuses_before_import(self):
        with self.assertRaisesRegex(
                SystemExit, r"^v5\.184\.0 companion source must be clean:\n") as refusal:
            self.run_preflight(dirty=" M db/schema.sql\n")
        self.assertIn("M db/schema.sql", str(refusal.exception))
        self.assertIn("git status --short --untracked-files=normal", str(refusal.exception))

    def test_dirty_fixture_refuses_before_import(self):
        with self.assertRaisesRegex(SystemExit, r"^v5\.184\.0 companion source must be clean:\n"):
            self.run_preflight(dirty=" M tests/conftest.py\n")

    def test_untracked_fixture_refuses_before_import(self):
        with self.assertRaises(SystemExit) as refusal:
            self.run_preflight(dirty="?? tests/provenance_probe.py\n")
        self.assertEqual(
            str(refusal.exception),
            "v5.184.0 companion source must be clean:\n?? tests/provenance_probe.py\n"
            "Inspect tracked/untracked changes from the companion root with "
            "git status --short --untracked-files=normal. "
            "Inspect ignored artifacts from the companion root with "
            "git clean -ndX (dry run; deletes nothing).",
        )

    def test_ignored_environment_refuses_before_import(self):
        with self.assertRaisesRegex(SystemExit, r"^v5\.184\.0 companion source must be clean:\n"):
            self.run_preflight(ignored="!! .env\n")

    def test_ignored_bytecode_lists_paths_and_read_only_inspection(self):
        with self.assertRaises(SystemExit) as refusal:
            self.run_preflight(ignored="!! tests/__pycache__/\n")
        message = str(refusal.exception)
        self.assertIn("!! tests/__pycache__/", message)
        self.assertIn("git clean -ndX (dry run; deletes nothing)", message)

    def test_migration_digest_is_still_checked_after_release_preflight(self):
        with patch.object(Path, "read_bytes", return_value=b"unreleased migration"):
            with self.assertRaisesRegex(
                SystemExit, r"^v5\.184\.0 admission migration checksum mismatch: ",
            ):
                self.run_preflight()


if __name__ == "__main__":
    unittest.main()
