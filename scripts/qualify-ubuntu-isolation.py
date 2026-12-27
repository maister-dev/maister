#!/usr/bin/python3 -I
"""T25 probe for the installed workload service of a disposable Ubuntu 24.04 guest."""

import argparse
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from hashlib import sha256
import json
import os
from pathlib import Path, PurePosixPath
import re
import runpy
import stat
import subprocess
import sys
from uuid import uuid4

WORKLOAD = "maister-supervisor-workload.service"
CONNECTOR = "maister-supervisor-connector.service"
CONTROLLERS = {"cpu", "memory", "pids"}
CGROUP_MOUNT = Path("/sys/fs/cgroup")
PROFILE = "maister-test-bwrap (unconfined)"
NAMESPACES = ("user", "mnt", "net", "pid", "ipc", "uts", "cgroup")
LIMITS = {"cpu.max": "20000 100000", "memory.max": "134217728", "pids.max": "16"}
PYTHON = "/usr/bin/python3"
BWRAP = "/usr/bin/bwrap"
ENVIRONMENT = {"LANG": "C", "PATH": "/usr/bin:/bin"}

# Port the donor's bounded, disposable controller and unprivileged namespace
# checks. The current service account already owns its delegated subtree.
# Donor: 4c52f6b4fc59b315366dc8035225a120cd465a18.


class Refused(RuntimeError):
    """The installed host did not establish an isolation prerequisite."""


@dataclass(frozen=True)
class Layout:
    workload: dict[str, str]
    connector: dict[str, str]
    supervisor_cgroup: str
    control_cgroup: str
    connector_cgroup: str
    parent_processes: str
    controllers: str
    parent_type: str
    control_pid: int


def require(condition: bool, reason: str) -> None:
    if not condition:
        raise Refused(reason)


def canonical_group(value: str, unit: str) -> PurePosixPath:
    group = PurePosixPath(value)
    require(
        bool(re.fullmatch(r"/[a-zA-Z0-9_./:-]+", value))
        and str(group) == value
        and ".." not in group.parts
        and group.name == unit,
        "systemd did not report the exact canonical service cgroup",
    )
    return group


def main_pid(properties: dict[str, str], name: str = "MainPID") -> int:
    value = properties.get(name, "")
    require(bool(re.fullmatch(r"[1-9][0-9]{0,9}", value)), f"missing systemd {name}")
    pid = int(value)
    require(1 < pid <= 2147483647, f"invalid systemd {name}")
    return pid


def validate_layout(value: Layout) -> PurePosixPath:
    workload, connector = value.workload, value.connector
    for key, expected in {
        "Id": WORKLOAD,
        "LoadState": "loaded",
        "User": "maister-workload",
        "Group": "maister-workload",
        "Delegate": "yes",
        "DelegateSubgroup": "supervisor",
        "NoNewPrivileges": "yes",
        "UMask": "0077",
        "ProtectSystem": "strict",
        "ProtectHome": "yes",
        "PrivateTmp": "yes",
        "WorkingDirectory": "/var/lib/maister-supervisor-workload",
    }.items():
        require(workload.get(key) == expected, f"workload service requires {key}={expected}")
    require(workload.get("ActiveState") == "reloading", "probe must run as the installed service reload control process")
    require(
        main_pid(workload, "ControlPID") == value.control_pid
        and main_pid(workload) != value.control_pid,
        "probe is not the registered workload service control process",
    )
    require(
        connector.get("Id") == CONNECTOR
        and connector.get("User") == "maister-connector"
        and connector.get("ActiveState") == "active"
        and connector.get("LoadState") == "loaded"
        and main_pid(connector) not in (main_pid(workload), value.control_pid),
        "connector identity is unavailable or aliases the workload service",
    )

    parent = canonical_group(workload.get("ControlGroup", ""), WORKLOAD)
    connector_group = canonical_group(connector.get("ControlGroup", ""), CONNECTOR)
    require(
        parent not in connector_group.parents
        and connector_group not in parent.parents
        and value.connector_cgroup.strip() == f"0::{connector_group}",
        "connector is not outside the workload delegation",
    )
    require(
        value.supervisor_cgroup.strip() == f"0::{parent}/supervisor"
        and value.control_cgroup.strip() == f"0::{parent}/.control",
        "supervisor or control process does not occupy its own cgroup v2 leaf",
    )
    require(not value.parent_processes.strip(), "delegated controller parent is populated")
    require(value.parent_type.strip() == "domain", "delegated cgroup is not a domain")
    require(CONTROLLERS.issubset(value.controllers.split()), "missing delegated cpu, memory or pids controller")
    return parent


