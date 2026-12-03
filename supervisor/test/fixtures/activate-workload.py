import os
import socket
import sys

# Keep exactly one accepting process after handing off the systemd descriptor.
listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
listener.bind(sys.argv[1])
os.chmod(sys.argv[1], 0o600)
listener.listen(128)
descriptor = listener.fileno()
if descriptor != 3:
    os.dup2(descriptor, 3)
os.set_inheritable(3, True)
os.environ.update(
    LISTEN_PID=str(os.getpid()),
    LISTEN_FDS="1",
    LISTEN_FDNAMES="maister-workload",
)
os.execv(sys.argv[2], sys.argv[2:])
