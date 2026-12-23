"""Host-side compiler for a bounded, offline Linux execution view."""

from collections.abc import Mapping
from dataclasses import dataclass
from hashlib import sha256
import os
from pathlib import Path
import re
import stat
import sys
from typing import Literal

MAX_ENTRIES = 20_000
MAX_BYTES = 128 * 1024 * 1024
OUTPUT = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.[1-9][0-9]{0,9}\.producer")
EGRESS_MOUNT = "/run/maister-egress/egress.sock"
UNSUPPORTED_GRANTS = (
    "toolIds",
    "mcpIds",
    "destinationIds",
    "serviceIds",
    "readOnlyRootIds",
    "writableRootIds",
    "hardLimits",
)
FORBIDDEN_EGRESS_PREFIXES = (
    Path("/proc"),
    Path("/sys"),
    Path("/dev"),
    Path("/var/lib/maister-supervisor-workload"),
    Path("/var/lib/maister-supervisor-connector"),
    Path("/opt/maister-supervisor"),
    Path("/run/maister-egress"),
)


class Refused(ValueError):
    """A complete, unambiguous workload view could not be established."""


@dataclass(frozen=True)
class WorkspaceGrant:
    mode: Literal["none", "repo_read", "worktree"]
    generation: int
    checkout: Path | None = None
    protected: tuple[Path, ...] = ()
    inputs: tuple[Path, ...] = ()
    producers: tuple[Path, ...] = ()
    egress_socket: Path | None = None
    network: Literal["none", "allowlist"] | None = None


@dataclass(frozen=True)
class Mount:
    source: Path
    destination: str
    device: int
    inode: int
    ctime_ns: int
    mode: int
    writable: bool


@dataclass(frozen=True)
class WorkspaceView:
    grant: WorkspaceGrant
    mounts: tuple[Mount, ...]
    content: str


def require(condition: bool, reason: str) -> None:
    if not condition:
        raise Refused(reason)


def identity(path: Path, *, allow_socket: bool = False) -> os.stat_result:
    require(path.is_absolute() and path != Path("/") and ".." not in path.parts
            and not re.search(r"[\x00-\x1f\x7f]", str(path)), "Invalid workload path")
    try:
        info = path.lstat()
        require(not stat.S_ISLNK(info.st_mode) and path.resolve(strict=True) == path,
                "Workload paths must be canonical and link-free")
    except OSError as cause:
        raise Refused("Missing or inaccessible workload path") from cause
    require(info.st_uid == os.geteuid() and not info.st_mode & 0o022,
            "Workload object is not private to its owner")
    if allow_socket:
        require(stat.S_ISSOCK(info.st_mode) and info.st_nlink == 1,
                "Expected a private Unix egress socket")
        require(not info.st_mode & 0o077,
                "Egress socket must not be group or world accessible")
    else:
        require(stat.S_ISDIR(info.st_mode) or (stat.S_ISREG(info.st_mode) and info.st_nlink == 1),
                "Shared or special workload object")
    return info


def check_mounts(root: Path, mountinfo: str) -> None:
    """Reject hidden mount transitions, including binds on the same device."""
    require(bool(mountinfo.strip()), "Missing Linux mount evidence")
    for line in mountinfo.splitlines():
        fields = line.split()
        require(len(fields) >= 10 and "-" in fields, "Invalid Linux mount evidence")
        mount = Path(re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), fields[4]))
        require(root != mount and root not in mount.parents, "Checkout contains a mount boundary")


def file_digest(path: Path, info: os.stat_result) -> bytes:
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as source:
        start = os.fstat(source.fileno())
        require((start.st_dev, start.st_ino, start.st_size) == (info.st_dev, info.st_ino, info.st_size)
                and stat.S_ISREG(start.st_mode), "Changed file before digest")
        result = sha256()
        remaining = start.st_size
        while remaining:
            chunk = source.read(min(65536, remaining))
            require(bool(chunk), "Truncated file during verification")
            result.update(chunk)
            remaining -= len(chunk)
        require(start.st_ctime_ns == os.fstat(source.fileno()).st_ctime_ns,
                "Changed file during verification")
        return result.digest()


