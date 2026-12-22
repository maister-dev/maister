"""Portable contract checks for the Ubuntu installed workload preflight."""

from configparser import ConfigParser
from contextlib import redirect_stderr
from dataclasses import replace
from io import StringIO
from pathlib import Path
import runpy
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest


MODULE = runpy.run_path(str(Path(__file__).with_name("qualify-ubuntu-isolation.py")))
Layout = MODULE["Layout"]
validate = MODULE["validate_layout"]
Refused = MODULE["Refused"]
WORKLOAD = MODULE["WORKLOAD"]
CONNECTOR = MODULE["CONNECTOR"]


class UbuntuIsolationLayoutTest(unittest.TestCase):
    def setUp(self):
        self.parent = f"/system.slice/{WORKLOAD}"
        self.connector = f"/system.slice/{CONNECTOR}"
        self.layout = Layout(
            workload={
                "Id": WORKLOAD, "LoadState": "loaded", "ActiveState": "reloading",
                "User": "maister-workload", "Group": "maister-workload",
                "ControlGroup": self.parent, "Delegate": "yes", "DelegateSubgroup": "supervisor",
                "NoNewPrivileges": "yes", "UMask": "0077",
                "ProtectSystem": "strict", "ProtectHome": "yes", "PrivateTmp": "yes",
                "WorkingDirectory": "/var/lib/maister-supervisor-workload",
                "MainPID": "110", "ControlPID": "112",
            },
            connector={
                "Id": CONNECTOR, "LoadState": "loaded", "ActiveState": "active",
                "User": "maister-connector", "ControlGroup": self.connector, "MainPID": "111",
            },
            supervisor_cgroup=f"0::{self.parent}/supervisor\n",
            control_cgroup=f"0::{self.parent}/.control\n",
            connector_cgroup=f"0::{self.connector}\n",
            parent_processes="\n",
            controllers="cpu memory pids io",
            parent_type="domain",
            control_pid=112,
        )

    def test_accepts_the_current_installed_workload_service(self):
        self.assertEqual(str(validate(self.layout)), self.parent)

    def test_requires_the_current_service_and_hardening(self):
        for key, value in (
            ("Id", "maister-supervisor.service"), ("NoNewPrivileges", "no"),
            ("UMask", "0022"), ("ProtectSystem", "full"), ("User", "root"),
            ("ControlGroup", "/system.slice/../maister-supervisor-workload.service"),
            ("Delegate", "no"), ("DelegateSubgroup", "resident"),
        ):
            with self.subTest(key=key), self.assertRaises(Refused):
                validate(replace(self.layout, workload={**self.layout.workload, key: value}))

    def test_qualification_overlay_adds_delegation_without_changing_normal_unit(self):
        scripts = Path(__file__).resolve().parent
        overlay, unit = ConfigParser(), ConfigParser(strict=False)
        overlay.read(scripts / "fixtures/ubuntu-isolation/qualification.conf")
        unit.read(scripts.parent / "deploy/maister-supervisor-workload.service")

        self.assertEqual(dict(overlay["Service"]), {
            "delegate": "cpu memory pids",
            "delegatesubgroup": "supervisor",
            "execreload": "/usr/bin/python3 -I /opt/maister-isolation-qualification/qualify-ubuntu-isolation.py --disposable-installed",
        })
        self.assertNotIn("delegate", unit["Service"])
        self.assertEqual(unit["Service"]["NoNewPrivileges"], "true")
        self.assertEqual(unit["Service"]["UMask"], "0077")
        self.assertEqual(unit["Service"]["ProtectSystem"], "strict")

    def test_embedded_native_probes_compile(self):
        fixture_path = Path(__file__).with_name("fixtures") / "ubuntu-isolation/workspace_probe.py"
        workspace_probe = runpy.run_path(str(fixture_path))
        for name in ("WORKER", "VETO_WORKER"):
            with self.subTest(worker=name):
                compile(workspace_probe[name], name, "exec")
        for name in ("GATE", "PROBE"):
            with self.subTest(worker=name):
                compile(MODULE[name], name, "exec")

    def test_workspace_fixture_preserves_evidence_on_failure(self):
        fixture_path = Path(__file__).with_name("fixtures") / "ubuntu-isolation/workspace_probe.py"
        private_fixture = runpy.run_path(str(fixture_path))["private_fixture"]
        with TemporaryDirectory() as temporary:
            parent = Path(temporary)
            with private_fixture("passing-", parent) as passing:
                (passing / "witness.json").write_text("{}")
            self.assertFalse(passing.exists())
            with redirect_stderr(StringIO()), self.assertRaisesRegex(RuntimeError, "unverified"):
                with private_fixture("failed-", parent) as failed:
                    (failed / "witness.json").write_text("{}")
                    raise RuntimeError("retirement unverified")
            self.assertEqual((failed / "witness.json").read_text(), "{}")

    def test_workspace_fixture_has_independent_linked_git_worktrees(self):
        fixture_path = Path(__file__).with_name("fixtures") / "ubuntu-isolation/workspace_probe.py"
        prepare_fixture = runpy.run_path(str(fixture_path))["prepare_fixture"]
        with TemporaryDirectory() as temporary:
            fixture = prepare_fixture(Path(temporary).resolve())
            self.assertNotEqual(fixture.first, fixture.second)
            self.assertTrue((fixture.first / ".git").read_text().startswith("gitdir: "))
            self.assertTrue((fixture.second / ".git").read_text().startswith("gitdir: "))
            original = (fixture.second / "work.txt").read_text()
            (fixture.first / "work.txt").write_text("changed only in the assigned worktree\n")
            self.assertEqual((fixture.second / "work.txt").read_text(), original)
            self.assertEqual(fixture.sealed_input.stat().st_mode & 0o777, 0o400)

    def test_sealed_revisions_do_not_alias_writable_producers(self):
        fixture_path = Path(__file__).with_name("fixtures") / "ubuntu-isolation/workspace_probe.py"
        probe = runpy.run_path(str(fixture_path))
        with TemporaryDirectory() as temporary:
            fixture = probe["prepare_fixture"](Path(temporary).resolve())
            producers = (probe["allocate_producer"](fixture), probe["allocate_producer"](fixture))
            producers[0].write_bytes(probe["PRODUCED"][0])
            with self.assertRaisesRegex(probe["Refused"], "expected outputs"):
                probe["seal_producers"](fixture, producers, probe["PRODUCED"])
            self.assertEqual(list(fixture.revisions.iterdir()), [])
            producers[1].write_bytes(probe["PRODUCED"][1])
            revision = probe["seal_producers"](fixture, producers, probe["PRODUCED"])
            with self.assertRaises(FileExistsError):
                probe["seal_producers"](fixture, producers, probe["PRODUCED"])
            for producer, sealed, expected in zip(producers, revision, probe["PRODUCED"], strict=True):
                producer.write_bytes(b"changed after sealing")
                self.assertEqual(sealed.read_bytes(), expected)
                self.assertEqual(sealed.stat().st_mode & 0o777, 0o400)

    def test_native_setup_requires_explicit_disposable_invocation(self):
        entry = Path(__file__).with_name("qualify-ubuntu-isolation.py")
        result = subprocess.run([sys.executable, str(entry)], capture_output=True, text=True, timeout=5)

        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(result.stdout, "")
        self.assertIn("explicit disposable installed qualification is required", result.stderr)

    def test_requires_empty_parent_and_actual_kernel_membership(self):
        for snapshot in (
            replace(self.layout, parent_processes="110\n"),
            replace(self.layout, controllers="cpu memory"),
            replace(self.layout, parent_type="threaded"),
            replace(self.layout, supervisor_cgroup=f"0::{self.parent}\n"),
            replace(self.layout, control_cgroup=self.layout.supervisor_cgroup),
            replace(self.layout, control_pid=999),
            replace(self.layout, connector_cgroup=self.layout.supervisor_cgroup),
            replace(self.layout, supervisor_cgroup=f"3:pids:{self.parent}\n"),
        ):
            with self.subTest(snapshot=snapshot), self.assertRaises(Refused):
                validate(snapshot)


if __name__ == "__main__":
    unittest.main()
