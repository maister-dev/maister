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
from uuid import uuid4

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


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--native":
        NativeScopeTests.parent_path = Path(sys.argv[2])
        unittest.main(argv=[sys.argv[0], "PortableScopeTests", "NativeScopeTests"])
    else:
        unittest.main(argv=[sys.argv[0], "PortableScopeTests", *sys.argv[1:]])
