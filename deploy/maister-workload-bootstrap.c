#define _GNU_SOURCE
#define _DARWIN_C_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <limits.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

static const int activation_fd = 3;

static void fail(const char *message) {
  fprintf(stderr, "maister workload bootstrap: %s\n", message);
  exit(1);
}

static void sysfail(const char *operation) {
  fprintf(stderr, "maister workload bootstrap: %s: %s\n", operation,
          strerror(errno));
  exit(1);
}

static unsigned long service_id(const char *value) {
  char *end = NULL;
  errno = 0;
  unsigned long id = strtoul(value, &end, 10);
  if (*value < '0' || *value > '9' || errno || *end || id == 0 ||
      id >= UINT32_MAX)
    fail("service accounts require nonzero decimal IDs");
  return id;
}

static void lock_socket_directory(const char *path) {
  char directory[sizeof(((struct sockaddr_un *)0)->sun_path)];
  size_t parent_length = (size_t)(strrchr(path, '/') - path);
  if (parent_length == 0)
    fail("place the workload socket in a dedicated directory");
  memcpy(directory, path, parent_length);
  directory[parent_length] = '\0';
  int dir = open(directory, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (dir < 0)
    sysfail("open socket directory");
  struct stat info;
  if (fstat(dir, &info) != 0)
    sysfail("stat socket directory");
  if (info.st_uid != 0 || (info.st_mode & 0022) != 0)
    fail("socket directory must be owned and writable only by root");
  int lock = openat(dir, ".workload-bootstrap.lock",
                    O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK, 0600);
  close(dir);
  if (lock < 0)
    sysfail("open socket startup lock");
  if (fstat(lock, &info) != 0)
    sysfail("stat socket startup lock");
  if (!S_ISREG(info.st_mode) || info.st_uid != 0 || (info.st_mode & 0077) != 0)
    fail("socket startup lock must be a private root file");
  if (flock(lock, LOCK_EX | LOCK_NB) != 0)
    sysfail("lock socket startup");
  // close-on-exec keeps the lock through bind and listen only.
}

static void remove_stale_socket(const struct sockaddr_un *address,
                                uid_t connector) {
  struct stat info;
  if (lstat(address->sun_path, &info) != 0) {
    if (errno == ENOENT)
      return;
    sysfail("stat previous workload socket");
  }
  if (!S_ISSOCK(info.st_mode) ||
      (info.st_uid != connector && info.st_uid != 0))
    fail("unexpected entry at the private workload socket path");
  int probe = socket(AF_UNIX, SOCK_STREAM, 0);
  if (probe < 0 || fcntl(probe, F_SETFL, O_NONBLOCK) < 0)
    sysfail("open socket liveness probe");
  // The container launcher has no DAC override. Check the endpoint as its owner.
  if (seteuid(info.st_uid) != 0)
    sysfail("assume socket owner for liveness probe");
  int connected = connect(probe, (const struct sockaddr *)address,
                          sizeof(*address));
  int error = errno;
  if (seteuid(0) != 0)
    sysfail("restore launcher privilege after liveness probe");
  close(probe);
  if (connected == 0 || error != ECONNREFUSED)
    fail("workload socket is in use or its prior owner could not be verified");
  if (unlink(address->sun_path) != 0)
    sysfail("remove stale workload socket");
}

int main(int argc, char *argv[]) {
  if (geteuid() != 0)
    fail("requires a root service launcher");
  if (argc != 7 || argv[1][0] != '/' || argv[5][0] != '/' || argv[6][0] != '/')
    fail("expected socket path, connector UID, workload UID/GID, Node and entry point");
  uid_t connector = (uid_t)service_id(argv[2]);
  uid_t workload = (uid_t)service_id(argv[3]);
  gid_t workload_group = (gid_t)service_id(argv[4]);
  if (connector == workload)
    fail("connector and workload service accounts must be distinct");

  struct sockaddr_un address = {0};
  if (strlen(argv[1]) >= sizeof(address.sun_path) ||
      argv[1][strlen(argv[1]) - 1] == '/')
    fail("workload socket path exceeds system limits or names a directory");
  address.sun_family = AF_UNIX;
#ifdef __APPLE__
  address.sun_len = sizeof(address);
#endif
  strcpy(address.sun_path, argv[1]);
  umask(0077);
  lock_socket_directory(address.sun_path);
  remove_stale_socket(&address, connector);
  int listener = socket(AF_UNIX, SOCK_STREAM, 0);
  if (listener < 0 ||
      bind(listener, (const struct sockaddr *)&address, sizeof(address)) != 0)
    sysfail("bind private workload socket");
  if (chmod(address.sun_path, 0600) != 0 ||
      chown(address.sun_path, connector, (gid_t)-1) != 0 ||
      listen(listener, 128) != 0)
    sysfail("activate connector-owned workload socket");
  if (listener != activation_fd) {
    if (dup2(listener, activation_fd) < 0)
      sysfail("pass workload socket descriptor");
    close(listener);
  }
  if (setgroups(0, NULL) != 0 || setgid(workload_group) != 0 ||
      setuid(workload) != 0)
    sysfail("switch to the workload service account");

  char pid[32];
  snprintf(pid, sizeof(pid), "%ld", (long)getpid());
  if (setenv("LISTEN_PID", pid, 1) != 0 || setenv("LISTEN_FDS", "1", 1) != 0 ||
      setenv("LISTEN_FDNAMES", "maister-workload", 1) != 0)
    sysfail("set workload socket activation environment");
  char *command[] = {argv[5], argv[6], "--workload-socket", NULL};
  fprintf(stderr, "{\"event\":\"workload-socket-activated\",\"workloadUid\":%u,\"connectorUid\":%u}\n",
          (unsigned int)workload, (unsigned int)connector);
  execv(argv[5], command);
  sysfail("start workload supervisor");
}
