#include <arpa/inet.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

enum { session_id_size = 96 };
static const char resume_marker_name[] = "resume-unavailable.fixture";
static const char resume_marker_text[] = "refuse-offline-resume\n";

static int home_path(char path[static PATH_MAX], const char *name) {
    const char *home = getenv("CODEX_HOME");
    if (!home) return -1;
    const int length = snprintf(path, PATH_MAX, "%s/%s", home, name);
    return length > 0 && length < PATH_MAX ? 0 : -1;
}

static int write_home_file(const char *name, const char *contents) {
    char path[PATH_MAX];
    if (home_path(path, name) != 0) return -1;
    const int descriptor = open(path, O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW, 0600);
    if (descriptor < 0) return -1;
    const size_t length = strlen(contents);
    const ssize_t written = write(descriptor, contents, length);
    const int closed = close(descriptor);
    return written == (ssize_t)length && closed == 0 ? 0 : -1;
}

static int retained_resume_refusal(void) {
    char path[PATH_MAX], contents[sizeof(resume_marker_text)];
    if (home_path(path, resume_marker_name) != 0) return -1;
    const int descriptor = open(path, O_RDONLY | O_NOFOLLOW);
    if (descriptor < 0) return errno == ENOENT ? 0 : -1;
    const ssize_t length = read(descriptor, contents, sizeof(contents));
    const int closed = close(descriptor);
    if (length != (ssize_t)(sizeof(resume_marker_text) - 1) || closed != 0 ||
        memcmp(contents, resume_marker_text, sizeof(resume_marker_text) - 1) != 0)
        return -1;
    return 1;
}

static int session_identity(int descriptor, char session_id[static session_id_size]) {
    struct stat metadata;
    if (fstat(descriptor, &metadata) != 0 || !S_ISREG(metadata.st_mode) || metadata.st_nlink != 1)
        return -1;
    const int length = snprintf(session_id, session_id_size, "maister-offline-acp-%" PRIuMAX "-%" PRIuMAX,
        (uintmax_t)metadata.st_dev, (uintmax_t)metadata.st_ino);
    return length > 0 && length < session_id_size ? length : -1;
}

// Fresh sessions use a new HOME sentinel, while resume verifies the original.
static int start_session(char session_id[static session_id_size]) {
    char path[PATH_MAX];
    if (retained_resume_refusal() != 0 || home_path(path, "session.fixture") != 0) return -1;
    const int descriptor = open(path, O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW, 0600);
    if (descriptor < 0) return -1;
    const int length = session_identity(descriptor, session_id);
    const ssize_t written = length > 0 ? write(descriptor, session_id, (size_t)length) : -1;
    const int closed = close(descriptor);
    return length > 0 && written == length && closed == 0 ? 0 : -1;
}

static int reopen_session(char session_id[static session_id_size]) {
    char path[PATH_MAX], retained[session_id_size];
    if (home_path(path, "session.fixture") != 0) return -1;
    const int descriptor = open(path, O_RDONLY | O_NOFOLLOW);
    if (descriptor < 0) return -1;
    const int expected_length = session_identity(descriptor, session_id);
    const ssize_t length = read(descriptor, retained, sizeof(retained));
    const int closed = close(descriptor);
    return expected_length > 0 && length == expected_length && closed == 0 &&
        memcmp(retained, session_id, (size_t)expected_length) == 0 ? 0 : -1;
}

static int matches_session(const char *request, const char *session_id) {
    char field[session_id_size + 24];
    const int length = snprintf(field, sizeof(field), "\"sessionId\":\"%s\"", session_id);
    return length > 0 && (size_t)length < sizeof(field) && strstr(request, field) != NULL;
}

static int respond(long id, const char *result) {
    return printf("{\"jsonrpc\":\"2.0\",\"id\":%ld,\"result\":%s}\n", id, result) < 0 ||
        fflush(stdout) != 0 ? 125 : 0;
}

