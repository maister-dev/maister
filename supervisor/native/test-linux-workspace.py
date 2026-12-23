"""Portable controls for the real Linux view builder. These do not run Bubblewrap."""

import json
import os
from pathlib import Path
import runpy
import socket
import stat
import subprocess
import sys
import tempfile
import time
import types
import unittest
from unittest import mock
from uuid import uuid4

sys.path.insert(0, str(Path(__file__).resolve().parent))

from maister_linux_workspace import (
    Refused,
    WorkspaceGrant,
    capture_view,
    check_mounts,
    grant_from_spec,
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

    def bind_egress_socket(self, path: Path, mode: int = 0o600) -> Path:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.parent.chmod(0o700)
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.addCleanup(sock.close)
        sock.bind(str(path))
        path.chmod(mode)
        return path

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
        nested_dir = self.checkout / "nested"
        nested_dir.mkdir()
        nested_secret = nested_dir / "secret.txt"
        nested_secret.write_text("nested")
        with self.assertRaises(Refused):
            capture_view(WorkspaceGrant("worktree", 1, self.checkout, (nested_secret,)))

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

    def test_unsupported_grant_shapes_and_disallowed_combinations_are_refused(self) -> None:
        egress = self.bind_egress_socket(self.root / "egress" / "egress.sock")
        base_spec: dict[str, object] = {
            "mode": "worktree",
            "generation": 1,
            "checkout": str(self.checkout),
            "protected": [str(self.context)],
            "inputs": [str(self.sealed)],
            "producers": [str(self.output)],
            "network": "none",
            "toolIds": [],
            "mcpIds": [],
            "destinationIds": [],
            "serviceIds": [],
            "readOnlyRootIds": [],
            "writableRootIds": [],
            "hardLimits": [],
        }
        empty_view = capture_view(grant_from_spec(base_spec))
        verify_view(empty_view, 1)

        for field in (
            "toolIds",
            "mcpIds",
            "destinationIds",
            "serviceIds",
            "readOnlyRootIds",
            "writableRootIds",
            "hardLimits",
        ):
            with self.subTest(unsupported_field=field):
                with self.assertRaises(Refused):
                    grant_from_spec({**base_spec, field: ["unexpected"]})
                with self.assertRaises(Refused):
                    grant_from_spec({**base_spec, field: "unexpected"})

        for bad_spec in (
            {**base_spec, "unknownGrant": ["x"]},
            {**base_spec, "network": "public"},
            {**base_spec, "network": "none", "egress_socket": str(egress)},
            {**base_spec, "network": "allowlist"},
            {**base_spec, "mode": "none", "checkout": None, "protected": [str(self.context)]},
            {**base_spec, "mode": "repo_read", "checkout": None, "protected": []},
            {**base_spec, "mode": "worktree", "checkout": None, "protected": []},
        ):
            with self.subTest(bad_spec=bad_spec), self.assertRaises(Refused):
                capture_view(grant_from_spec(bad_spec))

        for bad_grant in (
            WorkspaceGrant("none", 1, protected=(self.context,)),
            WorkspaceGrant("repo_read", 1, checkout=None),
            WorkspaceGrant("worktree", 1, checkout=None),
            WorkspaceGrant("worktree", 1, self.checkout, network="none", egress_socket=egress),
            WorkspaceGrant("worktree", 1, self.checkout, network="allowlist", egress_socket=None),
            WorkspaceGrant("worktree", 1, self.checkout, network="public"),  # type: ignore[arg-type]
        ):
            with self.subTest(bad_grant=bad_grant), self.assertRaises(Refused):
                capture_view(bad_grant)

    def test_valid_egress_socket_mounts_without_exposing_host_parent_directory(self) -> None:
        launcher = runpy.run_path(str(Path(__file__).with_name("maister-linux-launcher")))
        egress_dir = self.root / "egress"
        egress = self.bind_egress_socket(egress_dir / "egress.sock", mode=0o600)
        (egress_dir / "host-secret").write_text("do-not-expose")

        grant = grant_from_spec({
            "mode": "worktree",
            "generation": 2,
            "checkout": str(self.checkout),
            "protected": [str(self.context)],
            "inputs": [str(self.sealed)],
            "producers": [str(self.output)],
            "network": "allowlist",
            "egress_socket": str(egress),
        })
        view = capture_view(grant)
        verify_view(view, 2)

        command = launcher["sandbox_command"](view, {}, "pass", ())
        args = command[:command.index("--")]
        mounts = {args[i + 2]: (arg, args[i + 1]) for i, arg in enumerate(args)
                  if arg in ("--bind", "--ro-bind")}
        self.assertEqual(mounts["/run/maister-egress/egress.sock"], ("--bind", str(egress)))
        self.assertNotIn(str(egress_dir), args)
        self.assertNotIn(str(self.root), args)

        # Verify tmpfs parent /run/maister-egress is mounted with 0700 perms and remounted ro.
        tmpfs_indices = [i for i, arg in enumerate(args) if arg == "--tmpfs" and args[i + 1] == "/run/maister-egress"]
        self.assertEqual(len(tmpfs_indices), 1)
        idx = tmpfs_indices[0]
        self.assertEqual(args[idx - 2:idx], ["--perms", "0700"])
        self.assertIn("/run/maister-egress", [args[i + 1] for i, a in enumerate(args) if a == "--remount-ro"])

        # Offline view without egress_socket must not create /run/maister-egress at all.
        offline_view = capture_view(WorkspaceGrant("none", 1))
        offline_args = launcher["sandbox_command"](offline_view, {}, "pass", ())
        self.assertNotIn("/run/maister-egress", offline_args)

    def test_egress_socket_refuses_non_socket_permissive_symlink_missing_and_tamper(self) -> None:
        egress_dir = self.root / "egress-bad"
        egress_dir.mkdir(mode=0o700)

        regular = egress_dir / "regular.sock"
        regular.write_text("not a socket")
        regular.chmod(0o600)

        sock_660 = self.bind_egress_socket(egress_dir / "group.sock", mode=0o660)
        sock_666 = self.bind_egress_socket(egress_dir / "world.sock", mode=0o666)
        sock_644 = self.bind_egress_socket(egress_dir / "readable.sock", mode=0o644)
        sock_777 = self.bind_egress_socket(egress_dir / "exec.sock", mode=0o777)

        valid = self.bind_egress_socket(egress_dir / "valid.sock", mode=0o600)
        symlink_sock = egress_dir / "link.sock"
        symlink_sock.symlink_to(valid)

        symlink_parent = self.root / "egress-link"
        symlink_parent.symlink_to(egress_dir)
        via_symlink_parent = symlink_parent / "valid.sock"

        missing = egress_dir / "missing.sock"

        in_checkout = self.bind_egress_socket(self.checkout / "inside.sock", mode=0o600)

        public_parent = self.root / "egress-public-parent"
        public_parent.mkdir(mode=0o755)
        public_parent.chmod(0o755)
        sock_in_public_parent = self.bind_egress_socket(public_parent / "egress.sock", mode=0o600)
        public_parent.chmod(0o755)

        for bad_path in (
            regular,
            egress_dir,
            sock_660,
            sock_666,
            sock_644,
            sock_777,
            symlink_sock,
            via_symlink_parent,
            missing,
            sock_in_public_parent,
            self.sealed,
            self.output,
            Path("/run/maister-egress/egress.sock"),
            Path("/var/lib/maister-supervisor-workload/egress.sock"),
        ):
            with self.subTest(bad_path=bad_path), self.assertRaises(Refused):
                capture_view(WorkspaceGrant("none", 1, egress_socket=bad_path))
        with self.assertRaises(Refused):
            capture_view(WorkspaceGrant("worktree", 1, self.checkout, egress_socket=in_checkout))
        in_checkout.unlink()

        # Post-capture chmod or replacement invalidates verify_view before release.
        tampered = self.bind_egress_socket(egress_dir / "tamper.sock", mode=0o600)
        view = capture_view(WorkspaceGrant("none", 1, egress_socket=tampered))
        tampered.chmod(0o660)
        with self.assertRaises(Refused):
            verify_view(view, 1)

        tampered.chmod(0o600)
        view = capture_view(WorkspaceGrant("none", 1, egress_socket=tampered))
        tampered.unlink()
        with self.assertRaises(Refused):
            verify_view(view, 1)

        self.bind_egress_socket(tampered, mode=0o600)
        with self.assertRaises(Refused):
            verify_view(view, 1)

    def test_launcher_enforces_namespaces_caps_no_new_privs_and_private_state(self) -> None:
        launcher = runpy.run_path(str(Path(__file__).with_name("maister-linux-launcher")))
        view = capture_view(WorkspaceGrant("none", 1))
        command = launcher["sandbox_command"](view, {}, "pass", ())
        args = command[:command.index("--")]

        for flag in (
            "--unshare-user",
            "--unshare-pid",
            "--unshare-uts",
            "--unshare-ipc",
            "--unshare-net",
            "--unshare-cgroup",
            "--disable-userns",
            "--assert-userns-disabled",
            "--new-session",
            "--die-with-parent",
            "--as-pid-1",
            "--clearenv",
        ):
            self.assertIn(flag, args)

        pairs = {(args[i], args[i + 1]) for i in range(len(args) - 1)}
        for pair in (
            ("--cap-drop", "ALL"),
            ("--proc", "/proc"),
            ("--dev", "/dev"),
            ("--tmpfs", "/tmp"),
            ("--dir", "/tmp/home"),
            ("--remount-ro", "/"),
            ("--setenv", "HOME"),
            ("--setenv", "TMPDIR"),
            ("--setenv", "PATH"),
            ("--setenv", "LC_ALL"),
        ):
            self.assertIn(pair, pairs)

        gate = launcher["GATE"]
        gate_code = compile(gate, "GATE", "exec")

        def run_gate(
            header_json: str,
            *,
            pid: int = 1,
            uid: int | None = None,
            gid: int | None = None,
            no_new_privs: str = "1",
            cap_eff: str = "0000000000000000",
            ns_suffix: str = "isolated",
            cwd: str = "/workspace",
            home_entries: list[str] | None = None,
            home_mode: int = 0o700,
            egress_entries: list[str] | None = None,
            egress_exists: bool | None = None,
            mount_stat_override: dict[str, tuple[int, int, int, int, bool]] | None = None,
            handshake_byte: bytes = b"1",
        ) -> tuple[list[bytes], tuple[str, list[str], dict[str, str]]]:
            parsed_ns, parsed_mounts, expected_uid, expected_gid = json.loads(header_json)
            actual_uid = expected_uid if uid is None else uid
            actual_gid = expected_gid if gid is None else gid
            stat_map: dict[str, tuple[int, int, int, int, bool]] = {
                entry[0]: (entry[1], entry[2], entry[3], entry[4], entry[5])
                for entry in parsed_mounts
            }
            if mount_stat_override:
                stat_map.update(mount_stat_override)
            has_egress = "/run/maister-egress/egress.sock" in stat_map
            egress_present = has_egress if egress_exists is None else egress_exists
            written: list[bytes] = []
            exec_calls: list[tuple[str, list[str], dict[str, str]]] = []
            status_text = (
                f"Name:\tpython3\nNoNewPrivs:\t{no_new_privs}\n"
                f"CapInh:\t0000000000000000\nCapPrm:\t0000000000000000\n"
                f"CapEff:\t{cap_eff}\nCapBnd:\t0000000000000000\nCapAmb:\t0000000000000000\n"
            )

            def fake_stat(path: str, follow_symlinks: bool = True):
                if path == "/tmp/home":
                    return types.SimpleNamespace(st_dev=1, st_ino=1, st_ctime_ns=1, st_mode=stat.S_IFDIR | home_mode)
                if path in stat_map:
                    dev, ino, ctime_ns, mode, _ = stat_map[path]
                    return types.SimpleNamespace(st_dev=dev, st_ino=ino, st_ctime_ns=ctime_ns, st_mode=mode)
                raise FileNotFoundError(path)

            def fake_statvfs(path: str):
                _, _, _, _, writable = stat_map[path]
                return types.SimpleNamespace(f_flag=0 if writable else os.ST_RDONLY)

            def fake_listdir(path: str = "."):
                if path == "/tmp/home":
                    return [] if home_entries is None else home_entries
                if path == "/run/maister-egress":
                    return ["egress.sock"] if egress_entries is None else egress_entries
                return []

            def fake_lexists(path: str):
                if path == "/run/maister-egress":
                    return egress_present
                return False

            def fake_execve(prog: str, argv: list[str], env: dict[str, str]):
                exec_calls.append((prog, argv, env))

            class _FakeNull:
                def __enter__(self):
                    return self
                def __exit__(self, *_a):
                    return False
                def fileno(self):
                    return 99

            orig_open = open

            def fake_open(path, *a, **kw):
                if path == "/dev/null":
                    return _FakeNull()
                return orig_open(path, *a, **kw)

            with (
                mock.patch.object(sys, "argv", ["GATE", header_json, "pass", "arg1"]),
                mock.patch.dict(os.environ, {"HOME": "/tmp/home"}, clear=False),
                mock.patch.object(os, "getpid", return_value=pid),
                mock.patch.object(os, "getuid", return_value=actual_uid),
                mock.patch.object(os, "getgid", return_value=actual_gid),
                mock.patch.object(os, "getcwd", return_value=cwd),
                mock.patch.object(os, "stat", side_effect=fake_stat),
                mock.patch.object(os, "statvfs", side_effect=fake_statvfs),
                mock.patch.object(os, "listdir", side_effect=fake_listdir),
                mock.patch.object(os.path, "lexists", side_effect=fake_lexists),
                mock.patch.object(os, "readlink", side_effect=lambda p: f"ns:[{p.rsplit('/', 1)[-1]}-{ns_suffix}]"),
                mock.patch.object(os, "write", side_effect=lambda _fd, data: (written.append(data), len(data))[1]),
                mock.patch.object(os, "read", return_value=handshake_byte),
                mock.patch.object(os, "dup2"),
                mock.patch.object(os, "execve", side_effect=fake_execve),
                mock.patch.object(Path, "read_text", return_value=status_text),
                mock.patch("builtins.open", side_effect=fake_open),
            ):
                exec(gate_code, {})
            self.assertEqual(len(exec_calls), 1)
            return written, exec_calls[0]

        # Verify evidence entries carry the 6-tuple (destination, device, inode, ctime_ns, mode, writable).
        egress = self.bind_egress_socket(self.root / "egress-evidence" / "egress.sock", mode=0o600)
        egress_view = capture_view(WorkspaceGrant("none", 1, egress_socket=egress, network="allowlist"))
        egress_command = launcher["sandbox_command"](egress_view, {}, "pass", ())
        egress_header_json = egress_command[egress_command.index(gate) + 1]
        header = json.loads(egress_header_json)
        self.assertEqual(len(header[1]), 1)
        self.assertEqual(len(header[1][0]), 6)

        # Execute GATE with valid allowlist view -> emits readiness 'R' and execs target.
        written, exec_call = run_gate(egress_header_json)
        self.assertEqual(written, [b"R"])
        self.assertEqual(exec_call[0], "/usr/bin/python3")

        # Execute GATE refusal cases -> every security boundary mismatch exits 125 before exec.
        dest, dev, ino, ctime_ns, mode, writable = header[1][0]
        for label, overrides in (
            ("no_new_privs_zero", {"no_new_privs": "0"}),
            ("non_zero_cap_eff", {"cap_eff": "0000000000000001"}),
            ("wrong_uid", {"uid": os.getuid() + 1}),
            ("wrong_pid", {"pid": 2}),
            ("wrong_cwd", {"cwd": "/"}),
            ("ctime_tampered", {"mount_stat_override": {dest: (dev, ino, ctime_ns + 1, mode, writable)}}),
            ("mode_tampered", {"mount_stat_override": {dest: (dev, ino, ctime_ns, stat.S_IFSOCK | 0o644, writable)}}),
            ("not_a_socket", {"mount_stat_override": {dest: (dev, ino, ctime_ns, stat.S_IFREG | 0o600, writable)}}),
            ("readonly_mount", {"mount_stat_override": {dest: (dev, ino, ctime_ns, mode, False)}}),
            ("extra_egress_entry", {"egress_entries": ["egress.sock", "extra"]}),
            ("bad_handshake", {"handshake_byte": b"0"}),
        ):
            with self.subTest(gate_refusal=label), self.assertRaises(SystemExit) as raised:
                run_gate(egress_header_json, **overrides)
            self.assertEqual(raised.exception.code, 125)

        offline_command = launcher["sandbox_command"](view, {}, "pass", ())
        offline_header_json = offline_command[offline_command.index(gate) + 1]
        with self.assertRaises(SystemExit) as offline_raised:
            run_gate(offline_header_json, egress_exists=True)
        self.assertEqual(offline_raised.exception.code, 125)

        # Forged view claiming an egress_socket without the corresponding mount must fail.
        forged_view = type(view)(
            WorkspaceGrant("none", 1, egress_socket=egress),
            view.mounts,
            view.content,
        )
        with self.assertRaises(Refused):
            launcher["sandbox_command"](forged_view, {}, "pass", ())

    def test_egress_socket_and_producer_refuse_same_inode_recreation_after_capture(self) -> None:
        egress_dir = self.root / "egress-reuse"
        egress_dir.mkdir(mode=0o700)
        sock_path = egress_dir / "egress.sock"

        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.bind(str(sock_path))
        sock_path.chmod(0o600)
        sock.close()

        view = capture_view(WorkspaceGrant("none", 1, egress_socket=sock_path, producers=(self.output,)))

        # Close/unlink/recreate socket and unlink/recreate producer at the same paths.
        # On overlayfs/tmpfs this reuses st_dev + st_ino while advancing st_ctime_ns
        # (pause past one coarse kernel timer tick on tmpfs).
        time.sleep(0.02)
        sock_path.unlink()
        replacement = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.addCleanup(replacement.close)
        replacement.bind(str(sock_path))
        sock_path.chmod(0o600)
        with self.assertRaises(Refused):
            verify_view(view, 1)

        # Restore socket view on fresh capture, then unlink and recreate producer at the same path.
        view_with_producer = capture_view(
            WorkspaceGrant("none", 1, egress_socket=sock_path, producers=(self.output,))
        )
        time.sleep(0.02)
        self.output.unlink()
        self.output.touch(mode=0o600)
        with self.assertRaises(Refused):
            verify_view(view_with_producer, 1)


if __name__ == "__main__":
    unittest.main()
