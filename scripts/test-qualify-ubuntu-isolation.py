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
from unittest import mock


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
            replace(self.layout, controllers="cpu pids"),
            replace(self.layout, controllers="memory pids"),
            replace(self.layout, controllers=""),
            replace(self.layout, parent_type="threaded"),
            replace(self.layout, supervisor_cgroup=f"0::{self.parent}\n"),
            replace(self.layout, control_cgroup=self.layout.supervisor_cgroup),
            replace(self.layout, control_pid=999),
            replace(self.layout, connector_cgroup=self.layout.supervisor_cgroup),
            replace(self.layout, supervisor_cgroup=f"3:pids:{self.parent}\n"),
        ):
            with self.subTest(snapshot=snapshot), self.assertRaises(Refused):
                validate(snapshot)

    def test_connector_must_live_outside_delegated_workload_subtree(self):
        nested_connector = f"{self.parent}/{CONNECTOR}"
        subgroup_connector = f"{self.parent}/supervisor/{CONNECTOR}"
        nested_workload = f"{self.connector}/{WORKLOAD}"
        for snapshot in (
            replace(
                self.layout,
                connector={**self.layout.connector, "ControlGroup": nested_connector},
                connector_cgroup=f"0::{nested_connector}\n",
            ),
            replace(
                self.layout,
                connector={**self.layout.connector, "ControlGroup": subgroup_connector},
                connector_cgroup=f"0::{subgroup_connector}\n",
            ),
            replace(
                self.layout,
                workload={**self.layout.workload, "ControlGroup": nested_workload},
                supervisor_cgroup=f"0::{nested_workload}/supervisor\n",
                control_cgroup=f"0::{nested_workload}/.control\n",
            ),
            replace(
                self.layout,
                connector={**self.layout.connector, "User": "maister-workload"},
            ),
            replace(
                self.layout,
                connector={**self.layout.connector, "ActiveState": "inactive"},
            ),
            replace(
                self.layout,
                connector={**self.layout.connector, "MainPID": self.layout.workload["MainPID"]},
            ),
            replace(
                self.layout,
                connector={**self.layout.connector, "MainPID": self.layout.workload["ControlPID"]},
            ),
        ):
            with self.subTest(snapshot=snapshot), self.assertRaises(Refused):
                validate(snapshot)

    def test_upgrade_preserves_dropin_and_operator_workload_env(self):
        repo = Path(__file__).resolve().parent.parent
        unit = ConfigParser(strict=False)
        unit.read(repo / "deploy/maister-supervisor-workload.service")
        connector_unit = ConfigParser(strict=False)
        connector_unit.read(repo / "deploy/maister-supervisor-connector.service")
        overlay = ConfigParser(strict=False)
        overlay.read(Path(__file__).with_name("fixtures") / "ubuntu-isolation/qualification.conf")

        service = unit["Service"]
        self.assertEqual(service["NoNewPrivileges"], "true")
        self.assertEqual(service["UMask"], "0077")
        self.assertEqual(service["ProtectSystem"], "strict")
        self.assertEqual(service["ProtectHome"], "true")
        self.assertEqual(service["PrivateTmp"], "true")
        self.assertEqual(service["WorkingDirectory"], "/var/lib/maister-supervisor-workload")
        self.assertEqual(service["EnvironmentFile"], "-/etc/maister-supervisor/workload.env")
        for key in ("delegate", "delegatesubgroup", "execreload"):
            self.assertNotIn(key, service)

        # Operator workload.env stays isolated from the connector unit.
        self.assertNotIn("workload.env", connector_unit["Service"].get("EnvironmentFile", ""))

        # Simulate systemd drop-in overlay merge over the upgraded base unit:
        # base hardening and EnvironmentFile are preserved across upgrades.
        merged = {**dict(service), **dict(overlay["Service"])}
        self.assertEqual(merged["nonewprivileges"], "true")
        self.assertEqual(merged["umask"], "0077")
        self.assertEqual(merged["environmentfile"], "-/etc/maister-supervisor/workload.env")
        self.assertEqual(merged["delegate"], "cpu memory pids")
        self.assertEqual(merged["delegatesubgroup"], "supervisor")

        # Template substitution preserves unit hardening, EnvironmentFile, and drop-in compatibility.
        for unit_name, template in (("workload", unit), ("connector", connector_unit)):
            raw_text = (repo / f"deploy/maister-supervisor-{unit_name}.service").read_text(encoding="utf8")
            substituted = (
                raw_text
                .replace("@MAISTER_NODE@", "/usr/local/bin/node")
                .replace("@MAISTER_NODE_BIN@", "/usr/local/bin")
            )
            parsed = ConfigParser(strict=False)
            parsed.read_string(substituted)
            self.assertEqual(parsed["Service"]["ExecStart"].split()[0], "/usr/local/bin/node")
            if unit_name == "workload":
                self.assertEqual(parsed["Service"]["EnvironmentFile"], "-/etc/maister-supervisor/workload.env")
            else:
                self.assertNotIn("workload.env", parsed["Service"].get("EnvironmentFile", ""))

        # Merged upgraded workload unit + drop-in overlay still satisfies validate_layout().
        upgraded_workload = {
            **self.layout.workload,
            "NoNewPrivileges": "yes" if merged["nonewprivileges"] == "true" else merged["nonewprivileges"],
            "UMask": merged["umask"],
            "ProtectSystem": merged["protectsystem"],
            "ProtectHome": "yes" if merged["protecthome"] == "true" else merged["protecthome"],
            "PrivateTmp": "yes" if merged["privatetmp"] == "true" else merged["privatetmp"],
            "WorkingDirectory": merged["workingdirectory"],
            "Delegate": "yes",
            "DelegateSubgroup": merged["delegatesubgroup"],
        }
        self.assertEqual(str(validate(replace(self.layout, workload=upgraded_workload))), self.parent)

        # CLI invocations validate arguments and fail closed without root privileges.
        installer_cli = repo / "deploy/maister-supervisor.mjs"
        for argv, expected_code, expected_stderr in (
            (["install-service"], 1, "install-service requires --release-dir and --verification-key"),
            (
                ["install-service", "--release-dir", "/tmp/rel", "--verification-key", "/tmp/key.pem", "--build-id", "bad-uuid"],
                1,
                "Provide the build UUID",
            ),
            (
                ["install-service", "--release-dir", "/tmp/rel", "--verification-key", "/tmp/key.pem"],
                1,
                "Service management requires",
            ),
        ):
            with self.subTest(argv=argv):
                res = subprocess.run(
                    ["node", str(installer_cli), *argv],
                    capture_output=True,
                    text=True,
                    timeout=10,
                )
                self.assertEqual(res.returncode, expected_code, res.stderr)
                self.assertIn(expected_stderr, res.stderr)

    def test_delegated_controllers_and_idle_parent_refusals(self):
        require_idle = MODULE["require_idle_qualification_parent"]
        delegated_controllers = MODULE["delegated_controllers"]
        populated = MODULE["populated"]

        with TemporaryDirectory() as temporary:
            parent = Path(temporary)
            (parent / "supervisor").mkdir()
            (parent / ".control").mkdir()
            (parent / "cgroup.procs").write_text("\n", encoding="ascii")
            (parent / "cgroup.subtree_control").write_text("", encoding="ascii")

            with self.assertRaisesRegex(Refused, "unrelated or retained child"):
                (parent / "retained-scope").mkdir()
                try:
                    require_idle(parent, {"supervisor", ".control"})
                finally:
                    (parent / "retained-scope").rmdir()

            (parent / "cgroup.procs").write_text("4242\n", encoding="ascii")
            with self.assertRaisesRegex(Refused, "populated"):
                require_idle(parent, {"supervisor", ".control"})
            (parent / "cgroup.procs").write_text("\n", encoding="ascii")

            # Missing cpu/memory/pids controller in cgroup.subtree_control fails closed.
            for partial in ("cpu memory\n", "cpu pids\n", "memory pids\n", "\n"):
                (parent / "cgroup.subtree_control").write_text(partial, encoding="ascii")
                with (
                    self.subTest(partial=partial),
                    mock.patch.dict(delegated_controllers.__wrapped__.__globals__, {"write_control": lambda *_args: None}),
                    self.assertRaisesRegex(Refused, "could not be enabled"),
                ):
                    with delegated_controllers(parent, {"supervisor", ".control"}):
                        self.fail("Missing delegated controllers must be refused")

            # Already-enabled controllers pass when parent is idle.
            (parent / "cgroup.subtree_control").write_text("cpu memory pids\n", encoding="ascii")
            with delegated_controllers(parent, {"supervisor", ".control"}):
                pass

            (parent / "cgroup.events").write_text("populated 1\nfrozen 0\n", encoding="ascii")
            self.assertTrue(populated(parent))
            (parent / "cgroup.events").write_text("populated 0\nfrozen 0\n", encoding="ascii")
            self.assertFalse(populated(parent))
            (parent / "cgroup.events").write_text("frozen 0\n", encoding="ascii")
            with self.assertRaisesRegex(Refused, "population is unavailable"):
                populated(parent)


if __name__ == "__main__":
    unittest.main()
