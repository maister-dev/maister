"""Portable scope checks and opt-in controls on the actual Linux delegation."""

from __future__ import annotations

import json
import os
from pathlib import Path
import select
import signal
import sys
import tempfile
import unittest
from dataclasses import asdict, replace
from unittest import mock
from uuid import uuid4

sys.path.insert(0, str(Path(__file__).resolve().parent))

import maister_linux_scope as scope_mod
from maister_linux_scope import (
    DirectoryIdentity,
    ScopeError,
    ScopeLimits,
    ScopeWitness,
    WorkloadParent,
    create_scope,
    enter_scope,
    open_workload_parent,
    read_boot_id,
    retire_scope,
    scope_witness_from_json,
    verify_retired,
    verify_scope_limits,
)


LIMITS = ScopeLimits(memory_bytes=64 * 1024 * 1024, processes=12, cpu_millicores=250)


class PortableScopeTests(unittest.TestCase):
    def setUp(self) -> None:
        self.witness = ScopeWitness(
            execution_id=str(uuid4()),
            boot_id=str(uuid4()),
            parent=DirectoryIdentity(device=43, inode=50),
            scope=DirectoryIdentity(device=43, inode=71),
            limits=LIMITS,
        )

    def test_witness_round_trip_preserves_physical_identity(self) -> None:
        wire: object = json.loads(json.dumps(asdict(self.witness)))
        self.assertEqual(scope_witness_from_json(wire), self.witness)

    def test_retained_identity_rejects_invalid_fields(self) -> None:
        witness = asdict(self.witness)
        invalid = [
            {**witness, "execution_id": "../sibling"},
            {**witness, "boot_id": "wrong"},
            {**witness, "scope": {"device": 44, "inode": 71}},
            {**witness, "scope": witness["parent"]},
            {**witness, "scope": {"device": 43, "inode": True}},
            {**witness, "extra": 0},
            {**witness, "limits": {**witness["limits"], "cpu_millicores": 1}},
            {**witness, "limits": {**witness["limits"], "processes": "max"}},
        ]
        for value in invalid:
            with self.subTest(value=value), self.assertRaises(ScopeError):
                scope_witness_from_json(value)

    def test_regular_path_cannot_become_a_workload_delegation(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            with self.assertRaises(ScopeError):
                with open_workload_parent(Path(temporary), self.witness.boot_id):
                    self.fail("A regular directory must never be a delegation")

    def _prepare_fake_delegation(
        self,
        root: Path,
        *,
        controllers: str = "cpu memory pids\n",
        parent_procs: str = "\n",
        parent_type: str = "domain\n",
    ) -> tuple[Path, Path, str]:
        boot = str(uuid4())
        service = root / "system.slice/maister-supervisor-workload.service"
        workloads = service / "workloads"
        workloads.mkdir(parents=True, mode=0o700)
        (workloads / "cgroup.type").write_text(parent_type, encoding="ascii")
        (workloads / "cgroup.procs").write_text(parent_procs, encoding="ascii")
        (workloads / "cgroup.subtree_control").write_text(controllers, encoding="ascii")
        return root, workloads, boot

    def test_open_workload_parent_rejects_missing_controllers_and_non_empty_parent(self) -> None:
        resident = "/system.slice/maister-supervisor-workload.service/supervisor"
        for label, kwargs in (
            ("missing_cpu", {"controllers": "memory pids\n"}),
            ("missing_memory", {"controllers": "cpu pids\n"}),
            ("missing_pids", {"controllers": "cpu memory\n"}),
            ("no_controllers", {"controllers": "\n"}),
            ("populated_parent", {"parent_procs": "4242\n"}),
            ("threaded_parent", {"parent_type": "threaded\n"}),
        ):
            with self.subTest(case=label), tempfile.TemporaryDirectory() as temporary:
                mount, workloads, boot = self._prepare_fake_delegation(Path(temporary), **kwargs)
                with (
                    mock.patch.object(scope_mod, "CGROUP_MOUNT", mount),
                    mock.patch.object(scope_mod, "read_boot_id", return_value=boot),
                    mock.patch.object(scope_mod, "_membership", return_value=resident),
                    mock.patch.object(scope_mod, "_mount_is_cgroup2", return_value=True),
                    mock.patch.object(os, "getuid", return_value=1000),
                    mock.patch.object(os, "geteuid", return_value=1000),
                    self.assertRaises(ScopeError),
                ):
                    with open_workload_parent(workloads, boot):
                        self.fail(f"Invalid delegation ({label}) must be refused")

        with tempfile.TemporaryDirectory() as temporary:
            mount, workloads, boot = self._prepare_fake_delegation(Path(temporary))
            for outside in (
                "/system.slice/maister-supervisor-connector.service",
                "/system.slice/maister-supervisor-workload.service",
                "/system.slice/maister-supervisor-workload.service/workloads",
            ):
                with (
                    self.subTest(membership=outside),
                    mock.patch.object(scope_mod, "CGROUP_MOUNT", mount),
                    mock.patch.object(scope_mod, "read_boot_id", return_value=boot),
                    mock.patch.object(scope_mod, "_membership", return_value=outside),
                    mock.patch.object(scope_mod, "_mount_is_cgroup2", return_value=True),
                    mock.patch.object(os, "getuid", return_value=1000),
                    mock.patch.object(os, "geteuid", return_value=1000),
                    self.assertRaises(ScopeError),
                ):
                    with open_workload_parent(workloads, boot):
                        self.fail("Launcher outside workload service leaves must be refused")

    def test_verify_retired_and_retire_scope_refuse_non_empty_or_surviving_descendant(self) -> None:
        resident = "/system.slice/maister-supervisor-workload.service/supervisor"
        with tempfile.TemporaryDirectory() as temporary:
            mount, workloads, boot = self._prepare_fake_delegation(Path(temporary))
            execution_id = str(uuid4())
            leaf = workloads / execution_id
            leaf.mkdir(mode=0o700)
            (leaf / "cgroup.events").write_text("populated 1\nfrozen 0\n", encoding="ascii")
            (leaf / "cgroup.kill").write_text("", encoding="ascii")

            leaf_stat = leaf.stat()
            parent_stat = workloads.stat()

            with (
                mock.patch.object(scope_mod, "CGROUP_MOUNT", mount),
                mock.patch.object(scope_mod, "read_boot_id", return_value=boot),
                mock.patch.object(scope_mod, "_membership", return_value=resident),
                mock.patch.object(scope_mod, "_mount_is_cgroup2", return_value=True),
                mock.patch.object(os, "getuid", return_value=1000),
                mock.patch.object(os, "geteuid", return_value=1000),
            ):
                with open_workload_parent(workloads, boot) as parent:
                    witness = ScopeWitness(
                        execution_id=execution_id,
                        boot_id=boot,
                        parent=DirectoryIdentity(parent_stat.st_dev, parent_stat.st_ino),
                        scope=DirectoryIdentity(leaf_stat.st_dev, leaf_stat.st_ino),
                        limits=LIMITS,
                    )
                    # Populated cgroup with surviving descendant is unretired.
                    self.assertTrue(scope_mod.scope_populated(parent, witness))
                    self.assertFalse(verify_retired(parent, witness))
                    with self.assertRaisesRegex(ScopeError, "Linux scope remains populated"):
                        retire_scope(parent, witness, timeout_ms=20)
                    self.assertTrue(leaf.is_dir())
                    self.assertEqual((leaf / "cgroup.kill").read_text(encoding="ascii"), "1")
                    self.assertFalse(verify_retired(parent, witness))

                    for events in ("frozen 0\n", "populated 0\npopulated 1\n",
                                   "populated 0\npopulated 1 invalid\n", "populated 2\n"):
                        (leaf / "cgroup.events").write_text(events, encoding="ascii")
                        with self.subTest(events=events), self.assertRaisesRegex(ScopeError, "population"):
                            scope_mod.scope_populated(parent, witness)

                    # Even if cgroup.events reads populated 0 while directory still exists,
                    # verify_retired must report False until the cgroup is removed.
                    (leaf / "cgroup.events").write_text("populated 0\nfrozen 0\n", encoding="ascii")
                    self.assertFalse(scope_mod.scope_populated(parent, witness))
                    self.assertFalse(verify_retired(parent, witness))

                    # Repopulation before rmdir is also refused.
                    with mock.patch.object(scope_mod, "_populated", side_effect=[False, False, True]):
                        with self.assertRaisesRegex(ScopeError, "Linux scope repopulated"):
                            retire_scope(parent, witness, timeout_ms=20)
                    self.assertTrue(leaf.is_dir())

                    # Replacement inode at the same cgroup name must raise ScopeError.
                    (leaf / "cgroup.events").unlink()
                    (leaf / "cgroup.kill").unlink()
                    leaf.rmdir()
                    self.assertTrue(verify_retired(parent, witness))
                    with self.assertRaises(FileNotFoundError):
                        scope_mod.scope_populated(parent, witness)

                    replacement = workloads / execution_id
                    replacement.mkdir(mode=0o700)
                    if replacement.stat().st_ino == leaf_stat.st_ino:
                        placeholder = workloads / str(uuid4())
                        placeholder.mkdir(mode=0o700)
                        replacement.rmdir()
                        replacement.mkdir(mode=0o700)
                        placeholder.rmdir()
                    if replacement.stat().st_ino != leaf_stat.st_ino:
                        with self.assertRaisesRegex(ScopeError, "replacement inode"):
                            scope_mod.scope_populated(parent, witness)
                        with self.assertRaisesRegex(ScopeError, "replacement inode"):
                            verify_retired(parent, witness)
                    replacement.rmdir()
                    self.assertTrue(verify_retired(parent, witness))


def start_scope_child(parent: WorkloadParent, witness: ScopeWitness) -> int:
    ready, report = os.pipe()
    pid = os.fork()
    if pid == 0:
        os.close(ready)
        try:
            enter_scope(parent, witness)
            os.write(report, b"1")
            os.close(report)
            while True:
                signal.pause()
        except (OSError, ScopeError):
            os._exit(125)
    os.close(report)
    try:
        readable, _, _ = select.select([ready], [], [], 5)
        if not readable or os.read(ready, 1) != b"1":
            raise RuntimeError("Linux fixture child did not enter its cgroup")
    except BaseException:
        try:
            os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            # The owned child can exit itself before the parent's failure check.
            pass
        os.waitpid(pid, 0)
        raise
    finally:
        os.close(ready)
    return pid


class NativeScopeTests(unittest.TestCase):
    parent_path: Path

    def test_same_boot_recovery_preserves_live_sibling(self) -> None:
        boot = read_boot_id()
        children: list[tuple[ScopeWitness, int]] = []
        scopes: list[ScopeWitness] = []
        try:
            with open_workload_parent(self.parent_path, boot) as parent:
                for _ in range(2):
                    scope = create_scope(parent, str(uuid4()), LIMITS)
                    scopes.append(scope)
                    verify_scope_limits(parent, scope)
                    # Exercise the same ordering as the launcher: retained identity first.
                    with tempfile.TemporaryFile(encoding="ascii", mode="w+") as record:
                        json.dump(asdict(scope), record)
                        record.flush()
                        os.fsync(record.fileno())
                        record.seek(0)
                        persisted_scope = scope_witness_from_json(json.load(record))
                        children.append((scope, start_scope_child(parent, persisted_scope)))
            retained = json.loads(json.dumps(asdict(children[0][0])))
            original = scope_witness_from_json(retained)
            sibling, sibling_pid = children[1]
            wrong_leaf = replace(original, execution_id=sibling.execution_id)
            wrong_boot = replace(original, boot_id=str(uuid4()))
            with open_workload_parent(self.parent_path, boot) as parent:
                with self.assertRaises(ScopeError):
                    retire_scope(parent, wrong_leaf, timeout_ms=2_000)
                with self.assertRaises(ScopeError):
                    verify_retired(parent, wrong_boot)
                self.assertFalse(verify_retired(parent, original))
                retire_scope(parent, original, timeout_ms=2_000)
                self.assertTrue(verify_retired(parent, original))
                self.assertFalse(verify_retired(parent, sibling))
                os.kill(sibling_pid, 0)
        finally:
            with open_workload_parent(self.parent_path, boot) as parent:
                for witness in scopes:
                    retire_scope(parent, witness, timeout_ms=2_000)
            for _, pid in children:
                self.assertTrue(os.WIFSIGNALED(os.waitpid(pid, 0)[1]))


def load_tests(
    loader: unittest.TestLoader,
    standard_tests: unittest.TestSuite,
    pattern: str | None,
) -> unittest.TestSuite:
    del standard_tests, pattern
    suite = unittest.TestSuite()
    suite.addTests(loader.loadTestsFromTestCase(PortableScopeTests))
    native_parent = os.environ.get("MAISTER_LINUX_NATIVE_CGROUP_PARENT")
    if native_parent and not hasattr(NativeScopeTests, "parent_path"):
        NativeScopeTests.parent_path = Path(native_parent)
    if hasattr(NativeScopeTests, "parent_path"):
        suite.addTests(loader.loadTestsFromTestCase(NativeScopeTests))
    return suite


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--native":
        NativeScopeTests.parent_path = Path(sys.argv[2])
        unittest.main(argv=[sys.argv[0], "PortableScopeTests", "NativeScopeTests"])
    else:
        unittest.main(argv=[sys.argv[0], "PortableScopeTests", *sys.argv[1:]])