def check_checkout(root: Path) -> bytes:
    if sys.platform == "linux":
        check_mounts(root, Path("/proc/self/mountinfo").read_text())
    info = identity(root)
    require(stat.S_ISDIR(info.st_mode), "Expected an assigned checkout")
    pointer = root / ".git"
    metadata = identity(pointer)
    require(stat.S_ISREG(metadata.st_mode) and metadata.st_size <= 4096
            and pointer.read_bytes().startswith(b"gitdir: "), "Expected a linked worktree")

    # This offline class refuses unsupported nested filesystems, aliases and devices.
    pending = [root]
    count = 0
    remaining = MAX_BYTES
    files: list[bytes] = []
    while pending:
        directory = pending.pop()
        with os.scandir(directory) as children:
            for entry in children:
                count += 1
                require(count <= MAX_ENTRIES, "Checkout inspection exceeded its bound")
                path = Path(entry.path)
                require(entry.name != ".git" or path == pointer, "Nested Git administration path")
                entry_info = entry.stat(follow_symlinks=False)
                require(entry_info.st_dev == info.st_dev and entry_info.st_uid == info.st_uid,
                        "Unverified mount or owner below workspace")
                key = os.fsencode(path.relative_to(root)) + b"\x00"
                key += f"{entry_info.st_ino}:{entry_info.st_mode}:".encode()
                if stat.S_ISDIR(entry_info.st_mode):
                    pending.append(path)
                    files.append(sha256(key).digest())
                else:
                    require(stat.S_ISREG(entry_info.st_mode) and entry_info.st_nlink == 1,
                            "Worktree contains an alias or special file")
                    remaining -= entry_info.st_size
                    require(remaining >= 0, "Checkout exceeds offline verification limit")
                    files.append(sha256(key + file_digest(path, entry_info)).digest())
    return sha256(b"".join(sorted(files))).digest()


def _opt_path(value: object, label: str) -> Path | None:
    if value is None:
        return None
    if isinstance(value, Path):
        return value
    require(type(value) is str and bool(value), f"Invalid {label} path")
    return Path(value)


def _path_tuple(value: object, label: str) -> tuple[Path, ...]:
    if value is None:
        return ()
    require(isinstance(value, (list, tuple)), f"Invalid {label} sequence")
    paths: list[Path] = []
    for item in value:
        path = _opt_path(item, label)
        require(path is not None, f"Invalid {label} entry")
        paths.append(path)
    return tuple(paths)


def grant_from_spec(spec: Mapping[str, object]) -> WorkspaceGrant:
    require(isinstance(spec, Mapping), "Invalid workspace grant specification")
    allowed_keys = {
        "mode", "generation", "checkout", "protected", "inputs", "producers",
        "egress_socket", "network", *UNSUPPORTED_GRANTS,
    }
    unknown = set(spec) - allowed_keys
    require(not unknown, f"Unsupported grant fields: {', '.join(sorted(unknown))}")
    for field in UNSUPPORTED_GRANTS:
        if field in spec and spec[field] is not None:
            value = spec[field]
            require(isinstance(value, (list, tuple)) and len(value) == 0,
                    f"Unsupported grant shape: {field}")
    mode = spec.get("mode")
    generation = spec.get("generation")
    require(mode in ("none", "repo_read", "worktree"), "Unrecognized workspace mode")
    require(type(generation) is int, "Invalid workspace generation")
    network = spec.get("network")
    require(network in (None, "none", "allowlist"), "Unsupported network mode")
    return WorkspaceGrant(
        mode=mode,
        generation=generation,
        checkout=_opt_path(spec.get("checkout"), "checkout"),
        protected=_path_tuple(spec.get("protected"), "protected"),
        inputs=_path_tuple(spec.get("inputs"), "inputs"),
        producers=_path_tuple(spec.get("producers"), "producers"),
        egress_socket=_opt_path(spec.get("egress_socket"), "egress_socket"),
        network=network,
    )


