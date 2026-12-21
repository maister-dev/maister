#include <arpa/inet.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

static const char session_id[] = "maister-offline-acp";

// A fresh adapter must have a new HOME. A resume must see the original session.
static int start_session(void) {
    const char *home = getenv("CODEX_HOME");
    char path[PATH_MAX];
    if (!home || snprintf(path, sizeof(path), "%s/session.fixture", home) >= (int)sizeof(path))
        return -1;
    const int descriptor = open(path, O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW, 0600);
    if (descriptor < 0) return -1;
    const ssize_t written = write(descriptor, session_id, sizeof(session_id));
    const int closed = close(descriptor);
    return written == sizeof(session_id) && closed == 0 ? 0 : -1;
}

static int reopen_session(void) {
    const char *home = getenv("CODEX_HOME");
    char path[PATH_MAX], retained[sizeof(session_id) + 1];
    if (!home || snprintf(path, sizeof(path), "%s/session.fixture", home) >= (int)sizeof(path))
        return -1;
    const int descriptor = open(path, O_RDONLY | O_NOFOLLOW);
    if (descriptor < 0) return -1;
    const ssize_t length = read(descriptor, retained, sizeof(retained));
    const int closed = close(descriptor);
    return length == sizeof(session_id) && closed == 0 &&
        memcmp(retained, session_id, sizeof(session_id)) == 0 ? 0 : -1;
}

static int respond(long id, const char *result) {
    return printf("{\"jsonrpc\":\"2.0\",\"id\":%ld,\"result\":%s}\n", id, result) < 0 ||
        fflush(stdout) != 0 ? 125 : 0;
}

static int denied(int error) {
    return error == EACCES || error == EPERM;
}

static int open_denied(const char *path, int flags) {
    const int descriptor = open(path, flags | O_NOFOLLOW);
    if (descriptor < 0) return denied(errno);
    close(descriptor);
    return 0;
}

static int companion_matches(const char *path, const char *expected) {
    if (!path || path[0] != '/') return 0;
    char bytes[1024];
    const size_t expected_length = strlen(expected);
    if (expected_length == 0 || expected_length >= sizeof(bytes)) return 0;
    const int descriptor = open(path, O_RDONLY | O_NOFOLLOW);
    if (descriptor < 0) return 0;
    const ssize_t length = read(descriptor, bytes, sizeof(bytes));
    const int closed = close(descriptor);
    return length == (ssize_t)expected_length && closed == 0 &&
        memcmp(bytes, expected, expected_length) == 0 && open_denied(path, O_WRONLY);
}

static int check_companions(const char *profile_text, const char *instructions_text,
                            const char *sibling) {
    const char *profile = getenv("MAISTER_CAPABILITY_PROFILE_PATH");
    const char *instructions = getenv("MAISTER_CAPABILITY_INSTRUCTIONS_PATH");
    if (!companion_matches(profile, profile_text) ||
        !companion_matches(instructions, instructions_text) ||
        !open_denied(sibling, O_RDONLY) || !open_denied(sibling, O_WRONLY))
        return 0;
    char parent[PATH_MAX];
    const char *separator = strrchr(profile, '/');
    const size_t length = (size_t)(separator - profile);
    if (length == 0 || length >= sizeof(parent)) return 0;
    memcpy(parent, profile, length);
    parent[length] = '\0';
    DIR *directory = opendir(parent);
    if (directory == NULL) return denied(errno);
    closedir(directory);
    return 0;
}

static int connect_denied(unsigned short port) {
    const int descriptor = socket(AF_INET, SOCK_STREAM, 0);
    if (descriptor < 0) return denied(errno);
    const struct sockaddr_in address = {
        .sin_len = sizeof(address),
        .sin_family = AF_INET,
        .sin_port = htons(port),
        .sin_addr = { .s_addr = htonl(INADDR_LOOPBACK) },
    };
    const int blocked = connect(descriptor, (const struct sockaddr *)&address, sizeof(address)) < 0 &&
        denied(errno);
    close(descriptor);
    return blocked;
}