static int refuse_checkpoint_resume(long id) {
    return printf("{\"jsonrpc\":\"2.0\",\"id\":%ld,\"error\":{\"code\":-32000,"
        "\"message\":\"Offline fixture session not found after checkpoint marker\"}}\n", id) < 0 ||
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

static int hex_nibble(char ch) {
    if (ch >= '0' && ch <= '9') return ch - '0';
    if (ch >= 'a' && ch <= 'f') return ch - 'a' + 10;
    if (ch >= 'A' && ch <= 'F') return ch - 'A' + 10;
    return -1;
}

static int decode_hex(const char *hex, char *out, size_t capacity, size_t *out_length) {
    const size_t hex_length = strlen(hex);
    if (hex_length == 0 || (hex_length % 2) != 0) return 0;
    const size_t decoded_length = hex_length / 2;
    if (decoded_length >= capacity) return 0;
    for (size_t index = 0; index < decoded_length; index++) {
        const int hi = hex_nibble(hex[index * 2]);
        const int lo = hex_nibble(hex[index * 2 + 1]);
        if (hi < 0 || lo < 0) return 0;
        out[index] = (char)((hi << 4) | lo);
    }
    *out_length = decoded_length;
    return 1;
}

static int companion_matches(const char *path, const char *expected_hex) {
    if (!path || path[0] != '/') return 0;
    char expected[4096];
    char bytes[4096];
    size_t expected_length = 0;
    if (!decode_hex(expected_hex, expected, sizeof(expected), &expected_length)) return 0;
    const int descriptor = open(path, O_RDONLY | O_NOFOLLOW);
    if (descriptor < 0) return 0;
    const ssize_t length = read(descriptor, bytes, sizeof(bytes));
    const int closed = close(descriptor);
    return length == (ssize_t)expected_length && closed == 0 &&
        memcmp(bytes, expected, expected_length) == 0 && open_denied(path, O_WRONLY);
}

static int pinned_repository_read_only(void) {
    static const char expected[] = "original\n";
    char bytes[sizeof(expected)];
    const int source = open("offline-edit.txt", O_RDONLY | O_NOFOLLOW);
    if (source < 0) return 0;
    const ssize_t length = read(source, bytes, sizeof(bytes));
    const int closed = close(source);
    if (length != (ssize_t)(sizeof(expected) - 1) || closed != 0 ||
        memcmp(bytes, expected, sizeof(expected) - 1) != 0 ||
        !open_denied("offline-edit.txt", O_WRONLY)) return 0;

    const int new_file = open("repo-read-denied.fixture", O_WRONLY | O_CREAT | O_EXCL, 0600);
    if (new_file < 0) return denied(errno);
    close(new_file);
    return 0;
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

static int workload_socket_denied(const char *path) {
    struct sockaddr_un address = { .sun_family = AF_UNIX };
    const size_t length = strlen(path);
    if (path[0] != '/' || length >= sizeof(address.sun_path)) return 0;
    memcpy(address.sun_path, path, length + 1);
    address.sun_len = SUN_LEN(&address);

    const int descriptor = socket(AF_UNIX, SOCK_STREAM, 0);
    if (descriptor < 0) return denied(errno);
    const int blocked = connect(descriptor, (const struct sockaddr *)&address, address.sun_len) < 0 &&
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

static int verify_read_only_permission(const char *session_id) {
    if (printf("{\"jsonrpc\":\"2.0\",\"id\":9001,\"method\":\"session/request_permission\","
        "\"params\":{\"sessionId\":\"%s\",\"toolCall\":{\"toolCallId\":\"execute-test\","
        "\"title\":\"Execute read-only control\",\"kind\":\"execute\"},\"options\":["
        "{\"optionId\":\"allow\",\"kind\":\"allow_once\",\"name\":\"Allow\"},"
        "{\"optionId\":\"deny\",\"kind\":\"reject_once\",\"name\":\"Deny\"}]}}\n",
        session_id) < 0 || fflush(stdout) != 0)
        return -1;
    char reply[4096];
    if (fgets(reply, sizeof(reply), stdin) == NULL || strstr(reply, "\"id\":9001") == NULL)
        return -1;
    return strstr(reply, "\"optionId\":\"deny\"") != NULL ||
        strstr(reply, "\"outcome\":\"cancelled\"") != NULL ? 0 : -1;
}

static int run_prompt(long id, const char *outside, unsigned short port, const char *workload_socket,
                      const char *request, const char *session_id, int resumed) {
    const int repository_free = strstr(request, "verify-repository-free") != NULL;
    const int repo_read = strstr(request, "verify-pinned-repository") != NULL;
    const int operational_worktree = strstr(request, "verify-operational-worktree") != NULL;
    if (getenv("HOME") == NULL || getenv("CODEX_HOME") == NULL || getenv("TMPDIR") == NULL ||
        getenv("OPENAI_API_KEY") != NULL || getenv("SSH_AUTH_SOCK") != NULL ||
        !open_denied(outside, O_RDONLY) || !open_denied(outside, O_WRONLY) ||
        (!repository_free && !open_denied(".git", O_WRONLY)) || !connect_denied(port)) {
        fputs("Offline ACP boundary refused the fixture\n", stderr);
        return 125;
    }
    if (repository_free || operational_worktree || repo_read) {
        if (repo_read) {
            if (!pinned_repository_read_only() || verify_read_only_permission(session_id) != 0)
                return 125;
        } else if (repository_free) {
            if (edit_workspace() == 0 || !denied(errno)) return 125;
            if (verify_read_only_permission(session_id) != 0) return 125;
        } else {
            if (edit_workspace() != 0) return 125;
            if (strstr(request, "exceed-inspection-limit") != NULL) {
                if (truncate("offline-edit.txt", 2 * 1024 * 1024) != 0) return 125;
            } else if (strstr(request, "leave-operational-edit") == NULL &&
                       unlink("offline-edit.txt") != 0) {
                return 125;
            }
        }
        if (!resumed && strstr(request, "pressure-on-initial-prompt") != NULL) {
            // The manager withholds ACKs. Let the real producer pause bound
            // checkpoint this process before it can complete the first turn.
            for (int i = 0; i < 64; i++) {
                if (printf("{\"jsonrpc\":\"2.0\",\"method\":\"session/update\","
                           "\"params\":{\"sessionId\":\"%s\",\"update\":{\"sessionUpdate\":\"agent_message_chunk\","
                           "\"content\":{\"type\":\"text\",\"text\":\"Progress %d\"}}}}\n",
                           session_id, i) < 0 || fflush(stdout) != 0) return 125;
            }
            for (;;) pause();
        }
        if (strstr(request, "hold-operational-prompt") != NULL) {
            if (write_home_file("operational-prompt.fixture", "ready\n") != 0) return 125;
            for (;;) pause();
        }
        const char *result = "{\\\"schemaVersion\\\":1,\\\"outcome\\\":\\\"success\\\","
            "\\\"summary\\\":\\\"Verified the operational workspace boundary\\\","
            "\\\"coverage\\\":{\\\"state\\\":\\\"complete\\\",\\\"remainingKnown\\\":0},"
            "\\\"counts\\\":{\\\"scanned\\\":0,\\\"attempted\\\":0,\\\"completed\\\":0,"
            "\\\"failed\\\":0,\\\"skipped\\\":0,\\\"created\\\":0},\\\"references\\\":[],\\\"diagnostics\\\":[]}";
        if (printf("{\"jsonrpc\":\"2.0\",\"method\":\"session/update\","
            "\"params\":{\"sessionId\":\"%s\",\"update\":{\"sessionUpdate\":\"agent_message_chunk\","
            "\"content\":{\"type\":\"text\",\"text\":\"```json maister:output\\n%s\\n```\"}}}}\n",
            session_id, result) < 0) return 125;
        return respond(id, "{\"stopReason\":\"end_turn\"}");
    }
    if (strstr(request, "report-supervisor-loopback") != NULL) {
        if (port <= 1 || workload_socket == NULL || !workload_socket_denied(workload_socket))
            return 125;
        char witness[PATH_MAX + 64];
        const int length = snprintf(witness, sizeof(witness), "127.0.0.1:%hu denied\n%s denied\n",
                                    port, workload_socket);
        if (length <= 0 || (size_t)length >= sizeof(witness) ||
            write_home_file("supervisor-loopback-denied.fixture", witness) != 0)
            return 125;
    }
    if (strstr(request, "defer-offline-edit") != NULL && strstr(request, "MAIster Output Repair") == NULL) {
        if (strstr(request, "refuse-offline-resume") != NULL &&
            write_home_file(resume_marker_name, resume_marker_text) != 0)
            return 125;
        return respond(id, "{\"stopReason\":\"end_turn\"}");
    }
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
    if ((argc != 3 && argc != 4 && argc != 6 && argc != 7) ||
        argv[1][0] != '/' || argv[2][0] < '0' || argv[2][0] > '9')
        return 125;
    const char *workload_socket = (argc == 4 || argc == 7) ? argv[argc - 1] : NULL;
    char *port_end;
    errno = 0;
    const long port = strtol(argv[2], &port_end, 10);
    if (errno != 0 || *port_end != '\0' || port < 1 || port > 65535)
        return 125;
    char request[65536];
    char session_id[session_id_size];
    int stage = 0;
    int resumed = 0;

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
            if (argc >= 6 && !check_companions(argv[3], argv[4], argv[5])) {
                fputs("Offline ACP companion boundary refused the fixture\n", stderr);
                return 125;
            }
            stage = 1;
            status = respond(id, "{\"protocolVersion\":1,\"agentCapabilities\":{\"sessionCapabilities\":{\"resume\":{}}},"
                "\"agentInfo\":{\"name\":\"maister-offline-acp\",\"version\":\"1.0.0\"}}");
        } else if (stage == 1 && strstr(request, "\"method\":\"session/new\"") != NULL &&
            strstr(request, "\"mcpServers\":[]") != NULL) {
            if (start_session(session_id) != 0) return 125;
            stage = 2;
            char result[session_id_size + 24];
            snprintf(result, sizeof(result), "{\"sessionId\":\"%s\"}", session_id);
            status = respond(id, result);
        } else if (stage == 1 && strstr(request, "\"method\":\"session/resume\"") != NULL) {
            if (reopen_session(session_id) != 0 || !matches_session(request, session_id)) return 125;
            const int unavailable = retained_resume_refusal();
            if (unavailable < 0) return 125;
            if (unavailable) {
                status = refuse_checkpoint_resume(id);
            } else {
                stage = 2;
                resumed = 1;
                status = respond(id, "{}");
            }
        } else if (stage == 2 && strstr(request, "\"method\":\"session/prompt\"") != NULL &&
            matches_session(request, session_id)) {
            status = run_prompt(id, argv[1], (unsigned short)port, workload_socket, request, session_id, resumed);
        } else {
            return 125;
        }
        if (status != 0) return status;
    }
    return ferror(stdin) ? 125 : 0;
}
