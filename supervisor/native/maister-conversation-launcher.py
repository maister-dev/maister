"""Host-only monitor for a single private ACP process and its cgroup."""

import json
import os
from pathlib import Path
import resource
import select
import subprocess
import sys
import time

NATIVE = Path(__file__).resolve().parent
sys.path.insert(0, str(NATIVE))

from maister_linux_scope import (  # noqa: E402
    ScopeLimits, bind_parent_death, create_scope, enter_scope, open_workload_parent,
    read_boot_id, retire_scope, verify_retired, verify_scope_limits,
)

NAMESPACES = ("user", "mnt", "pid", "net", "uts", "ipc", "cgroup")


def send(**fields: object) -> None:
    print(json.dumps(fields, separators=(",", ":")), flush=True)


def sandbox(config: dict) -> list[str]:
    node = Path(config["node"]).resolve(strict=True)
    modules = Path(config["modules"]).resolve(strict=True)
    socket = Path(config["socket"])
    if not socket.is_socket() or socket.stat().st_mode & 0o077 or modules.name != "node_modules":
        raise RuntimeError("Invalid conversation runtime")
    header = {
        "uid": os.getuid(), "gid": os.getgid(),
        "namespaces": {key: os.readlink("/proc/self/ns/" + key) for key in NAMESPACES},
        "adapter": config["adapter"], "executable": config["executable"],
    }
    command = [
        "/usr/bin/bwrap", "--unshare-user", "--unshare-pid", "--unshare-uts", "--unshare-ipc",
        "--unshare-net", "--unshare-cgroup", "--disable-userns", "--assert-userns-disabled",
        "--new-session", "--die-with-parent", "--as-pid-1", "--cap-drop", "ALL", "--clearenv",
        "--proc", "/proc", "--dev", "/dev", "--dir", "/workspace",
        "--perms", "0700", "--tmpfs", "/tmp", "--perms", "0700", "--dir", "/tmp/home",
        "--ro-bind", str(node), "/usr/bin/node",
        "--ro-bind", "/usr/lib", "/usr/lib", "--symlink", "usr/lib", "/lib",
        "--ro-bind", str(modules), "/run/maister/node_modules",
        "--ro-bind", str(socket), "/run/maister-egress/egress.sock",
    ]
    if Path("/usr/lib64").is_dir():
        command.extend(["--ro-bind", "/usr/lib64", "/usr/lib64", "--symlink", "usr/lib64", "/lib64"])
    for script in ("maister-conversation-adapter.cjs", "maister-conversation-proxy.cjs"):
        command.extend(["--ro-bind", str(NATIVE / script), "/run/maister/" + script])
    return [*command, "--remount-ro", "/", "--chdir", "/workspace", "--",
            "/usr/bin/node", "/run/maister/maister-conversation-adapter.cjs", json.dumps(header)]


def run(config: dict) -> int:
    limits = config["limits"]
    deadline = time.monotonic() + min(limits["timeoutMs"], 300_000) / 1000
    supervisor = config["supervisor"]
    monitor = os.getpid()
    if os.getppid() != supervisor:
        raise RuntimeError("Conversation owner lost")
    with open_workload_parent(Path(config["parent"]), read_boot_id()) as parent:
        witness = create_scope(parent, config["executionId"], ScopeLimits(
            limits["memoryBytes"], limits["processes"], limits["cpuMillicores"]))
        child = None

        def enter() -> None:
            bind_parent_death(monitor)
            resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
            enter_scope(parent, witness)

        try:
            send(boot=witness.boot_id, device=str(witness.scope.device),
                 parent=str(witness.parent.inode), scope=str(witness.scope.inode))
            if not select.select([0], [], [], 10)[0] or os.read(0, 1) != b"S":
                return 137
            # FD 3 is the sole guest channel. It never carries the host control protocol.
            child = subprocess.Popen(sandbox(config), stdin=3, stdout=3,
                                     stderr=subprocess.DEVNULL, preexec_fn=enter,
                                     cwd="/", umask=0o077, env={"LC_ALL": "C"})
            os.close(3)
            verify_scope_limits(parent, witness)
            send(worker=child.pid)
            while child.poll() is None:
                if (time.monotonic() >= deadline or os.getppid() != supervisor or
                        select.select([0], [], [], 0.1)[0]):
                    return 137
            return 0 if child.returncode == 0 else 137
        finally:
            try:
                retire_scope(parent, witness, timeout_ms=3000)
            finally:
                if child is not None:
                    child.wait(timeout=3)
            if not verify_retired(parent, witness):
                raise RuntimeError("Unconfirmed retirement")


if __name__ == "__main__":
    # Only these two normal exit codes prove cgroup retirement, never a signal.
    raise SystemExit(run(json.loads(sys.argv[1])))
