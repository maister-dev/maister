"""Own an exact cgroup v2 child of the prequalified workload delegation.

Ubuntu integration requires the native test from the installed workload service.
"""

from __future__ import annotations

import ctypes
import os
import signal
import sys
import time
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import cast
from uuid import UUID


CGROUP_MOUNT = Path("/sys/fs/cgroup")
CONTROLLERS = frozenset({"cpu", "memory", "pids"})
CONTROL_FLAGS = os.O_CLOEXEC | os.O_NOFOLLOW
DIRECTORY_FLAGS = os.O_RDONLY | os.O_DIRECTORY | CONTROL_FLAGS
CPU_PERIOD_US = 100_000


class ScopeError(RuntimeError):
    """The physical scope or its retained identity could not be established."""


@dataclass(frozen=True)
class DirectoryIdentity:
    device: int
    inode: int


@dataclass(frozen=True)
class ScopeLimits:
    memory_bytes: int
    processes: int
    cpu_millicores: int


@dataclass(frozen=True)
class ScopeWitness:
    execution_id: str
    boot_id: str
    parent: DirectoryIdentity
    scope: DirectoryIdentity
    limits: ScopeLimits


@dataclass(frozen=True)
class WorkloadParent:
    path: Path
    fd: int
    boot_id: str
    identity: DirectoryIdentity
    resident: str


def _require(condition: object, message: str) -> None:
    if not condition:
        raise ScopeError(message)


def _canonical_uuid(value: object, label: str) -> str:
    if type(value) is str:
        try:
            if str(UUID(value)) == value:
                return value
        except ValueError:
            pass
    raise ScopeError(f"Invalid canonical UUID for {label}")


def _integer(value: object, minimum: int, maximum: int, label: str) -> int:
    if type(value) is not int or not minimum <= value <= maximum:
        raise ScopeError(f"Invalid {label}: expected an integer in [{minimum}, {maximum}]")
    return value


def _fields(value: object, names: set[str], label: str) -> dict[str, object]:
    if not isinstance(value, dict) or value.keys() != names:
        raise ScopeError(f"Invalid {label} fields")
    return cast(dict[str, object], value)


def _directory_from_json(value: object) -> DirectoryIdentity:
    fields = _fields(value, {"device", "inode"}, "cgroup identity")
    return DirectoryIdentity(
        device=_integer(fields["device"], 0, 2**64 - 1, "cgroup device"),
        inode=_integer(fields["inode"], 1, 2**64 - 1, "cgroup inode"),
    )


def _make_limits(memory: object, tasks: object, cpu: object) -> ScopeLimits:
    return ScopeLimits(
        memory_bytes=_integer(memory, 1, 64 * 1024**3, "memory bytes"),
        processes=_integer(tasks, 1, 4096, "PID limit"),
        cpu_millicores=_integer(cpu, 10, 64_000, "CPU millicores"),
    )


def _limit_controls(limits: ScopeLimits) -> tuple[tuple[str, str], ...]:
    # The kernel requires a CFS quota of at least 1000 microseconds.
    limits = _make_limits(limits.memory_bytes, limits.processes, limits.cpu_millicores)
    page_size = os.sysconf("SC_PAGE_SIZE")
    memory = limits.memory_bytes // page_size * page_size
    _require(memory > 0, "Cgroup memory limit must admit at least one native page")
    return (
        ("memory.max", str(memory)),
        ("memory.swap.max", "0"),
        ("pids.max", str(limits.processes)),
        ("cpu.max", f"{limits.cpu_millicores * CPU_PERIOD_US // 1000} {CPU_PERIOD_US}"),
    )


def scope_witness_from_json(value: object) -> ScopeWitness:
    fields = _fields(value, {"execution_id", "boot_id", "parent", "scope", "limits"},
                     "retained cgroup witness")
    parent = _directory_from_json(fields["parent"])
    scope = _directory_from_json(fields["scope"])
    _require(parent.device == scope.device and parent != scope,
             "The cgroup leaf must be distinct from its parent on the same hierarchy")
    raw = _fields(fields["limits"], {"memory_bytes", "processes", "cpu_millicores"}, "cgroup limits")
    limits = _make_limits(raw["memory_bytes"], raw["processes"], raw["cpu_millicores"])
    _limit_controls(limits)
    return ScopeWitness(
        execution_id=_canonical_uuid(fields["execution_id"], "execution"),
        boot_id=_canonical_uuid(fields["boot_id"], "OS boot"),
        parent=parent,
        scope=scope,
        limits=limits,
    )


def read_boot_id() -> str:
    _require(sys.platform == "linux", "Linux cgroup lifecycle is unavailable on this OS")
    value = Path("/proc/sys/kernel/random/boot_id").read_text(encoding="ascii").strip()
    return _canonical_uuid(value, "OS boot")


def _membership() -> str:
    rows = Path("/proc/self/cgroup").read_text(encoding="ascii").splitlines()
    _require(len(rows) == 1 and rows[0].startswith("0::/"),
             "Single unified cgroup v2 membership is required")
    return rows[0][3:]


