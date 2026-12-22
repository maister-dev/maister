"""Portable controls for the real Linux view builder. These do not run Bubblewrap."""

import os
from pathlib import Path
import runpy
import subprocess
import tempfile
import unittest
from uuid import uuid4

from maister_linux_workspace import (
    Refused,
    WorkspaceGrant,
    capture_view,
    check_mounts,
    verify_view,
)


class WorkspaceControls(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.repository = self.root / "source"
        self.checkout = self.root / "selected"
        self.sibling = self.root / "operational"
        self.repository.mkdir()
        self.git("init", "-q", "-b", "main")
        (self.repository / "app.txt").write_text("initial")
        self.git("add", "app.txt")
        self.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                 "commit", "-qm", "base")
        self.git("worktree", "add", "--detach", str(self.checkout), "HEAD")
        self.git("worktree", "add", "-b", "maintenance", str(self.sibling), "HEAD")
        self.context = self.checkout / "context"
        self.context.mkdir()
        (self.context / "reference").write_text("reference")
        self.sealed = self.root / "sealed"
        self.sealed.write_text("assigned input")
        self.output = self.root / f"{uuid4()}.1.producer"
        self.output.touch(mode=0o600)

    def git(self, *args: str) -> None:
        subprocess.run(["git", "-c", "core.hooksPath=/dev/null", *args],
                       cwd=self.repository, check=True, capture_output=True,
                       env={"HOME": str(self.root), "PATH": os.environ["PATH"], "GIT_CONFIG_NOSYSTEM": "1"})

    def test_failed_reap_preserves_the_retirement_refusal(self) -> None:
        launcher = runpy.run_path(str(Path(__file__).with_name("maister-linux-launcher")))
        retire_error = RuntimeError("exact leaf remains populated")
        reap_error = subprocess.TimeoutExpired("bubblewrap", 3)

        def retire() -> None:
            raise retire_error

        def reap() -> None:
            raise reap_error

        with self.assertRaises(ExceptionGroup) as raised:
            launcher["settle_workload"](retire, reap)
        self.assertEqual(raised.exception.exceptions, (retire_error, reap_error))

    def test_only_selected_checkout_and_one_producer_are_writable(self) -> None:
        for mode in ("worktree", "repo_read", "none"):
            with self.subTest(mode=mode):
                checkout = None if mode == "none" else self.checkout
                grant = WorkspaceGrant(mode, 1, checkout, (self.context,) if checkout else (),
                                       (self.sealed,), (self.output,))
                view = capture_view(grant)
                verify_view(view, 1)
                actual = {item.destination: item for item in view.mounts}
                self.assertEqual([mount.source for mount in view.mounts if mount.writable],
                                 ([self.checkout] if mode == "worktree" else []) + [self.output])
                self.assertEqual("/workspace" in actual, checkout is not None)
                if checkout:
                    self.assertFalse(actual["/workspace/.git"].writable)
                    self.assertFalse(actual["/workspace/context"].writable)
                for forbidden in (self.repository, self.sibling, self.root,
                                  self.repository / ".git", Path("/")):
                    self.assertNotIn(forbidden, {item.source for item in view.mounts})

    def test_gate_rechecks_checkout_and_generation_before_release(self) -> None:
        view = capture_view(WorkspaceGrant("worktree", 4, self.checkout))
        with self.assertRaises(Refused):
            verify_view(view, 5)
        self.checkout.rename(self.root / "original")
        self.sibling.rename(self.checkout)
        with self.assertRaises(Refused):
            verify_view(view, 4)

    def test_same_filesystem_mounts_are_not_checkout_content(self) -> None:
        evidence = "45 31 8:3 / / rw - ext4 /dev/sda3 rw\n"
        check_mounts(self.checkout, evidence)
        with self.assertRaises(Refused):
            check_mounts(self.checkout, evidence + f"46 45 8:3 /source {self.checkout}/nested rw - ext4 /dev/sda3 rw")

    def test_same_inode_changes_to_readonly_grants_invalidate_release(self) -> None:
        grant = WorkspaceGrant("worktree", 1, self.checkout, (self.context,), (self.sealed,))
        for file in (self.checkout / ".git", self.sealed, self.context / "reference"):
            with self.subTest(name=file.name):
                before = file.read_bytes()
                view = capture_view(grant)
                file.write_bytes(before[:-1] + b"x")
                with self.assertRaises(Refused):
                    verify_view(view, 1)
                file.write_bytes(before)

    def test_bad_grants_and_aliases_are_refused_before_release(self) -> None:
        for grant in (
            WorkspaceGrant("none", 1, self.checkout),
            WorkspaceGrant("worktree", 1, self.repository),
            WorkspaceGrant("repo_read", 1, self.checkout, (self.sibling,)),
            WorkspaceGrant("worktree", 1, self.checkout, producers=(self.sealed,)),
            WorkspaceGrant("none", 1, inputs=(self.output,), producers=(self.output,)),
            WorkspaceGrant("none", 1, producers=(self.output, self.output)),
            WorkspaceGrant("worktree", 1, self.checkout, inputs=(self.checkout / "app.txt",)),
        ):
            with self.subTest(grant=grant), self.assertRaises(Refused):
                capture_view(grant)
        workspace = WorkspaceGrant("worktree", 1, self.checkout)
        alias = self.checkout / "alias"
        alias.symlink_to(self.sealed)
        with self.assertRaises(Refused):
            capture_view(workspace)
        alias.unlink()
        os.link(self.sibling / "app.txt", alias)
        with self.assertRaises(Refused):
            capture_view(workspace)

    def test_mount_plan_exposes_no_host_root_or_producer_directory(self) -> None:
        launcher = runpy.run_path(str(Path(__file__).with_name("maister-linux-launcher")))
        view = capture_view(WorkspaceGrant("worktree", 1, self.checkout, (self.context,),
                                           (self.sealed,), (self.output,)))
        command = launcher["sandbox_command"](view, {}, "pass", ())
        args = command[:command.index("--")]
        mounts = {args[i+2]: (arg, args[i+1]) for i, arg in enumerate(args)
                  if arg in ("--bind", "--ro-bind")}
        self.assertEqual(mounts["/workspace"], ("--bind", str(self.checkout)))
        self.assertEqual(mounts["/workspace/.git"], ("--ro-bind", str(self.checkout / ".git")))
        self.assertEqual(mounts["/workspace/context"], ("--ro-bind", str(self.context)))
        self.assertEqual(mounts["/inputs/0"], ("--ro-bind", str(self.sealed)))
        self.assertEqual(mounts["/outputs/" + self.output.name], ("--bind", str(self.output)))
        self.assertTrue(set(mounts).isdisjoint({"/", "/outputs", "/usr", "/usr/bin"}))
        self.assertNotIn(str(self.root), args)

    def test_changed_producer_or_readonly_context_never_inherits_a_grant(self) -> None:
        grant = WorkspaceGrant("worktree", 1, self.checkout, (self.context,), producers=(self.output,))
        view = capture_view(grant)
        self.output.rename(self.root / "previous")
        self.output.touch(mode=0o600)
        with self.assertRaises(Refused):
            verify_view(view, 1)
        next_view = capture_view(grant)
        self.context.rename(self.root / "old")
        self.context.mkdir()
        with self.assertRaises(Refused):
            verify_view(next_view, 1)


if __name__ == "__main__":
    unittest.main()