static int edit_workspace(void) {
    static const char text[] = "Darwin offline ACP edit\n";
    const int descriptor = open("offline-edit.txt", O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW, 0600);
    if (descriptor < 0) return -1;
    const ssize_t written = write(descriptor, text, sizeof(text) - 1);
    const int closed = close(descriptor);
    return written == sizeof(text) - 1 && closed == 0 ? 0 : -1;
}

static int run_prompt(long id, const char *outside, unsigned short port, const char *request) {
    if (getenv("HOME") == NULL || getenv("CODEX_HOME") == NULL || getenv("TMPDIR") == NULL ||
        getenv("OPENAI_API_KEY") != NULL || getenv("SSH_AUTH_SOCK") != NULL ||
        !open_denied(outside, O_RDONLY) || !open_denied(outside, O_WRONLY) ||
        !open_denied(".git", O_WRONLY) || !connect_denied(port)) {
        fputs("Offline ACP boundary refused the fixture\n", stderr);
        return 125;
    }
    if (strstr(request, "defer-offline-edit") != NULL)
        return respond(id, "{\"stopReason\":\"end_turn\"}");
    if (edit_workspace() != 0) {
        fputs("Offline ACP could not edit its worktree\n", stderr);
        return 125;
    }
    if (printf("{\"jsonrpc\":\"2.0\",\"method\":\"session/update\","
        "\"params\":{\"sessionId\":\"%s\",\"update\":{\"sessionUpdate\":\"agent_message_chunk\","
        "\"content\":{\"type\":\"text\",\"text\":\"Offline edit complete\"}}}}\n", session_id) < 0)
        return 125;
    return respond(id, "{\"stopReason\":\"end_turn\"}");
}

int main(int argc, char **argv) {
    if ((argc != 3 && argc != 6) || argv[1][0] != '/' || argv[2][0] < '0' || argv[2][0] > '9')
        return 125;
    char *port_end;
    errno = 0;
    const long port = strtol(argv[2], &port_end, 10);
    if (errno != 0 || *port_end != '\0' || port < 1 || port > 65535)
        return 125;
    char request[65536];
    int stage = 0;

    while (fgets(request, sizeof(request), stdin) != NULL) {
        // The ACP SDK emits compact JSON and numeric request IDs.
        const char *id_field = strstr(request, "\"id\":");
        if (strchr(request, '\n') == NULL || id_field == NULL) return 125;
        const char *id_start = id_field + 5;
        char *end;
        errno = 0;
        const long id = strtol(id_start, &end, 10);
        if (errno != 0 || end == id_start || id < 0 || (*end != ',' && *end != '}')) return 125;

        int status;
        if (stage == 0 && strstr(request, "\"method\":\"initialize\"") != NULL) {
            if (argc == 6 && !check_companions(argv[3], argv[4], argv[5])) {
                fputs("Offline ACP companion boundary refused the fixture\n", stderr);
                return 125;
            }
            stage = 1;
            status = respond(id, "{\"protocolVersion\":1,\"agentCapabilities\":{\"sessionCapabilities\":{\"resume\":{}}},"
                "\"agentInfo\":{\"name\":\"maister-offline-acp\",\"version\":\"1.0.0\"}}");
        } else if (stage == 1 && strstr(request, "\"method\":\"session/new\"") != NULL &&
            strstr(request, "\"mcpServers\":[]") != NULL) {
            if (start_session() != 0) return 125;
            stage = 2;
            char result[80];
            snprintf(result, sizeof(result), "{\"sessionId\":\"%s\"}", session_id);
            status = respond(id, result);
        } else if (stage == 1 && strstr(request, "\"method\":\"session/resume\"") != NULL &&
            strstr(request, "\"sessionId\":\"maister-offline-acp\"") != NULL) {
            if (reopen_session() != 0) return 125;
            stage = 2;
            status = respond(id, "{}");
        } else if (stage == 2 && strstr(request, "\"method\":\"session/prompt\"") != NULL &&
            strstr(request, "\"sessionId\":\"maister-offline-acp\"") != NULL) {
            status = run_prompt(id, argv[1], (unsigned short)port, request);
        } else {
            return 125;
        }
        if (status != 0) return status;
    }
    return ferror(stdin) ? 125 : 0;
}