def _identity(fd: int) -> DirectoryIdentity:
    info = os.fstat(fd)
    return DirectoryIdentity(info.st_dev, info.st_ino)


@contextmanager
def _directory_at(parent_fd: int, name: str) -> Iterator[int]:
    fd = os.open(name, DIRECTORY_FLAGS, dir_fd=parent_fd)
    try:
        yield fd
    finally:
        os.close(fd)


def _read_at(fd: int, name: str) -> str:
    with os.fdopen(os.open(name, os.O_RDONLY | CONTROL_FLAGS, dir_fd=fd),
                   encoding="ascii") as control:
        return control.read().strip()


def _write_at(fd: int, name: str, value: str) -> None:
    control = os.open(name, os.O_WRONLY | CONTROL_FLAGS, dir_fd=fd)
    try:
        encoded = value.encode("ascii")
        _require(os.write(control, encoded) == len(encoded), f"Short write to {name}")
    finally:
        os.close(control)


def _mount_is_cgroup2() -> bool:
    last_fs_type: str | None = None
    with Path("/proc/self/mountinfo").open(encoding="ascii") as mounts:
        for row in mounts:
            before, separator, after = row.partition(" - ")
            entries = before.split()
            if separator and len(entries) > 4 and entries[4] == str(CGROUP_MOUNT):
                after_fields = after.split()
                if after_fields:
                    last_fs_type = after_fields[0]
    return last_fs_type == "cgroup2"


@contextmanager
def open_workload_parent(path: Path, expected_boot_id: str) -> Iterator[WorkloadParent]:
    """Open the predelegated workloads directory beside the service's resident leaf."""
    boot_id = read_boot_id()
    _require(boot_id == _canonical_uuid(expected_boot_id, "expected OS boot"),
             "Linux boot changed before cgroup verification")
    _require(os.getuid() != 0 and os.getuid() == os.geteuid(),
             "Linux scopes require an unprivileged workload service identity")
    _require(_mount_is_cgroup2(), "The standard cgroup mount is not a unified hierarchy")
    try:
        relative = path.relative_to(CGROUP_MOUNT)
    except ValueError as error:
        raise ScopeError("Workload delegation must be inside the standard cgroup mount") from error
    _require(len(relative.parts) >= 2 and relative.name == "workloads"
             and ".." not in relative.parts, "Expected the delegated workloads directory")
    resident = _membership()
    resident_relative = Path(resident.lstrip("/"))
    _require(resident_relative.parent == relative.parent and resident_relative != relative,
             "The launcher is outside the verified workload service leaves")
    fd = os.open(CGROUP_MOUNT, DIRECTORY_FLAGS)
    try:
        mount_device = _identity(fd).device
        for name in relative.parts:
            child = os.open(name, DIRECTORY_FLAGS, dir_fd=fd)
            os.close(fd)
            fd = child
            _require(_identity(fd).device == mount_device,
                     "Unexpected mount inside the cgroup delegation")
        _require(_read_at(fd, "cgroup.type") == "domain" and not _read_at(fd, "cgroup.procs"),
                 "The workloads controller directory must be an empty domain")
        _require(CONTROLLERS <= set(_read_at(fd, "cgroup.subtree_control").split()),
                 "The workloads parent has not delegated cpu, memory, and pids")
        parent = WorkloadParent(path, fd, boot_id, _identity(fd), resident)
        _check_parent(parent)
        yield parent
    finally:
        os.close(fd)


def _check_parent(parent: WorkloadParent) -> None:
    _require(read_boot_id() == parent.boot_id and _identity(parent.fd) == parent.identity,
             "The cgroup delegation descriptor or OS boot changed")
    info = parent.path.stat(follow_symlinks=False)
    _require(DirectoryIdentity(info.st_dev, info.st_ino) == parent.identity,
             "The cgroup path no longer names the attested workloads parent")


def _check_witness(parent: WorkloadParent, witness: ScopeWitness) -> None:
    _check_parent(parent)
    _canonical_uuid(witness.execution_id, "execution")
    _require(witness.boot_id == parent.boot_id and witness.parent == parent.identity
             and witness.scope.device == parent.identity.device and witness.scope != parent.identity,
             "Retained cgroup scope belongs to a different parent or OS boot")


def _check_scope(witness: ScopeWitness, fd: int) -> None:
    _require(_identity(fd) == witness.scope,
             f"Retained cgroup name has a replacement inode: {witness.execution_id}")


def _populated(fd: int) -> bool:
    rows = [line.split() for line in _read_at(fd, "cgroup.events").splitlines()]
    population = [row[1:] for row in rows if row and row[0] == "populated"]
    _require(population in ([["0"]], [["1"]]), "Cannot establish Linux cgroup population")
    return population == [["1"]]


def _verify_limit_controls(fd: int, limits: ScopeLimits) -> None:
    for name, requested in _limit_controls(limits):
        _require(_read_at(fd, name) == requested, f"Live cgroup limit differs: {name}")