def capture_view(grant: WorkspaceGrant) -> WorkspaceView:
    require(grant.mode in ("none", "repo_read", "worktree")
            and type(grant.generation) is int and 1 <= grant.generation <= 2_147_483_647,
            "Unrecognized mode or workspace generation")
    require(grant.network in (None, "none", "allowlist"), "Unsupported network mode")
    require(not (grant.network == "none" and grant.egress_socket is not None),
            "Offline network mode cannot mount an egress socket")
    require(not (grant.network == "allowlist" and grant.egress_socket is None),
            "Allowlist network mode requires an egress socket")
    root = grant.checkout
    require((grant.mode == "none") == (root is None) and (root is not None or not grant.protected),
            "Checkout does not match the admitted workspace mode")
    require(len(grant.protected) <= 32 and len(grant.inputs) <= 32 and len(grant.producers) <= 2,
            "Workspace grant exceeds its bound")
    mounts: list[Mount] = []
    content = sha256()

    def add(source: Path, destination: str, writable: bool, *, allow_socket: bool = False) -> None:
        info = identity(source, allow_socket=allow_socket)
        require(all((info.st_dev, info.st_ino) != (known.device, known.inode)
                    and destination != known.destination for known in mounts),
                "Duplicate physical or logical grant")
        mounts.append(Mount(source, destination, info.st_dev, info.st_ino,
                            info.st_ctime_ns, info.st_mode, writable))

    if root is not None:
        content.update(check_checkout(root))
        add(root, "/workspace", grant.mode == "worktree")
        for path in (root / ".git", *grant.protected):
            require(root in path.parents and not any(
                prior.source in path.parents or path in prior.source.parents for prior in mounts[1:]
            ), "Protected checkout overlays must be disjoint")
            if grant.mode == "worktree":
                require(len(path.relative_to(root).parts) == 1,
                        "Worktree protected paths must be top-level entries under checkout")
            add(path, "/workspace/" + str(path.relative_to(root)), False)

    remaining = MAX_BYTES
    for index, path in enumerate(grant.inputs):
        info = identity(path)
        remaining -= info.st_size
        require(remaining >= 0 and (not root or root not in path.parents) and stat.S_ISREG(info.st_mode),
                "Input must be a separate assigned regular file")
        content.update(file_digest(path, info))
        add(path, f"/inputs/{index}", False)
    for path in grant.producers:
        require((not root or root not in path.parents) and OUTPUT.fullmatch(path.name) is not None
                and stat.S_ISREG(identity(path).st_mode) and not path.stat().st_mode & 0o077,
                "Expected a separate private producer")
        add(path, "/outputs/" + path.name, True)
    if grant.egress_socket is not None:
        egress = grant.egress_socket
        require(isinstance(egress, Path), "Invalid egress socket path")
        require(not any(egress == prefix or prefix in egress.parents
                        for prefix in FORBIDDEN_EGRESS_PREFIXES),
                "Egress socket uses a forbidden system or state path")
        require(root is None or (egress != root and root not in egress.parents
                                 and egress not in root.parents),
                "Egress socket must be distinct from workspace checkout")
        require(all(egress != path and path not in egress.parents and egress not in path.parents
                    for path in (*grant.protected, *grant.inputs, *grant.producers)),
                "Egress socket must be distinct from workspace grants")
        parent_info = identity(egress.parent)
        require(stat.S_ISDIR(parent_info.st_mode) and not parent_info.st_mode & 0o077,
                "Egress socket parent must be a private directory")
        add(egress, EGRESS_MOUNT, True, allow_socket=True)
    return WorkspaceView(grant, tuple(mounts), content.hexdigest())


def verify_view(view: WorkspaceView, current_generation: int) -> None:
    verify_generation(view, current_generation)
    require(capture_view(view.grant) == view, "A mounted object changed before release")


def verify_generation(view: WorkspaceView, current_generation: int) -> None:
    require(type(current_generation) is int and current_generation == view.grant.generation,
            "Workspace generation changed before release")
