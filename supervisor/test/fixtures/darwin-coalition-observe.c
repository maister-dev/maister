#include <dlfcn.h>
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

#include "../../native/maister-darwin-service.h"

int main(int argc, char **argv) {
    if (getuid() == 0 || getuid() != geteuid()) return 125;
    if (argc == 4 && strcmp(argv[1], "service") == 0)
        return verify_service_coalition(argv[2], argv[3]);
    if (argc != 2 || argv[1][0] < '1' || argv[1][0] > '9') return 125;
    char *end;
    errno = 0;
    const uint64_t id = strtoull(argv[1], &end, 10);
    if (errno != 0 || *end != '\0' || id <= 1) return 125;
    int (*usage)(uint64_t, void *, size_t) =
        dlsym(RTLD_DEFAULT, "coalition_info_resource_usage");
    // The first two Darwin resource counters are tasks_started and tasks_exited.
    uint64_t counters[64] = { 0 };
    if (usage == NULL || usage(id, counters, sizeof(counters)) != 0 ||
        counters[0] == 0 || counters[0] < counters[1]) return 125;
    return printf("%llu %llu\n", (unsigned long long)counters[0],
        (unsigned long long)counters[1]) < 0 ? 125 : 0;
}
