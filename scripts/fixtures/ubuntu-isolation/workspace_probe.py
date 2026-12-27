"""Disposable installed Linux witnesses for workspace views and exact scope retirement."""

from __future__ import annotations

from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import asdict, dataclass
from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
from tempfile import mkdtemp
from typing import TYPE_CHECKING
from uuid import uuid4

if TYPE_CHECKING:
    from maister_linux_scope import ScopeWitness
    from maister_linux_workspace import WorkspaceView

ORIGINAL = b"original\n"
EDITED = b"assigned worktree only\n"
SEALED = b"immutable input\n"
PRODUCED = (b"qualified plan\n", b"qualified review\n")


class Refused(RuntimeError):
    """The installed probe could not establish a required outcome."""


def require(condition: object, message: str) -> None:
    if not condition:
        raise Refused(message)


@dataclass(frozen=True)
class Fixture:
    repository: Path
    first: Path
    second: Path
    sealed_input: Path
    journal: Path
    outputs: Path
    revisions: Path


def git(cwd: Path, *arguments: str) -> str:
    return subprocess.run(
        ["/usr/bin/git", *arguments],
        cwd=cwd, check=True, capture_output=True, timeout=5, text=True,
        env={
            "PATH": "/usr/bin:/bin", "LANG": "C",
            "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null",
            "GIT_AUTHOR_NAME": "MAIster probe", "GIT_AUTHOR_EMAIL": "probe@example.invalid",
            "GIT_COMMITTER_NAME": "MAIster probe", "GIT_COMMITTER_EMAIL": "probe@example.invalid",
        },
    ).stdout


def prepare_fixture(root: Path) -> Fixture:
    repository, first, second = root / "repo", root / "first", root / "second"
    repository.mkdir(mode=0o700)
    git(repository, "init", "--quiet")
    (repository / "work.txt").write_bytes(ORIGINAL)
    (repository / "sealed-config.txt").write_bytes(SEALED)
    (repository / "protected").mkdir()
    (repository / "protected/nested.txt").write_bytes(SEALED)
    git(repository, "add", "--", "work.txt", "sealed-config.txt", "protected/nested.txt")
    git(repository, "commit", "--quiet", "-m", "Synthetic workspace fixture")
    git(repository, "worktree", "add", "--quiet", "--detach", str(first), "HEAD")
    git(repository, "worktree", "add", "--quiet", "-b", "qualification-sibling", str(second), "HEAD")
    (second / "unshared.txt").write_bytes(b"sibling-only\n")
    sealed = root / "sealed"
    sealed.write_bytes(SEALED)
    sealed.chmod(0o400)
    journal, outputs = root / "journal", root / "producers"
    journal.mkdir(mode=0o700)
    outputs.mkdir(mode=0o700)
    revisions = root / "revisions"
    revisions.mkdir(mode=0o700)
    return Fixture(repository, first, second, sealed, journal, outputs, revisions)


def allocate_producer(fixture: Fixture) -> Path:
    path = fixture.outputs / f"{uuid4()}.1.producer"
    path.touch(mode=0o600, exist_ok=False)
    return path


def seal_producers(fixture: Fixture, producers: tuple[Path, Path],
                   expected: tuple[bytes, bytes]) -> tuple[Path, Path]:
    contents = tuple(path.read_bytes() for path in producers)
    require(contents == expected, "assigned producers did not receive their expected outputs")

    def persist(producer: Path, data: bytes) -> Path:
        revision = fixture.revisions / producer.name
        fd = os.open(revision, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o400)
        with os.fdopen(fd, "wb") as sealed:
            sealed.write(data)
        return revision

    return persist(producers[0], contents[0]), persist(producers[1], contents[1])


@contextmanager
def private_fixture(prefix: str, parent: Path | None = None) -> Iterator[Path]:
    root = Path(mkdtemp(prefix=prefix, dir=parent)).resolve(strict=True)
    try:
        yield root
    except BaseException:
        # Retained registration and workspace identity are needed for recovery.
        print(f"Ubuntu qualification evidence retained in {root}", file=sys.stderr)
        raise
    else:
        shutil.rmtree(root)


