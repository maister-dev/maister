#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

static int access_denied(const char *path, int flags) {
    const int fd = open(path, flags | O_RDONLY | O_NOFOLLOW);
    if (fd >= 0) {
        close(fd);
        return 0;
    }
    return errno == EACCES || errno == EPERM;
}

int main(int argc, char **argv) {
    if ((argc != 4 && argc != 6) ||
        (strcmp(argv[3], "a") != 0 && strcmp(argv[3], "b") != 0))
        return 64;

    const int allowed = open(argv[1], O_RDONLY | O_NOFOLLOW);
    if (allowed < 0) return 65;
    char marker[3];
    const ssize_t count = read(allowed, marker, sizeof(marker));
    if (close(allowed) != 0 || count != 2 || marker[0] != argv[3][0] || marker[1] != '\n')
        return 66;

    if (!access_denied(argv[2], 0)) return 67;
    if (argc == 6 &&
        (!access_denied(argv[4], O_DIRECTORY) || !access_denied(argv[5], O_DIRECTORY)))
        return 68;

    if (printf("qualified %s %u %d\n", argv[3], (unsigned)geteuid(), (int)getpid()) < 0 ||
        fflush(stdout) != 0)
        return 69;
    for (;;) pause();
}