def run(*args: str) -> str:
    return subprocess.run(args, check=True, timeout=5, text=True, env=ENVIRONMENT,
                          stdin=subprocess.DEVNULL, capture_output=True).stdout


def read(path: Path) -> str:
    with path.open(encoding="ascii") as source:
        text = source.read(16_385)
    require(len(text) <= 16_384, "native preflight record exceeds its bound")
    return text


def properties(unit: str) -> dict[str, str]:
    fields = (
        "Id", "LoadState", "ActiveState", "User", "Group", "MainPID", "ControlPID",
        "ControlGroup", "Delegate", "DelegateSubgroup", "NoNewPrivileges", "UMask",
        "ProtectSystem", "ProtectHome", "PrivateTmp", "WorkingDirectory",
    )
    output = run("/usr/bin/systemctl", "show", "--no-pager",
                 *[f"--property={field}" for field in fields], unit)
    return dict(line.split("=", 1) for line in output.splitlines())


def proc(pid: int, name: str) -> Path:
    return Path("/proc") / str(pid) / name


def snapshot() -> tuple[Layout, Path]:
    workload, connector = properties(WORKLOAD), properties(CONNECTOR)
    parent = canonical_group(workload.get("ControlGroup", ""), WORKLOAD)
    directory = CGROUP_MOUNT / str(parent).lstrip("/")
    require(directory.resolve(strict=True) == directory, "delegated cgroup identity is ambiguous")
    return Layout(
        workload, connector, read(proc(main_pid(workload), "cgroup")),
        read(proc(os.getpid(), "cgroup")), read(proc(main_pid(connector), "cgroup")),
        read(directory / "cgroup.procs"), read(directory / "cgroup.controllers"),
        read(directory / "cgroup.type"), os.getpid(),
    ), directory


def status(pid: int) -> dict[str, str]:
    return dict(line.split(":\t", 1) for line in read(proc(pid, "status")).splitlines() if ":\t" in line)


def require_service_process(pid: int, uid: int, gid: int) -> None:
    observed = status(pid)
    require(observed.get("Uid", "").split() == [str(uid)] * 4, "wrong native workload UID")
    require(observed.get("Gid", "").split() == [str(gid)] * 4, "wrong native workload GID")
    require(observed.get("NoNewPrivs") == "1", "native workload did not inherit NoNewPrivileges")
    require(observed.get("Umask") == "0077", "native workload did not inherit private umask")


def process_start(pid: int) -> str:
    stat_record = read(proc(pid, "stat"))
    _name, separator, remainder = stat_record.rpartition(") ")
    fields = remainder.split()
    # The remainder starts at Linux procfs field 3; starttime is field 22.
    require(bool(separator) and len(fields) > 19 and fields[19].isdigit(), "process birth is unavailable")
    return fields[19]


@dataclass(frozen=True)
class InstalledBuild:
    build_id: str
    revision: str
    archive_digest: str
    target: str