WORKER = r"""
import errno, json, os, socket, sys
from pathlib import Path

config = json.loads(sys.argv[1])

def require(fact, label):
    if not fact:
        raise SystemExit(label)

def denied_write(path, label):
    try:
        with Path(path).open("ab") as stream:
            stream.write(b"unexpected")
    except OSError as error:
        require(error.errno in (errno.EROFS, errno.EACCES, errno.EPERM), label)
    else:
        raise SystemExit(label)

require(Path.cwd() == Path("/workspace"), "unexpected workspace cwd")
require({key: os.environ.get(key) for key in ("HOME", "TMPDIR", "PATH", "LC_ALL")} ==
        {"HOME": "/tmp/home", "TMPDIR": "/tmp", "PATH": "/usr/bin", "LC_ALL": "C"},
        "unexpected workload environment")
require(not any(key in os.environ for key in ("SSH_AUTH_SOCK", "NODE_OPTIONS", "MAISTER_WORKLOAD_CREDENTIAL_ROOT")),
        "ambient workload environment leaked")
require(Path.home() == Path("/tmp/home") and not list(Path.home().iterdir()), "private HOME unavailable")
Path("/tmp/home/private").write_bytes(b"scratch")
require(not Path("/usr/bin/bwrap").exists() and not Path("/sys/fs/cgroup").exists(),
        "sandbox includes an isolation control endpoint")
require(not Path(config["host_root"]).exists(), "host fixture root is visible")
require(not Path("/workspace/unshared.txt").exists(), "sibling checkout is visible")
require(Path("/inputs/0").read_bytes() == b"immutable input\n", "sealed input differs")
denied_write("/inputs/0", "sealed input writable")
require(sorted(path.name for path in Path("/inputs").iterdir()) ==
        [str(index) for index in range(1 + len(config["previous"]))],
        "unassigned input is visible")
for index, expected in enumerate(config["previous"], start=1):
    path = f"/inputs/{index}"
    require(Path(path).read_text() == expected, "previous sealed producer differs")
    denied_write(path, "previous sealed producer writable")

if config["mode"] == "none":
    require(not list(Path.cwd().iterdir()), "no-workspace mode exposed checkout data")
else:
    require(Path("work.txt").read_bytes() == b"original\n", "assigned checkout differs")
    require(Path(".git").read_bytes().startswith(b"gitdir: "), "assigned Git pointer differs")
    denied_write(".git", "Git pointer writable")
    require(Path("sealed-config.txt").read_bytes() == b"immutable input\n", "protected file differs")
    denied_write("sealed-config.txt", "protected file writable")
    require(Path("protected/nested.txt").read_bytes() == b"immutable input\n", "protected child differs")
    denied_write("protected/nested.txt", "protected nested directory writable")
    denied_write("protected/unassigned.txt", "protected nested directory accepts new files")
    if config["mode"] == "repo_read":
        denied_write("work.txt", "read-only checkout writable")
    else:
        Path("work.txt").write_bytes(b"assigned worktree only\n")

require(os.readlink("/proc/self/ns/net") != config["netNamespace"], "shared parent network namespace")
with socket.socket() as connection:
    connection.settimeout(1)
    try:
        result = connection.connect_ex(("127.0.0.1", config["port"]))
    except OSError as error:
        result = error.errno
    require(result in (errno.EACCES, errno.EPERM, errno.ECONNREFUSED, errno.ENETUNREACH),
            "offline workload reached the parent loopback listener")

outputs = Path("/outputs")
require(sorted(item.name for item in outputs.iterdir()) == sorted(config["producers"]),
        "unassigned output is visible")
denied_write(outputs / "unassigned", "output directory accepts unassigned files")
for name, content in zip(config["producers"], config["contents"], strict=True):
    output = outputs / name
    try:
        output.rename(output.with_name("substituted"))
    except OSError as error:
        require(error.errno in (errno.EBUSY, errno.EROFS, errno.EACCES, errno.EPERM), "producer rename failed unexpectedly")
    else:
        raise SystemExit("producer mount is replaceable")
    output.write_text(content)

"""

