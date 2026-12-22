#define _GNU_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/magic.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/vfs.h>
#include <unistd.h>

/* Ubuntu 24.04 headers may predate the stable Linux 6.5 socket option. */
#ifndef SO_PEERPIDFD
#define SO_PEERPIDFD 77
#endif

#define PEER_SOCKET 3
#define EXPECTED_CGROUP 4

static int live_pidfd(int pidfd) {
    struct pollfd watch = { .fd = pidfd, .events = POLLIN };
    return poll(&watch, 1, 0) == 0;
}

static int valid_cgroup(int descriptor) {
    struct statfs metadata;
    return fstatfs(descriptor, &metadata) == 0 &&
           (unsigned long)metadata.f_type == CGROUP2_SUPER_MAGIC;
}

static int open_cgroup(char *path) {
    if (path[0] != '/') return -1;
    int directory = open("/sys/fs/cgroup", O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_DIRECTORY);
    if (directory < 0) return -1;
    char *component = path + 1;

    while (*component != '\0') {
        char *slash = strchr(component, '/');
        if (slash != NULL) *slash = '\0';
        if (*component == '\0' || strcmp(component, ".") == 0 || strcmp(component, "..") == 0) {
            close(directory);
            return -1;
        }
        const int child = openat(directory, component, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_DIRECTORY);
        close(directory);
        if (child < 0) return -1;
        directory = child;
        if (slash == NULL) break;
        component = slash + 1;
        if (*component == '\0') {
            close(directory);
            return -1;
        }
    }

    return directory;
}

static int peer_cgroup(pid_t pid) {
    char path[64];
    const int length = snprintf(path, sizeof(path), "/proc/%ld/cgroup", (long)pid);
    if (length < 0 || (size_t)length >= sizeof(path)) return -1;
    const int file = open(path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
    if (file < 0) return -1;
    char text[PATH_MAX + 6];
    size_t used = 0;

    while (used < sizeof(text)) {
        const ssize_t received = read(file, text + used, sizeof(text) - used);
        if (received == 0) break;
        if (received < 0) {
            close(file);
            return -1;
        }
        used += (size_t)received;
    }
    close(file);

    if (used < 5 || used == sizeof(text) || memcmp(text, "0::/", 4) != 0 ||
        text[used - 1] != '\n' || memchr(text, '\0', used) != NULL ||
        memchr(text, '\n', used - 1) != NULL)
        return -1;
    text[used - 1] = '\0';

    return open_cgroup(text + 3);
}

static int matches_cgroup(pid_t pid, const struct stat *expected) {
    const int actual = peer_cgroup(pid);
    if (actual < 0) return 0;
    struct stat metadata;
    const int match = valid_cgroup(actual) && fstat(actual, &metadata) == 0 &&
        S_ISDIR(metadata.st_mode) && metadata.st_dev == expected->st_dev &&
        metadata.st_ino == expected->st_ino;
    close(actual);
    return match;
}

int main(int argc, char **argv) {
    if (argc != 2 || argv[1][0] < '0' || argv[1][0] > '9') return 2;
    char *tail;
    errno = 0;
    const unsigned long uid = strtoul(argv[1], &tail, 10);
    if (errno != 0 || *tail != '\0' || uid > UINT32_MAX) return 2;

    struct stat expected;
    if (!valid_cgroup(EXPECTED_CGROUP) || fstat(EXPECTED_CGROUP, &expected) != 0 ||
        !S_ISDIR(expected.st_mode))
        return 2;

    int domain;
    socklen_t size = sizeof(domain);
    if (getsockopt(PEER_SOCKET, SOL_SOCKET, SO_DOMAIN, &domain, &size) != 0 ||
        size != sizeof(domain) || domain != AF_UNIX)
        return 2;
    int type;
    size = sizeof(type);
    if (getsockopt(PEER_SOCKET, SOL_SOCKET, SO_TYPE, &type, &size) != 0 ||
        size != sizeof(type) || type != SOCK_STREAM)
        return 2;

    struct ucred peer;
    size = sizeof(peer);
    if (getsockopt(PEER_SOCKET, SOL_SOCKET, SO_PEERCRED, &peer, &size) != 0 ||
        size != sizeof(peer) || peer.pid <= 1)
        return 2;
    if (peer.uid != (uid_t)uid) return 1;

    int pidfd = -1;
    size = sizeof(pidfd);
    if (getsockopt(PEER_SOCKET, SOL_SOCKET, SO_PEERPIDFD, &pidfd, &size) != 0 ||
        size != sizeof(pidfd) || pidfd < 0)
        return 2;
    /* A recycled numeric PID cannot pass while the original pidfd is dead. */
    const int approved = live_pidfd(pidfd) && matches_cgroup(peer.pid, &expected) &&
        matches_cgroup(peer.pid, &expected) && live_pidfd(pidfd);
    close(pidfd);

    return approved ? 0 : 1;
}