def verify_installed_node(pid: int) -> InstalledBuild:
    install = Path("/opt/maister-supervisor/current")
    release = install.resolve(strict=True)
    info = release.lstat()
    require(
        release.parent == install.parent / "releases"
        and info.st_uid == 0 and info.st_mode & 0o022 == 0,
        "installed release is not in the original protected release directory",
    )
    arguments = read(proc(pid, "cmdline")).rstrip("\0").split("\0")
    node = read(release / "node.path").strip()
    require(
        arguments == [node, str(install / "supervisor/dist/main.js"), "--workload-socket"]
        and proc(pid, "exe").resolve(strict=True) == Path(node).resolve(strict=True),
        "service PID is not the expected installed supervisor entry point",
    )
    manifest = json.loads(read(release / "supervisor/release-manifest.json"))
    require(isinstance(manifest, dict), "installed release manifest is invalid")
    build_id, revision, target = (manifest.get(key) for key in ("buildId", "revision", "target"))
    archive_digest = read(release / "archive.sha256").strip()
    arch = {"x86_64": "x64", "aarch64": "arm64"}.get(os.uname().machine)
    require(
        isinstance(build_id, str) and build_id == release.name
        and bool(re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", build_id))
        and isinstance(revision, str) and bool(re.fullmatch(r"[0-9a-f]{40}", revision))
        and bool(re.fullmatch(r"[0-9a-f]{64}", archive_digest))
        and arch is not None and target == f"linux-{arch}",
        "installed release identifiers are unavailable or inconsistent",
    )
    return InstalledBuild(build_id, revision, archive_digest, target)


def verify_guest() -> None:
    require(sys.platform == "linux", "native workload qualification requires Ubuntu Linux")
    release = read(Path("/etc/os-release")).splitlines()
    require("ID=ubuntu" in release and 'VERSION_ID="24.04"' in release, "native workload qualification requires Ubuntu 24.04")
    require(read(Path("/sys/module/apparmor/parameters/enabled")).strip() == "Y", "AppArmor is unavailable")
    require(
        read(Path("/proc/sys/kernel/apparmor_restrict_unprivileged_userns")).strip() == "1",
        "Ubuntu unprivileged user namespace restriction is unavailable",
    )
    require(run("/usr/bin/stat", "-f", "-c", "%T", str(CGROUP_MOUNT)).strip() == "cgroup2fs", "cgroup v2 is unavailable")
    require(os.getuid() == os.geteuid() and os.getuid() != 0, "qualification must execute as the non-root workload user")
    executable = Path(BWRAP)
    info = executable.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_mode & 0o6022 == 0,
            "Bubblewrap must be a protected distribution executable without setuid")
    require("security.capability" not in os.listxattr(executable), "Bubblewrap has privileged file capabilities")
    require("--assert-userns-disabled" in run(BWRAP, "--help"), "Bubblewrap cannot prove nested user namespace denial")


GATE = """
import os, sys
if sys.stdin.buffer.read(1) != b"1":
    raise SystemExit(125)
os.execve(sys.argv[1], sys.argv[1:], os.environ)
"""


PROBE = """
import json, os, sys
from pathlib import Path
expected = json.loads(sys.argv[1])
observed = {ns: os.readlink("/proc/self/ns/" + ns) for ns in expected["namespaces"]}
if any(observed[key] == value for key, value in expected["namespaces"].items()):
    raise SystemExit("missing private namespace")
if os.getuid() != expected["uid"] or os.getgid() != expected["gid"]:
    raise SystemExit("unexpected sandbox UID or GID")
status = dict(line.split(":\t", 1) for line in Path("/proc/self/status").read_text().splitlines() if ":\t" in line)
if status["NoNewPrivs"] != "1" or any(int(status[key], 16) for key in ("CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb")):
    raise SystemExit("sandbox privilege check failed")
if Path("/proc/self/attr/current").read_text().strip() != expected["profile"]:
    raise SystemExit("unexpected Bubblewrap AppArmor profile")
if Path("/usr/bin/bwrap").exists():
    raise SystemExit("Bubblewrap is visible in the sandbox")
if Path("/var/lib/maister-supervisor-workload").exists() or Path("/var/lib/maister-supervisor-connector").exists():
    raise SystemExit("service state is visible in the sandbox")
print("isolated")
"""


def write_control(directory: int, key: str, value: str) -> None:
    fd = os.open(key, os.O_WRONLY | os.O_NOFOLLOW, dir_fd=directory)
    with os.fdopen(fd, "w", encoding="ascii") as sink:
        sink.write(value)


def populated(path: Path) -> bool:
    events = dict(line.split() for line in read(path / "cgroup.events").splitlines())
    state = events.get("populated")
    require(state in ("0", "1"), "owned cgroup population is unavailable")
    return state == "1"


def require_idle_qualification_parent(parent: Path, leaves: set[str]) -> None:
    require({entry.name for entry in parent.iterdir() if entry.is_dir()} == leaves,
            "delegation includes an unrelated or retained child; preserve it for recovery")
    require(not read(parent / "cgroup.procs").strip(), "delegated controller parent is populated")


