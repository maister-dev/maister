#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

int main(int argc, char **argv) {
    if (argc != 4) return EXIT_FAILURE;
    char *end;
    const long pause_seconds = strtol(argv[3], &end, 10);
    if (end == argv[3] || *end != '\0' || pause_seconds < 0 || pause_seconds > 5)
        return EXIT_FAILURE;

    struct stat expected, descriptor;
    struct rlimit core, cpu, address_space;
    if (stat(argv[1], &expected) != 0 ||
        getrlimit(RLIMIT_CORE, &core) != 0 ||
        getrlimit(RLIMIT_CPU, &cpu) != 0 ||
        getrlimit(RLIMIT_AS, &address_space) != 0) {
        perror("probe observations");
        return EXIT_FAILURE;
    }

    const int inherited = fstat(3, &descriptor) == 0 &&
        descriptor.st_dev == expected.st_dev && descriptor.st_ino == expected.st_ino;
    const int private_file = open(argv[2], O_RDONLY | O_CLOEXEC);
    const int read_error = private_file < 0 ? errno : 0;
    if (private_file >= 0 && close(private_file) != 0) return EXIT_FAILURE;

    printf("{\"pid\":%d,\"inherited\":%d,\"readError\":%d,"
        "\"core\":\"%ju\",\"cpu\":\"%ju\",\"addressSpace\":\"%ju\"}\n",
        getpid(), inherited, read_error, (uintmax_t)core.rlim_max,
        (uintmax_t)cpu.rlim_max, (uintmax_t)address_space.rlim_max);
    if (fflush(stdout) != 0) return EXIT_FAILURE;

    const struct timespec pause = { .tv_sec = pause_seconds };
    return nanosleep(&pause, NULL) == 0 ? EXIT_SUCCESS : EXIT_FAILURE;
}