def create_scope(parent: WorkloadParent, execution_id: str, limits: ScopeLimits) -> ScopeWitness:
    """Create and verify an empty leaf. Persist the witness before releasing the child."""
    _check_parent(parent)
    name = _canonical_uuid(execution_id, "execution")
    controls = _limit_controls(limits)
    os.mkdir(name, mode=0o700, dir_fd=parent.fd)
    with _directory_at(parent.fd, name) as fd:
        witness = ScopeWitness(name, parent.boot_id, parent.identity, _identity(fd), limits)
        try:
            _require(_read_at(fd, "cgroup.type") == "domain" and not _populated(fd),
                     "New Linux workload leaf is not empty")
            os.close(os.open("cgroup.kill", os.O_WRONLY | CONTROL_FLAGS, dir_fd=fd))
            for control, requested in controls:
                _write_at(fd, control, requested)
            _verify_limit_controls(fd, limits)
            _check_witness(parent, witness)
            return witness
        except (OSError, ScopeError) as preparation:
            try:
                with _directory_at(parent.fd, name) as check:
                    _check_scope(witness, check)
                    _require(not _populated(check), "Unreleased scope acquired a process")
                    os.rmdir(name, dir_fd=parent.fd)
            except (OSError, ScopeError) as cleanup:
                raise ExceptionGroup("Linux scope preparation and cleanup failed",
                                     [preparation, cleanup]) from preparation
            raise


def verify_scope_limits(parent: WorkloadParent, witness: ScopeWitness) -> None:
    _check_witness(parent, witness)
    with _directory_at(parent.fd, witness.execution_id) as fd:
        _check_scope(witness, fd)
        _verify_limit_controls(fd, witness.limits)


def scope_populated(parent: WorkloadParent, witness: ScopeWitness) -> bool:
    """Observe the original leaf. An absent leaf is not an observation of zero."""
    _check_witness(parent, witness)
    with _directory_at(parent.fd, witness.execution_id) as fd:
        _check_scope(witness, fd)
        return _populated(fd)


def enter_scope(parent: WorkloadParent, witness: ScopeWitness) -> None:
    """Move the gated calling child into its leaf before it can execute a workload."""
    _check_witness(parent, witness)
    _require(_membership() == parent.resident, "Launcher left its original resident leaf")
    with _directory_at(parent.fd, witness.execution_id) as fd:
        _check_scope(witness, fd)
        _verify_limit_controls(fd, witness.limits)
        _require(not _populated(fd), "The unreleased cgroup already contains a process")
        own_pid = str(os.getpid())
        _write_at(fd, "cgroup.procs", own_pid)
        expected = "/" + (parent.path / witness.execution_id).relative_to(CGROUP_MOUNT).as_posix()
        _require(_membership() == expected and _read_at(fd, "cgroup.procs") == own_pid
                 and _populated(fd),
                 "The gated child did not enter the attested cgroup")


def bind_parent_death(expected_pid: int) -> None:
    """Arm the gate launcher to die on loss of its exact supervising parent."""
    _require(sys.platform == "linux" and expected_pid > 1 and os.getppid() == expected_pid,
             "The Linux launcher supervisor is absent")
    libc = ctypes.CDLL(None, use_errno=True)
    libc.prctl.argtypes = (ctypes.c_int, ctypes.c_ulong, ctypes.c_ulong,
                           ctypes.c_ulong, ctypes.c_ulong)
    libc.prctl.restype = ctypes.c_int
    if libc.prctl(1, signal.SIGKILL, 0, 0, 0) != 0:
        raise OSError(ctypes.get_errno(), "Cannot arm the Linux parent's death signal")
    _require(os.getppid() == expected_pid, "The Linux launcher supervisor changed during binding")


def verify_retired(parent: WorkloadParent, witness: ScopeWitness) -> bool:
    """Prove absence under the exact delegation and same OS boot."""
    _check_witness(parent, witness)
    try:
        fd = os.open(witness.execution_id, DIRECTORY_FLAGS, dir_fd=parent.fd)
    except FileNotFoundError:
        _check_parent(parent)
        return True
    try:
        _check_scope(witness, fd)
        return False
    finally:
        os.close(fd)


def retire_scope(parent: WorkloadParent, witness: ScopeWitness, *, timeout_ms: int) -> None:
    """Kill the inode-pinned cgroup subtree and remove it after a positive empty check."""
    deadline = time.monotonic() + _integer(timeout_ms, 1, 60_000, "retirement timeout") / 1000
    if verify_retired(parent, witness):
        return
    name = witness.execution_id
    with _directory_at(parent.fd, name) as fd:
        _check_scope(witness, fd)
        if _populated(fd):
            _write_at(fd, "cgroup.kill", "1")
        while _populated(fd):
            _require(time.monotonic() < deadline, f"Linux scope remains populated: {name}")
            time.sleep(min(0.01, max(0, deadline - time.monotonic())))
        _check_parent(parent)
        with _directory_at(parent.fd, name) as check:
            _check_scope(witness, check)
            _require(not _populated(check), f"Linux scope repopulated: {name}")
            os.rmdir(name, dir_fd=parent.fd)
    _require(verify_retired(parent, witness), f"Linux scope retirement is unconfirmed: {name}")
