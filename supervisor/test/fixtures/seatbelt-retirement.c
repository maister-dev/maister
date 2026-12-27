#include <arpa/inet.h>
#define main seatbelt_gate_main
#include "../../native/maister-seatbelt-exec.c"
#undef main

static int connect_route(const char *port, const char *origin_port) {
    char *end;
    const long number = strtol(port, &end, 10);
    if (*end != '\0' || number < 1 || number > UINT16_MAX)
        return refuse("fixture route port");
    const struct sockaddr_in address = {
        .sin_len = sizeof(address),
        .sin_family = AF_INET,
        .sin_addr.s_addr = htonl(INADDR_LOOPBACK),
        .sin_port = htons((uint16_t)number),
    };
    const int fd = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (fd < 0 || connect(fd, (const struct sockaddr *)&address, sizeof(address)) != 0)
        return refuse("fixture route connection");
    const long origin = strtol(origin_port, &end, 10);
    if (*end != '\0' || origin < 1 || origin > UINT16_MAX)
        return refuse("fixture origin port");
    char request[192];
    const int length = snprintf(request, sizeof(request),
        "CONNECT owned.lease.invalid:%ld HTTP/1.1\r\nHost: owned.lease.invalid:%ld\r\n\r\n", origin, origin);
    const char answer[] = "HTTP/1.1 200 Connection Established\r\n\r\n";
    if (length < 1 || (size_t)length >= sizeof(request) || write(fd, request, (size_t)length) != length)
        return refuse("fixture route request");
    char byte;
    for (size_t index = 0; index < sizeof(answer) - 1; index++) {
        if (read(fd, &byte, 1) != 1 || byte != answer[index])
            return refuse("fixture route acknowledgement");
    }
    if (write(fd, "E", 1) != 1 || read(fd, &byte, 1) != 1 || byte != 'E' ||
        write(STDOUT_FILENO, "routed\n", 7) != 7)
        return refuse("fixture route payload");
    return read(STDIN_FILENO, &byte, 1) == 1 ? 0 : 126;
}

static int hold_separate_group(void) {
    int ready[2];
    if (pipe(ready) != 0) return refuse("fixture pipe");
    const pid_t child = fork();
    if (child < 0) return refuse("fixture fork");
    if (child == 0) {
        close(ready[0]);
        if (setsid() < 0 || write(ready[1], "R", 1) != 1) _exit(125);
        close(ready[1]);
        close(STDIN_FILENO);
        close(STDOUT_FILENO);
        close(STDERR_FILENO);
        // Bound the fixture even if every observer and the gate disappear.
        sleep(30);
        _exit(0);
    }

    close(ready[1]);
    char observed;
    if (read(ready[0], &observed, 1) != 1 || observed != 'R')
        return refuse("fixture process group");
    close(ready[0]);
    if (printf("ready %d %d\n", getpid(), child) < 0 || fflush(stdout) != 0)
        return refuse("fixture witness");
    // A byte closes only the leader. EOF from a lost controller leaves the
    // worker live so retirement must come from the native control lease.
    const ssize_t received = read(STDIN_FILENO, &observed, 1);
    if (received == 1) return 0;
    if (received == 0) {
        sleep(30);
        return 126;
    }
    return 125;
}

int main(int argc, char **argv) {
    if (argc == 4 && strcmp(argv[1], "owned-connect") == 0)
        return connect_route(argv[2], argv[3]);
    if (argc == 2 && strcmp(argv[1], "session-stdio") == 0) {
        if (write(STDOUT_FILENO, "stdout\n", 7) != 7 ||
            write(STDERR_FILENO, "stderr\n", 7) != 7)
            return refuse("session fixture streams");
        char command;
        if (read(STDIN_FILENO, &command, 1) != 1) return 126;
        return command == 'Q' ? 125 : 0;
    }
    if (argc == 2 && strcmp(argv[1], "hold") == 0)
        return hold_separate_group();
    if ((argc == 2 || (argc == 3 && strcmp(argv[2], "legacy-env") == 0)) &&
        strcmp(argv[1], "owned-effect") == 0) {
        if (argc == 2 && (getenv("SSH_AUTH_SOCK") != NULL || getenv("PATH") != NULL))
            return refuse("owned fixture inherited the launchd environment");
        const int marker = open("owned-effect", O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600);
        if (marker < 0 || write(marker, "owned\n", 6) != 6 || close(marker) != 0)
            return refuse("owned fixture effect");
        return 0;
    }
    if (argc == 2 && strcmp(argv[1], "refuse") == 0) {
        if (printf("refusal %d\n", getpid()) < 0 || fflush(stdout) != 0)
            return refuse("fixture refusal witness");
        char command;
        if (read(STDIN_FILENO, &command, 1) != 1) return 126;
        return 125;
    }
    if (argc == 3 && strcmp(argv[1], "coalition-id") == 0) {
        char *end;
        errno = 0;
        const long pid = strtol(argv[2], &end, 10);
        if (errno != 0 || *end != '\0' || pid < 2 || pid > INT_MAX)
            return refuse("fixture PID");
        const uint64_t scope = resource_coalition_id((pid_t)pid);
        if (scope == 0) return refuse("fixture coalition lookup");
        printf("%llu\n", (unsigned long long)scope);
        return 0;
    }
    return refuse("fixture arguments");
}