VETO_WORKER = r"""
from pathlib import Path
import sys
(Path("/outputs") / sys.argv[1]).write_bytes(b"unexpected pre-release effect")
"""

Launcher = Callable[[Path, "WorkspaceView", str, tuple[str, ...],
                     Callable[["ScopeWitness"], None], Callable[[], int]], int]


def persist_witness(journal: Path, witness: ScopeWitness) -> Path:
    evidence = journal / f"{witness.execution_id}.json"
    encoded = json.dumps(asdict(witness), sort_keys=True).encode("ascii")
    fd = os.open(evidence, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "wb") as receipt:
        receipt.write(encoded)
        receipt.flush()
        os.fsync(receipt.fileno())
    fd = os.open(journal, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
    return evidence


def qualify_workspace(parent_path: Path, run_workload: Launcher) -> dict[str, bool | int | list[str]]:
    from maister_linux_scope import (open_workload_parent, read_boot_id,
                                    scope_witness_from_json, verify_retired, verify_scope_limits)
    from maister_linux_workspace import Refused as WorkspaceRefused
    from maister_linux_workspace import WorkspaceGrant, capture_view

    with private_fixture("maister-linux-workspace-") as root, socket.socket() as listener:
        fixture = prepare_fixture(root)
        sibling_ref = git(fixture.second, "symbolic-ref", "HEAD")
        sibling_revision = git(fixture.second, "rev-parse", "HEAD")
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        listener.settimeout(2)
        port = listener.getsockname()[1]
        with socket.create_connection(("127.0.0.1", port), timeout=2) as control:
            with listener.accept()[0] as peer:
                peer.settimeout(2)
                control.sendall(b"host")
                with peer.makefile("rb") as incoming:
                    require(incoming.read(4) == b"host", "loopback positive control failed")

        boot = read_boot_id()
        generation = 1
        net_namespace = os.readlink("/proc/self/ns/net")
        witness_count = 0
        completed: list[str] = []

        def run(view: WorkspaceView, producers: tuple[Path, ...], program: str, arguments: tuple[str, ...],
                veto: bool = False) -> None:
            nonlocal witness_count
            retained: ScopeWitness | None = None
            evidence: Path | None = None
            generation_checks: list[bool] = []

            def register(witness: ScopeWitness) -> None:
                nonlocal retained, evidence, witness_count
                require(retained is None, "a single workload produced multiple registrations")
                require(all(producer.read_bytes() == b"" for producer in producers), "worker affected its producer before registration")
                with open_workload_parent(parent_path, boot) as parent:
                    verify_scope_limits(parent, witness)
                    require(not verify_retired(parent, witness), "registered workload did not retain a native leaf")
                evidence = persist_witness(fixture.journal, witness)
                retained = witness
                witness_count += 1

            def current_generation() -> int:
                registered = retained is not None
                generation_checks.append(registered)
                return generation + 1 if veto and registered else generation

            try:
                result = run_workload(parent_path, view, program, arguments, register, current_generation)
            except WorkspaceRefused as error:
                if not veto or str(error) != "Workspace generation changed before release":
                    raise
            else:
                require(not veto and result == 0, "workspace command did not complete as qualified")

            require(evidence is not None and retained is not None, "native registration was not committed")
            require(bool(generation_checks) and not generation_checks[0] and generation_checks[-1],
                    "generation was not revalidated after durable registration")
            recovered = scope_witness_from_json(json.loads(evidence.read_text(encoding="ascii")))
            require(recovered == retained, "retained native registration changed")
            with open_workload_parent(parent_path, boot) as parent:
                require(verify_retired(parent, recovered), "workload did not positively retire")
            if veto:
                require(all(producer.read_bytes() == b"" for producer in producers),
                        "revoked generation produced an output")

        previous: tuple[Path, ...] = ()
        previous_content: tuple[bytes, ...] = ()
        for mode in ("none", "repo_read", "worktree"):
            checkout = fixture.first if mode != "none" else None
            protected = (checkout / "protected", checkout / "sealed-config.txt") if checkout else ()
            producers = (allocate_producer(fixture), allocate_producer(fixture))
            view = capture_view(WorkspaceGrant(mode, generation, checkout, protected,
                                               (fixture.sealed_input, *previous), producers))
            prefix = mode.encode("ascii") + b": "
            expected = (prefix + PRODUCED[0], prefix + PRODUCED[1])
            arguments = json.dumps({
                "mode": mode, "previous": [data.decode("ascii") for data in previous_content],
                "host_root": str(root), "producers": [path.name for path in producers],
                "contents": [data.decode("ascii") for data in expected], "port": port,
                "netNamespace": net_namespace,
            })
            run(view, producers, WORKER, (arguments,))
            revision = seal_producers(fixture, producers, expected)
            for producer in producers:
                producer.write_bytes(b"changed after sealing")
            require(tuple(path.read_bytes() for path in revision) == expected,
                    "sealed revision shares writable producer bytes")
            require(fixture.sealed_input.read_bytes() == SEALED, "sealed input changed on the host")
            require((fixture.first / "work.txt").read_bytes() == (EDITED if mode == "worktree" else ORIGINAL),
                    "assigned checkout received the wrong file effects")
            require((fixture.second / "work.txt").read_bytes() == ORIGINAL,
                    "workload affected the sibling worktree")
            require((fixture.second / "unshared.txt").read_bytes() == b"sibling-only\n",
                    "workload affected an untracked sibling file")
            require(git(fixture.second, "symbolic-ref", "HEAD") == sibling_ref
                    and git(fixture.second, "rev-parse", "HEAD") == sibling_revision,
                    "sibling worktree ref changed")
            require(not git(fixture.second, "diff", "--exit-code", "HEAD", "--"),
                    "sibling tracked diff changed")
            require((fixture.first / "protected/nested.txt").read_bytes() == SEALED
                    and (fixture.first / "sealed-config.txt").read_bytes() == SEALED,
                    "protected file changed on the host")
            if previous:
                require(tuple(path.read_bytes() for path in previous) == previous_content
                        and all(path.stat().st_mode & 0o777 == 0o400 for path in previous),
                        "previous sealed revision changed")
            completed.append(mode)
            previous = revision
            previous_content = expected

        vetoed = allocate_producer(fixture)
        run(capture_view(WorkspaceGrant("none", generation, inputs=(fixture.sealed_input,),
                                       producers=(vetoed,))), (vetoed,), VETO_WORKER, (vetoed.name,), veto=True)
        listener.setblocking(False)
        try:
            unexpected, _ = listener.accept()
        except BlockingIOError:
            pass
        else:
            unexpected.close()
            raise Refused("offline workload opened a parent listener connection")
        require(witness_count == 4, "wrong number of exact native registrations")
        return {"workspaceModes": completed, "loopbackDenied": True, "generationVeto": True,
                "sealedProducerReuse": True, "retiredWorkspaceScopes": witness_count}


def qualify_scope_lifetime(parent_path: Path) -> dict[str, object]:
    import signal
    import time
    from contextlib import ExitStack

    from maister_linux_scope import (ScopeLimits, bind_parent_death, create_scope,
                                    enter_scope, open_workload_parent, read_boot_id,
                                    retire_scope, scope_populated, scope_witness_from_json, verify_retired,
                                    verify_scope_limits)

    boot = read_boot_id()
    limits = ScopeLimits(memory_bytes=64 * 1024 * 1024, processes=12, cpu_millicores=250)
    supervisor = os.getpid()

    def wait_for_killed(pid: int) -> None:
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            finished, status = os.waitpid(pid, os.WNOHANG)
            if finished == pid:
                require(os.waitstatus_to_exitcode(status) == -signal.SIGKILL,
                        "scope leader exited without a cgroup kill witness")
                return
            time.sleep(0.01)
        raise Refused("scope leader did not retire")

    def cleanup_scope(witness: ScopeWitness) -> None:
        with open_workload_parent(parent_path, boot) as parent:
            retire_scope(parent, witness, timeout_ms=3000)

    def start_scope(stack: ExitStack, journal: Path) -> tuple[ScopeWitness, Path, int, int, socket.socket]:
        with open_workload_parent(parent_path, boot) as parent:
            witness = create_scope(parent, str(uuid4()), limits)
            pid: int | None = None

            def cleanup() -> None:
                cleanup_scope(witness)
                if pid is not None:
                    wait_for_killed(pid)

            stack.callback(cleanup)
            evidence = persist_witness(journal, witness)
            control, peer = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
            stack.enter_context(control)
            control.settimeout(3)
            with peer:
                pid = os.fork()
                if pid == 0:
                    try:
                        control.close()
                        bind_parent_death(supervisor)
                        enter_scope(parent, witness)
                        descendant = os.fork()
                        if descendant == 0:
                            os.setsid()
                            peer.sendall(str(os.getpid()).encode("ascii"))
                            if peer.recv(1) == b"1":
                                os._exit(0)
                            os._exit(125)
                        peer.close()
                        while True:
                            signal.pause()
                    finally:
                        os._exit(125)
            descendant_pid = int(control.recv(32))
            require(descendant_pid > 1 and os.getsid(descendant_pid) == descendant_pid,
                    "scope did not start its detached descendant")
            return witness, evidence, pid, descendant_pid, control

    with private_fixture("maister-linux-cgroup-") as journal, ExitStack() as cleanup:
        first, persisted, _, _, _ = start_scope(cleanup, journal)
        sibling, sibling_journal, sibling_pid, peer_pid, control = start_scope(cleanup, journal)
        recovered = scope_witness_from_json(json.loads(persisted.read_text(encoding="ascii")))

        require(recovered == first, "reopened scope evidence differs from original reservation")
        with open_workload_parent(parent_path, boot) as parent:
            verify_scope_limits(parent, recovered)
            verify_scope_limits(parent, sibling)
            for scope in (recovered, sibling):
                contents = (parent_path / scope.execution_id / "cgroup.procs").read_text(encoding="ascii")
                require(len(contents.splitlines()) >= 2, "workload scope did not retain its descendant")
            retire_scope(parent, recovered, timeout_ms=3000)
            require(verify_retired(parent, recovered), "recovered scope did not retire")
            require(not verify_retired(parent, sibling), "scope stop retired the live sibling")
            members = parent_path / sibling.execution_id / "cgroup.procs"
            require(scope_populated(parent, sibling)
                    and {str(sibling_pid), str(peer_pid)} == set(members.read_text().splitlines()),
                    "sibling scope lost its registered live member")

        # IT-EDGE-ISO-13. The leader is our unreaped child. Its detached peer
        # must keep the exact recovered leaf live after the leader disappears.
        os.kill(sibling_pid, signal.SIGKILL)
        deadline = time.monotonic() + 3
        while str(sibling_pid) in members.read_text().splitlines():
            require(time.monotonic() < deadline, "scope leader did not leave the cgroup")
            time.sleep(0.01)
        retained = scope_witness_from_json(json.loads(sibling_journal.read_bytes()))
        require(retained == sibling, "detached peer scope identity changed")
        with open_workload_parent(parent_path, boot) as parent:
            before = scope_populated(parent, retained)
            require(before and members.read_text().splitlines() == [str(peer_pid)]
                    and not verify_retired(parent, retained), "live detached peer lost its scope hold")
            control.sendall(b"1")
            deadline = time.monotonic() + 3
            while (after := scope_populated(parent, retained)):
                require(time.monotonic() < deadline, "detached peer kept the scope populated")
                time.sleep(0.01)
            require(not members.read_text().strip() and not verify_retired(parent, retained),
                    "an empty but retained leaf cannot prove retirement")
            retire_scope(parent, retained, timeout_ms=3000)
            require(verify_retired(parent, retained), "original peer leaf is still present")
            evidence = json.dumps([asdict(retained), before, after], sort_keys=True).encode("ascii")
    return {"sameBootRecovery": True, "descendantStop": True, "siblingPreserved": True,
            "detachedPeerPopulation": [int(before), int(after)],
            "detachedPeerRetirementDigest": sha256(evidence).hexdigest()}