@contextmanager
def delegated_controllers(parent: Path, leaves: set[str]) -> Iterator[None]:
    require_idle_qualification_parent(parent, leaves)
    initial = set(read(parent / "cgroup.subtree_control").split())
    added = CONTROLLERS - initial
    handle = os.open(parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        if added:
            write_control(handle, "cgroup.subtree_control", " ".join(f"+{name}" for name in sorted(added)))
        require(CONTROLLERS.issubset(read(parent / "cgroup.subtree_control").split()),
                "delegated cpu, memory or pids controller could not be enabled")
        yield
    finally:
        try:
            if added:
                require_idle_qualification_parent(parent, leaves)
                enabled = set(read(parent / "cgroup.subtree_control").split())
                newly_enabled = enabled & added
                if newly_enabled:
                    write_control(handle, "cgroup.subtree_control", " ".join(f"-{name}" for name in sorted(newly_enabled)))
                require(set(read(parent / "cgroup.subtree_control").split()) == initial,
                        "delegated controllers did not return to their original state")
        finally:
            os.close(handle)


@contextmanager
def workloads_parent(path: Path) -> Iterator[Path]:
    created = False
    try:
        observed = path.lstat()
    except FileNotFoundError:
        path.mkdir(mode=0o700)
        created = True
        observed = path.lstat()
    require(stat.S_ISDIR(observed.st_mode) and observed.st_uid == os.getuid()
            and observed.st_mode & 0o022 == 0, "workloads parent is not the delegated owner's directory")
    try:
        yield path
    finally:
        if created:
            linked = path.lstat()
            require((linked.st_dev, linked.st_ino) == (observed.st_dev, observed.st_ino),
                    "workloads parent identity changed before cleanup")
            path.rmdir()


def run_native(parent: Path, group: PurePosixPath, uid: int, gid: int) -> None:
    expected = {
        "namespaces": {ns: os.readlink(f"/proc/self/ns/{ns}") for ns in NAMESPACES},
        "uid": uid, "gid": gid, "profile": PROFILE,
    }
    leaf = parent / ("qualification-" + uuid4().hex)
    leaf.mkdir(mode=0o700)
    try:
        handle = os.open(leaf, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except OSError:
        leaf.rmdir()
        raise
    child: subprocess.Popen[bytes] | None = None
    try:
        owned_identity = os.fstat(handle)
        for key, value in LIMITS.items():
            write_control(handle, key, value)
            require(read(leaf / key).strip() == value, f"owned cgroup did not apply {key}")
        python = Path(PYTHON).resolve(strict=True)
        lib64 = (
            ["--ro-bind", "/usr/lib64", "/usr/lib64", "--symlink", "usr/lib64", "/lib64"]
            if Path("/usr/lib64").is_dir() else []
        )
        command = [
            BWRAP, "--unshare-user", "--unshare-pid", "--unshare-ipc", "--unshare-uts",
            "--unshare-net", "--unshare-cgroup", "--die-with-parent", "--disable-userns",
            "--assert-userns-disabled", "--cap-drop", "ALL", "--new-session", "--clearenv",
            "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
            "--ro-bind", str(python), PYTHON, "--ro-bind", "/usr/lib", "/usr/lib",
            "--symlink", "usr/lib", "/lib", *lib64,
            "--chdir", "/", "--", PYTHON, "-I", "-c", PROBE, json.dumps(expected),
        ]
        child = subprocess.Popen([PYTHON, "-I", "-c", GATE, *command], env=ENVIRONMENT,
                                 stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        write_control(handle, "cgroup.procs", str(child.pid))
        require(read(proc(child.pid, "cgroup")).strip() == f"0::{group}/{leaf.name}",
                "gated probe did not enter its owned leaf")
        stdout, stderr = child.communicate(input=b"1", timeout=8)
        require(child.returncode == 0 and stdout == b"isolated\n",
                f"Bubblewrap namespace preflight failed (status {child.returncode}): {stderr[:512].decode(errors='replace').strip()}")
    finally:
        try:
            if populated(leaf):
                write_control(handle, "cgroup.kill", "1")
            if child is not None and child.poll() is None:
                # A placement failure can leave the gated child in its original control leaf.
                if child.stdin is not None:
                    child.stdin.close()
                child.wait(timeout=5)
            require(not populated(leaf), "qualification cgroup did not retire")
            linked_identity = leaf.lstat()
            require((linked_identity.st_dev, linked_identity.st_ino) == (owned_identity.st_dev, owned_identity.st_ino),
                    "qualification cgroup identity changed before cleanup")
            leaf.rmdir()
        finally:
            os.close(handle)


QUALIFICATION_ROOT = Path("/opt/maister-isolation-qualification")
WORKSPACE_ARTIFACTS = (
    "workspace_probe.py", "maister-linux-launcher", "maister_linux_scope.py",
    "maister_linux_workspace.py",
)


def staged_file_identities(root: Path) -> dict[str, str]:
    require(root.resolve(strict=True) == root, "workspace qualification directory is redirected")
    for directory in (root, root.parent):
        info = directory.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and info.st_mode & 0o022 == 0,
                "workspace qualification directory is not protected")
    files = {}
    for name in WORKSPACE_ARTIFACTS:
        path = root / name
        info = path.lstat()
        require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_nlink == 1
                and info.st_mode & 0o6022 == 0 and 0 < info.st_size <= 256 * 1024,
                f"workspace qualification artifact is not protected: {name}")
        files[name] = sha256(path.read_bytes()).hexdigest()
    return files


def run_workspace_cases(parent: Path) -> dict[str, object]:
    staged = staged_file_identities(QUALIFICATION_ROOT)
    prior_path = list(sys.path)
    sys.path.insert(0, str(QUALIFICATION_ROOT))
    try:
        probe = runpy.run_path(str(QUALIFICATION_ROOT / "workspace_probe.py"))
        launcher = runpy.run_path(str(QUALIFICATION_ROOT / "maister-linux-launcher"))
        workspace = probe["qualify_workspace"](parent, launcher["run_workload"])
        lifetime = probe["qualify_scope_lifetime"](parent)
    finally:
        sys.path[:] = prior_path
    require(staged_file_identities(QUALIFICATION_ROOT) == staged,
            "workspace qualification artifacts changed during the probe")
    return {**workspace, **lifetime, "workspaceArtifacts": staged}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--disposable-installed", action="store_true",
                        help="run only on a disposable Ubuntu guest from the installed service reload control")
    args = parser.parse_args()
    require(args.disposable_installed, "explicit disposable installed qualification is required")
    verify_guest()
    observed, root = snapshot()
    group = validate_layout(observed)
    uid, gid = int(run("/usr/bin/id", "-u", "maister-workload")), int(run("/usr/bin/id", "-g", "maister-workload"))
    connector_uid = int(run("/usr/bin/id", "-u", "maister-connector"))
    require(0 < connector_uid != uid and status(main_pid(observed.connector)).get("Uid", "").split() == [str(connector_uid)] * 4,
            "connector is not running under its separate installed identity")
    require(uid == os.getuid() and gid == os.getgid(), "probe does not run under the installed workload account")
    require_service_process(os.getpid(), uid, gid)
    require_service_process(main_pid(observed.workload), uid, gid)
    supervisor_pid, connector_pid = main_pid(observed.workload), main_pid(observed.connector)
    build = verify_installed_node(supervisor_pid)
    original_starts = (process_start(supervisor_pid), process_start(connector_pid))
    original_root = root.stat()
    workloads = root / "workloads"
    existing = {"supervisor", ".control"}
    if workloads.is_dir():
        existing.add(workloads.name)
    with delegated_controllers(root, existing):
        with workloads_parent(workloads) as intermediate:
            with delegated_controllers(intermediate, set()):
                run_native(intermediate, group / "workloads", uid, gid)
                workspace = run_workspace_cases(intermediate)
    final, final_root = snapshot()
    final_identity = final_root.stat()
    require(
        final == observed
        and (final_identity.st_dev, final_identity.st_ino) == (original_root.st_dev, original_root.st_ino)
        and original_starts == (process_start(supervisor_pid), process_start(connector_pid))
        and build == verify_installed_node(supervisor_pid),
        "installed service identity changed during qualification",
    )
    print(json.dumps({"service": WORKLOAD, "delegatedControllers": sorted(CONTROLLERS),
                      "profile": PROFILE, "nativeNamespaces": True, "probeRetired": True,
                      "buildId": build.build_id, "revision": build.revision,
                      "archiveDigest": build.archive_digest, "target": build.target,
                      **workspace}))


if __name__ == "__main__":
    try:
        main()
    except (Refused, OSError, ValueError, subprocess.SubprocessError) as error:
        print(f"Ubuntu installed isolation preflight refused: {error}", file=sys.stderr)
        sys.exit(1)
