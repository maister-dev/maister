#include <errno.h>
#include <fcntl.h>
#include <fts.h>
#include <limits.h>
#include <poll.h>
#include <sandbox.h>
#include <signal.h>
#include <spawn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/acl.h>
#include <sys/event.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#include "maister-darwin-coalition.h"

enum { LEASE_FD = 3, APPLIED_FD = 4, RETIRED_FD = 5 };
enum { MAX_PROBE_VIEW_ENTRIES = 20000 };
enum { OWNED_ENV_HEADER = 5, OWNED_ENV_MAX_BYTES = 8192, OWNED_ENV_MAX_ENTRIES = 64 };
enum scope_event { SCOPE_EXIT, SCOPE_STOP, SCOPE_DEADLINE, SCOPE_ERROR };
enum launch_scope { UNMONITORED, MONITORED_SINGLE, MONITORED_COALITION, MONITORED_OWNED_COALITION };
static const rlim_t max_manifest_integer = 9007199254740991ULL;

struct workload_limits {
    rlim_t cpu_seconds;
    rlim_t address_space_bytes;
};

static int refuse(const char *stage) {
    fprintf(stderr, "Seatbelt execution refused at %s\n", stage);
    return 125;
}

static int64_t clock_milliseconds(clockid_t clock) {
    struct timespec now;
    if (clock_gettime(clock, &now) != 0) return -1;
    return (int64_t)now.tv_sec * 1000 + now.tv_nsec / 1000000;
}

static int read_exact(int descriptor, void *target, size_t remaining) {
    unsigned char *bytes = target;
    while (remaining > 0) {
        const ssize_t count = read(descriptor, bytes, remaining);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) return -1;
        bytes += count;
        remaining -= (size_t)count;
    }
    return 0;
}

static int write_exact(int descriptor, const void *source, size_t remaining) {
    const unsigned char *bytes = source;
    while (remaining > 0) {
        const ssize_t count = write(descriptor, bytes, remaining);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) return -1;
        bytes += count;
        remaining -= (size_t)count;
    }
    return 0;
}

static int pwrite_exact(int descriptor, const void *source, size_t remaining, off_t offset) {
    const unsigned char *bytes = source;
    while (remaining > 0) {
        const ssize_t count = pwrite(descriptor, bytes, remaining, offset);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) return -1;
        bytes += count;
        remaining -= (size_t)count;
        offset += count;
    }
    return 0;
}

static int poll_until_deadline(int descriptor, short events, int timeout_ms, short *revents_out) {
    const int64_t started = clock_milliseconds(CLOCK_MONOTONIC_RAW);
    if (started < 0) return -1;
    const int64_t deadline = started + timeout_ms;
    for (;;) {
        const int64_t now = clock_milliseconds(CLOCK_MONOTONIC_RAW);
        if (now < 0) return -1;
        const int64_t remaining = deadline - now;
        const int wait_ms = remaining <= 0 ? 0 : remaining > INT_MAX ? INT_MAX : (int)remaining;
        struct pollfd pfd = { .fd = descriptor, .events = events };
        const int rc = poll(&pfd, 1, wait_ms);
        if (rc < 0 && errno == EINTR) continue;
        if (rc < 0) return -1;
        if (rc == 0) return 0;
        *revents_out = pfd.revents;
        return 1;
    }
}

static int write_pipe_with_deadline(int descriptor, const void *source, size_t total,
        int64_t deadline_ms, int64_t monotonic_deadline) {
    const int flags = fcntl(descriptor, F_GETFL);
    if (flags < 0 || fcntl(descriptor, F_SETFL, flags | O_NONBLOCK) != 0) return -1;
    const unsigned char *bytes = source;
    size_t sent = 0;
    while (sent < total) {
        const ssize_t count = write(descriptor, bytes + sent, total - sent);
        if (count > 0) {
            sent += (size_t)count;
            continue;
        }
        if (count < 0 && errno == EINTR) continue;
        if (count < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
            const int64_t wall_now = clock_milliseconds(CLOCK_REALTIME);
            const int64_t mono_now = clock_milliseconds(CLOCK_MONOTONIC_RAW);
            if (wall_now < 0 || mono_now < 0) return -1;
            const int64_t rem_wall = deadline_ms - wall_now;
            const int64_t rem_mono = monotonic_deadline - mono_now;
            const int64_t rem = rem_wall < rem_mono ? rem_wall : rem_mono;
            if (rem <= 0) return -2;
            const int wait_ms = rem > INT_MAX ? INT_MAX : (int)rem;
            struct pollfd pfd = { .fd = descriptor, .events = POLLOUT };
            const int rc = poll(&pfd, 1, wait_ms);
            if (rc < 0 && errno == EINTR) continue;
            if (rc == 0) return -2;
            if (rc < 0 || (pfd.revents & (POLLERR | POLLHUP | POLLNVAL)) != 0 ||
                (pfd.revents & POLLOUT) == 0) return -1;
            continue;
        }
        return -1;
    }
    return 0;
}

static int enter_sandbox(const char *profile) {
    const int stderr_copy = fcntl(STDERR_FILENO, F_DUPFD_CLOEXEC, STDERR_FILENO + 1);
    if (stderr_copy < 0) return -1;

    const int sink = open("/dev/null", O_WRONLY | O_CLOEXEC);
    if (sink < 0 || dup2(sink, STDERR_FILENO) < 0) {
        if (sink >= 0) close(sink);
        close(stderr_copy);
        return -1;
    }
    close(sink);

    char *error = NULL;
    // The SDK can print profile text directly to stderr, even with an error buffer.
    // The SDK deprecates the API. The launcher must qualify it on the current OS.
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    const int status = sandbox_init(profile, 0, &error);
    if (error != NULL) sandbox_free_error(error);
#pragma clang diagnostic pop
    const int restored = dup2(stderr_copy, STDERR_FILENO);
    close(stderr_copy);
    return restored < 0 ? -1 : status;
}

static int reap(pid_t child, int *status) {
    pid_t result;
    do { result = waitpid(child, status, 0); } while (result < 0 && errno == EINTR);
    return result == child ? 0 : -1;
}

static int verify_fork_denial(void) {
    const pid_t child = fork();
    if (child == 0) _exit(125);
    if (child < 0) return errno == EPERM ? 0 : -1;
    int status;
    if (reap(child, &status) != 0) return refuse("fork probe retirement");
    return -1;
}

static int verify_spawn_denial(char **arguments, char **environment) {
    posix_spawnattr_t attributes;
    if (posix_spawnattr_init(&attributes) != 0) return -1;
    if (posix_spawnattr_setflags(&attributes,
            POSIX_SPAWN_START_SUSPENDED | POSIX_SPAWN_CLOEXEC_DEFAULT) != 0) {
        posix_spawnattr_destroy(&attributes);
        return -1;
    }
    pid_t child;
    const int result = posix_spawn(&child, arguments[0], NULL, &attributes,
        arguments, environment);
    posix_spawnattr_destroy(&attributes);
    if (result != 0) return result == EPERM ? 0 : -1;

    // A kernel that permits spawning must never run the probe binary.
    int status;
    if (kill(child, SIGKILL) != 0 && errno != ESRCH)
        return refuse("spawn probe kill");
    if (reap(child, &status) != 0) return refuse("spawn probe retirement");
    return -1;
}

static int protected_entry(const char *path, const struct stat *metadata) {
    if (metadata->st_uid != 0 || (metadata->st_mode & 0022) != 0) return 0;
    acl_t acl = acl_get_link_np(path, ACL_TYPE_EXTENDED);
    if (acl == NULL) return errno == ENOENT;
    acl_free(acl);
    return 0;
}

static int verify_view_ancestry(const char *view) {
    char path[PATH_MAX];
    if (strcmp(view, "/") == 0 || realpath(view, path) == NULL ||
        strcmp(path, view) != 0) return -1;

    for (;;) {
        struct stat metadata;
        if (lstat(path, &metadata) != 0 || !S_ISDIR(metadata.st_mode) ||
            !protected_entry(path, &metadata)) return -1;
        if (strcmp(path, "/") == 0) return 0;
        char *slash = strrchr(path, '/');
        slash[slash == path ? 1 : 0] = '\0';
    }
}

static int enter_reviewed_view(char *view) {
    if (verify_view_ancestry(view) != 0) return -1;
    char *const paths[] = { view, NULL };
    FTS *tree = fts_open(paths, FTS_PHYSICAL | FTS_XDEV | FTS_NOCHDIR, NULL);
    if (tree == NULL) return -1;

    struct stat root;
    int result = lstat(view, &root);
    int entries = 0;
    while (result == 0) {
        errno = 0;
        const FTSENT *entry = fts_read(tree);
        if (entry == NULL) {
            result = errno == 0 ? 0 : -1;
            break;
        }
        if (entry->fts_info == FTS_DP) continue;
        if (++entries > MAX_PROBE_VIEW_ENTRIES ||
            (entry->fts_info != FTS_D && entry->fts_info != FTS_F) ||
            entry->fts_statp->st_dev != root.st_dev ||
            (entry->fts_info == FTS_F && entry->fts_statp->st_nlink != 1) ||
            !protected_entry(entry->fts_accpath, entry->fts_statp)) result = -1;
    }
    if (fts_close(tree) != 0 || result != 0) return -1;
    return chdir(view);
}

static int lower_limit(int resource, rlim_t ceiling) {
    if (ceiling == 0) return 0;
    struct rlimit limit;
    if (getrlimit(resource, &limit) != 0) return -1;
    if (limit.rlim_max > ceiling) limit.rlim_max = ceiling;
    if (limit.rlim_cur > limit.rlim_max) limit.rlim_cur = limit.rlim_max;
    struct rlimit applied;
    if (setrlimit(resource, &limit) != 0 || getrlimit(resource, &applied) != 0)
        return -1;
    if (applied.rlim_cur > limit.rlim_cur || applied.rlim_max > limit.rlim_max)
        return -1;
    return 0;
}

static int refuse_confined(int exec_error_fd, const char *reason) {
    if (exec_error_fd >= 0) (void)write_exact(exec_error_fd, "R", 1);
    return refuse(reason);
}

static int execute_confined(char **arguments, char **environment,
        enum launch_scope scope, struct workload_limits limits, int exec_error_fd) {
    const struct rlimit core_limit = { .rlim_cur = 0, .rlim_max = 0 };
    if (setrlimit(RLIMIT_CORE, &core_limit) != 0)
        return refuse_confined(exec_error_fd, "core limit");
    if (lower_limit(RLIMIT_CPU, limits.cpu_seconds) != 0)
        return refuse_confined(exec_error_fd, "CPU limit");
    if (lower_limit(RLIMIT_AS, limits.address_space_bytes) != 0)
        return refuse_confined(exec_error_fd, "address-space limit");

    posix_spawnattr_t attributes;
    posix_spawn_file_actions_t descriptors;
    if (posix_spawnattr_init(&attributes) != 0 ||
        posix_spawn_file_actions_init(&descriptors) != 0)
        return refuse_confined(exec_error_fd, "spawn configuration");
    if (posix_spawnattr_setflags(&attributes,
            POSIX_SPAWN_SETEXEC | POSIX_SPAWN_CLOEXEC_DEFAULT) != 0)
        return refuse_confined(exec_error_fd, "spawn flags");
    for (int descriptor = STDIN_FILENO; descriptor <= STDERR_FILENO; descriptor++) {
        if (posix_spawn_file_actions_addinherit_np(&descriptors, descriptor) != 0)
            return refuse_confined(exec_error_fd, "stdio");
    }
    if (enter_sandbox(arguments[0]) != 0)
        return refuse_confined(exec_error_fd, "profile");
    if (scope == MONITORED_SINGLE &&
        (verify_fork_denial() != 0 ||
        verify_spawn_denial(&arguments[1], environment) != 0))
        return refuse_confined(exec_error_fd, "process boundary");
    if (scope != UNMONITORED) {
        // Keep the installed single-process ABI distinct from coalition evidence.
        const char *proof = scope == MONITORED_SINGLE ? "1" : "C";
        if (write_exact(APPLIED_FD, proof, 1) != 0)
            return refuse_confined(exec_error_fd, "application evidence");
        close(APPLIED_FD);
    }

    // Write 'X' right before SETEXEC so the monitor can distinguish pre-exec
    // signal death (0 bytes), pre-exec refusal ('R'), exec failure ('X','R'),
    // and successful posix_spawn(SETEXEC) (exact single 'X' followed by CLOEXEC EOF).
    if (exec_error_fd >= 0 && write_exact(exec_error_fd, "X", 1) != 0)
        return refuse_confined(exec_error_fd, "exec marker");
    const int exec_error = posix_spawn(NULL, arguments[1], &descriptors, &attributes, &arguments[1], environment);
    char exec_stage[32];
    snprintf(exec_stage, sizeof(exec_stage), "exec errno %d", exec_error);
    return refuse_confined(exec_error_fd, exec_stage);
}

static int watch_coalition(int monitor, int witness,
        struct darwin_coalition coalition, pid_t coordinator) {
    uint64_t deadline = clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW) + 2500000000ULL;
    int confirmed = 0;
    if (signal(SIGPIPE, SIG_IGN) != SIG_ERR &&
        retire_coalition_members(coalition, coordinator, deadline) == 0 &&
        write_exact(witness, "C", 1) == 0) {
        char acknowledgement;
        ssize_t received;
        do { received = read(monitor, &acknowledgement, 1); }
        while (received < 0 && errno == EINTR);
        confirmed = received == 1 && acknowledgement == 'C';
    }
    // The monitor can disappear between the first sweep and acknowledgement.
    if (!confirmed) {
        deadline = clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW) + 2500000000ULL;
        if (retire_coalition_members(coalition, getpid(), deadline) != 0) return 125;
    }
    if (pwrite_exact(RETIRED_FD, "C", 1, 0) != 0 || fsync(RETIRED_FD) != 0) return 125;
    return 0;
}

static int watch_worker_scope(pid_t worker, int monitor, int armed, int witness,
        const struct darwin_coalition *coalition, pid_t coordinator) {
    close(STDIN_FILENO);
    close(STDOUT_FILENO);
    close(STDERR_FILENO);
    close(APPLIED_FD);

    const int queue = kqueue();
    if (queue < 0 || getpgrp() != worker) return 125;
    struct kevent changes[2];
    EV_SET(&changes[0], monitor, EVFILT_READ, EV_ADD, 0, 0, NULL);
    EV_SET(&changes[1], worker, EVFILT_PROC, EV_ADD, NOTE_EXIT, 0, NULL);
    if (kevent(queue, changes, 2, NULL, 0, NULL) != 0 ||
        write_exact(armed, "1", 1) != 0) return 125;
    close(armed);

    struct kevent event;
    int observed;
    do { observed = kevent(queue, NULL, 0, &event, 1, NULL); }
    while (observed < 0 && errno == EINTR);

    if (coalition != NULL)
        return watch_coalition(monitor, witness, *coalition, coordinator);
    // Worker exit and monitor loss both end the group. Membership keeps the
    // group reserved until this watcher delivers the signal.
    if (kill(-worker, SIGKILL) != 0) return 125;
    return 0;
}

static int protect_worker(int monitor, int watcher,
        const struct darwin_coalition *coalition, pid_t coordinator,
        int registration_ready, int barrier_read, int exec_error_write) {
    const pid_t worker = getpid();
    int armed[2];
    if (setsid() != worker || pipe(armed) != 0) return -1;
    const pid_t starter = fork();
    if (starter < 0) return -1;
    if (starter == 0) {
        close(armed[0]);
        if (barrier_read >= 0) close(barrier_read);
        if (registration_ready >= 0) close(registration_ready);
        if (exec_error_write >= 0) close(exec_error_write);
        const pid_t protection = fork();
        if (protection < 0) _exit(125);
        // The watcher stays in the session and holds the lifetime pipe to exit.
        if (protection == 0)
            _exit(watch_worker_scope(worker, monitor, armed[1], watcher,
                coalition, coordinator));
        _exit(0);
    }

    close(armed[1]);
    close(monitor);
    close(watcher);
    // Reap the intermediate process before exec so the worker never owns the watcher.
    int status;
    if (reap(starter, &status) != 0 || !WIFEXITED(status) || WEXITSTATUS(status) != 0) {
        close(armed[0]);
        return -1;
    }
    char ready = 0;
    const int got = read_exact(armed[0], &ready, 1);
    close(armed[0]);
    return got == 0 && ready == '1' ? 0 : -1;
}

static int witness_scope_retired(pid_t group, int watcher) {
    enum { RETIREMENT_WAIT_MS = 2500, GROUP_RECHECK_MS = 10 };
    const uint64_t deadline = clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW) +
        RETIREMENT_WAIT_MS * 1000000ULL;
    short revents = 0;
    if (poll_until_deadline(watcher, POLLIN, RETIREMENT_WAIT_MS, &revents) != 1 ||
        (revents & (POLLIN | POLLHUP)) == 0) return -1;
    char unused;
    ssize_t eof;
    do { eof = read(watcher, &unused, 1); } while (eof < 0 && errno == EINTR);
    if (eof != 0) return -1;

    // The watcher may close its descriptor before the group has disappeared.
    // Check presence only, since the worker's numeric group can now be reused.
    const struct timespec recheck = { .tv_sec = 0, .tv_nsec = GROUP_RECHECK_MS * 1000000L };
    do {
        if (kill(-group, 0) != 0) {
            if (errno == ESRCH) return 0;
            // Darwin can report EPERM while the last member is exiting.
            if (errno != EPERM) return -1;
        }
        struct timespec remaining = recheck;
        while (nanosleep(&remaining, &remaining) != 0) {
            if (errno != EINTR) return -1;
        }
    } while (clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW) < deadline);
    return -1;
}

static uint32_t owned_environment_size(const unsigned char *header) {
    return ((uint32_t)header[1] << 24) | ((uint32_t)header[2] << 16) |
        ((uint32_t)header[3] << 8) | header[4];
}

// The lease can deliver the authorization in multiple socket reads.
static int receive_authorization(unsigned char *frame, size_t *used, intptr_t available) {
    const size_t capacity = OWNED_ENV_HEADER + OWNED_ENV_MAX_BYTES;
    if (available <= 0 || (uintmax_t)available > capacity - *used) return -1;
    const ssize_t count = recv(LEASE_FD, frame + *used, (size_t)available, MSG_DONTWAIT);
    if (count < 0 && (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK)) return 0;
    if (count <= 0) return -1;
    *used += (size_t)count;
    if (frame[0] != 'A') return -1;
    if (*used < OWNED_ENV_HEADER) return 0;
    const uint32_t size = owned_environment_size(frame);
    if (size > OWNED_ENV_MAX_BYTES || *used > OWNED_ENV_HEADER + size) return -1;
    return *used == OWNED_ENV_HEADER + size;
}

static int environment_name_valid(const char *entry, const char *separator) {
    if (separator == entry) return 0;
    for (const char *character = entry; character < separator; character++) {
        const char value = *character;
        if (value == '_' || (value >= 'A' && value <= 'Z') ||
            (value >= 'a' && value <= 'z') ||
            (character != entry && value >= '0' && value <= '9')) continue;
        return 0;
    }
    return 1;
}

static int read_owned_environment(int descriptor, char *payload, char **environment) {
    unsigned char header[OWNED_ENV_HEADER];
    if (read_exact(descriptor, header, sizeof(header)) != 0 || header[0] != 'A') return -1;
    const size_t bytes = owned_environment_size(header);
    if (bytes > OWNED_ENV_MAX_BYTES || read_exact(descriptor, payload, bytes) != 0) return -1;
    const char *end = payload + bytes;
    size_t count = 0;
    for (char *entry = payload; entry < end;) {
        const char *terminator = memchr(entry, '\0', (size_t)(end - entry));
        if (terminator == NULL || count == OWNED_ENV_MAX_ENTRIES) return -1;
        const char *separator = memchr(entry, '=', (size_t)(terminator - entry));
        if (separator == NULL || !environment_name_valid(entry, separator)) return -1;
        const size_t name_size = (size_t)(separator - entry);
        for (size_t index = 0; index < count; index++) {
            if (strncmp(environment[index], entry, name_size) == 0 &&
                environment[index][name_size] == '=') return -1;
        }
        environment[count++] = entry;
        entry += (size_t)(terminator - entry) + 1;
    }
    environment[count] = NULL;
    return 0;
}

static enum scope_event wait_for_scope_event(int queue, pid_t child,
        int watcher, int release, int registration_ready, int timeout_ms, int64_t deadline_ms,
        enum launch_scope scope, const struct darwin_coalition *coalition) {
    struct kevent changes[6];
    EV_SET(&changes[0], LEASE_FD, EVFILT_READ, EV_ADD, 0, 0, NULL);
    EV_SET(&changes[1], child, EVFILT_PROC, EV_ADD, NOTE_EXIT, 0, NULL);
    EV_SET(&changes[2], 1, EVFILT_TIMER, EV_ADD | EV_ONESHOT,
        NOTE_MACH_CONTINUOUS_TIME | NOTE_CRITICAL, timeout_ms, NULL);
    EV_SET(&changes[3], watcher, EVFILT_READ, EV_ADD, 0, 0, NULL);
    int change_count = 4;
    int64_t monotonic_deadline = 0;
    if (scope == MONITORED_OWNED_COALITION) {
        const int64_t started = clock_milliseconds(CLOCK_MONOTONIC_RAW);
        if (started < 0) {
            close(release);
            return SCOPE_ERROR;
        }
        monotonic_deadline = started + timeout_ms;
        EV_SET(&changes[4], 2, EVFILT_TIMER, EV_ADD | EV_ONESHOT,
            NOTE_ABSOLUTE | NOTE_MACH_CONTINUOUS_TIME | NOTE_CRITICAL, deadline_ms, NULL);
        EV_SET(&changes[5], registration_ready, EVFILT_READ, EV_ADD | EV_ONESHOT, 0, 0, NULL);
        change_count += 2;
    }
    if (kevent(queue, changes, change_count, NULL, 0, NULL) != 0) {
        close(release);
        return SCOPE_ERROR;
    }
    if (scope != MONITORED_OWNED_COALITION) {
        const int opened = write_exact(release, "1", 1);
        close(release);
        if (opened != 0) return SCOPE_ERROR;
        release = -1;
    }

    struct kevent event;
    unsigned char authorization[OWNED_ENV_HEADER + OWNED_ENV_MAX_BYTES];
    size_t authorization_bytes = 0;
    bool registered = scope != MONITORED_OWNED_COALITION;
    for (;;) {
        int observed;
        do { observed = kevent(queue, NULL, 0, &event, 1, NULL); }
        while (observed < 0 && errno == EINTR);
        if (!registered && observed == 1 && event.filter == EVFILT_READ &&
            event.ident == (uintptr_t)registration_ready && (event.flags & EV_ERROR) == 0) {
            char ready = 0;
            const int64_t wall_now = clock_milliseconds(CLOCK_REALTIME);
            const int64_t monotonic_now = clock_milliseconds(CLOCK_MONOTONIC_RAW);
            if (wall_now < 0 || monotonic_now < 0) observed = -1;
            else if (wall_now >= deadline_ms || monotonic_now >= monotonic_deadline)
                event.filter = EVFILT_TIMER;
            else if (read_exact(registration_ready, &ready, 1) == 0 && ready == '1') {
                // Only the launchd monitor writes to the control peer before release.
                char registration[64];
                const int length = snprintf(registration, sizeof(registration),
                    "R %d %d %llu\n", getpid(), child, (unsigned long long)coalition->resource_id);
                if (length > 0 && length < (int)sizeof(registration) &&
                    write_exact(LEASE_FD, registration, (size_t)length) == 0) {
                    registered = true;
                    continue;
                }
                observed = -1;
            } else observed = -1;
        }
        if (registered && release >= 0 && observed == 1 && event.filter == EVFILT_READ &&
            event.ident == LEASE_FD && (event.flags & (EV_ERROR | EV_EOF)) == 0) {
            const int received = receive_authorization(authorization, &authorization_bytes, event.data);
            if (received == 0) continue;
            if (received == 1) {
                const int64_t wall_now = clock_milliseconds(CLOCK_REALTIME);
                const int64_t monotonic_now = clock_milliseconds(CLOCK_MONOTONIC_RAW);
                if (wall_now < 0 || monotonic_now < 0) {
                    observed = -1;
                } else if (wall_now >= deadline_ms || monotonic_now >= monotonic_deadline) {
                    // A lease event can arrive alongside a timer event.
                    event.filter = EVFILT_TIMER;
                } else {
                    const int wrote = write_pipe_with_deadline(release, authorization,
                        authorization_bytes, deadline_ms, monotonic_deadline);
                    close(release);
                    release = -1;
                    if (wrote == -2) return SCOPE_DEADLINE;
                    if (wrote != 0) return SCOPE_ERROR;
                    continue;
                }
            }
        }
        if (release < 0 && coalition != NULL && observed == 1 &&
            event.filter == EVFILT_READ && event.ident == (uintptr_t)watcher &&
            (event.flags & (EV_ERROR | EV_EOF)) == 0) {
            // The watcher only writes its retirement witness without closing after
            // observing worker exit. Leave the witness byte unread for
            // acknowledge_coalition_retirement and collect EVFILT_PROC(child).
            struct kevent disarm;
            EV_SET(&disarm, watcher, EVFILT_READ, EV_DELETE, 0, 0, NULL);
            if (kevent(queue, &disarm, 1, NULL, 0, NULL) != 0) return SCOPE_ERROR;
            continue;
        }
        if (release >= 0) {
            // Keep the barrier closed while stopping the unapproved worker.
            if ((observed != 1 || event.filter != EVFILT_PROC) &&
                kill(child, SIGKILL) < 0 && errno != ESRCH) {
                close(release);
                return SCOPE_ERROR;
            }
            close(release);
        }
        if (observed != 1 || (event.flags & EV_ERROR) != 0) return SCOPE_ERROR;
        if (event.filter == EVFILT_PROC) return SCOPE_EXIT;
        if (event.filter == EVFILT_TIMER) return SCOPE_DEADLINE;
        return event.ident == LEASE_FD ? SCOPE_STOP : SCOPE_ERROR;
    }
}

static int valid_scope_retirement_file(void) {
    struct stat metadata;
    const int flags = fcntl(RETIRED_FD, F_GETFL);
    return flags >= 0 && (flags & O_ACCMODE) == O_WRONLY &&
        fstat(RETIRED_FD, &metadata) == 0 && S_ISREG(metadata.st_mode) &&
        metadata.st_uid == geteuid() && (metadata.st_mode & 0777) == 0600 &&
        metadata.st_nlink == 1 && metadata.st_size == 0;
}

static int enter_coalition_workspace(const char *workspace) {
    char resolved[PATH_MAX];
    if (strcmp(workspace, "/") == 0 || realpath(workspace, resolved) == NULL ||
        strcmp(workspace, resolved) != 0) return -1;
    const int directory = open(workspace, O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (directory < 0) return -1;
    struct stat metadata;
    const int ready = fstat(directory, &metadata) == 0 &&
        metadata.st_uid == geteuid() && (metadata.st_mode & 0777) == 0700 &&
        fchdir(directory) == 0;
    close(directory);
    return ready ? 0 : -1;
}

static int same_coalition_workspace(const char *workspace) {
    struct stat pinned;
    struct stat current;
    char resolved[PATH_MAX];
    return realpath(workspace, resolved) != NULL && strcmp(workspace, resolved) == 0 &&
        stat(".", &pinned) == 0 && lstat(workspace, &current) == 0 &&
        S_ISDIR(current.st_mode) && current.st_uid == geteuid() &&
        (current.st_mode & 0777) == 0700 && pinned.st_dev == current.st_dev &&
        pinned.st_ino == current.st_ino;
}

static int acknowledge_coalition_retirement(struct darwin_coalition coalition,
        int watcher, int monitor) {
    short revents = 0;
    char witnessed = 0;
    // The watcher remains alive until the two trusted processes are all that remain.
    if (poll_until_deadline(watcher, POLLIN, 2500, &revents) != 1 ||
        (revents & POLLIN) == 0 ||
        read_exact(watcher, &witnessed, 1) != 0 || witnessed != 'C' ||
        coalition_task_count(coalition) != 2 || write_exact(monitor, "C", 1) != 0)
        return -1;
    return 0;
}

static int supervise(char **arguments, char **environment, int timeout_ms, int64_t deadline_ms,
        char *view, enum launch_scope scope, const struct darwin_coalition *coalition,
        struct workload_limits limits, bool command_exit_proof) {
    if (fcntl(LEASE_FD, F_GETFD) < 0 || fcntl(APPLIED_FD, F_GETFD) < 0 ||
        fcntl(RETIRED_FD, F_GETFD) < 0) return refuse("supervisor channels");
    if (coalition != NULL && !valid_scope_retirement_file())
        return refuse("scope retirement file");
    const int queue = kqueue();
    int barrier[2];
    int monitor[2];
    int watcher[2];
    int exec_error[2];
    int registration_ready[2] = { -1, -1 };
    if (queue < 0 || pipe(barrier) < 0 || pipe(monitor) < 0 || pipe(watcher) < 0 ||
        pipe(exec_error) < 0 ||
        fcntl(exec_error[0], F_SETFD, FD_CLOEXEC) < 0 ||
        fcntl(exec_error[1], F_SETFD, FD_CLOEXEC) < 0 ||
        (scope == MONITORED_OWNED_COALITION && pipe(registration_ready) < 0))
        return refuse("scope setup");
    const pid_t coordinator = getpid();
    const pid_t child = fork();
    if (child < 0) return refuse("scope spawn");
    if (child == 0) {
        close(LEASE_FD);
        if (coalition == NULL) close(RETIRED_FD);
        close(barrier[1]);
        close(monitor[1]);
        close(watcher[0]);
        close(exec_error[0]);
        close(queue);
        if (scope == MONITORED_OWNED_COALITION) {
            close(registration_ready[0]);
            if (protect_worker(monitor[0], watcher[1], coalition, coordinator,
                    registration_ready[1], barrier[0], exec_error[1]) != 0)
                _exit(refuse_confined(exec_error[1], "worker session protection"));
            if (enter_coalition_workspace(view) != 0)
                _exit(refuse_confined(exec_error[1], "owned workspace"));
            // Arm the independent watcher before signaling the monitor to publish readiness.
            if (write_exact(registration_ready[1], "1", 1) != 0)
                _exit(refuse_confined(exec_error[1], "scope registration channel"));
            close(registration_ready[1]);
        }
        char owned_payload[OWNED_ENV_MAX_BYTES];
        char *owned_environment[OWNED_ENV_MAX_ENTRIES + 1];
        if (scope == MONITORED_OWNED_COALITION) {
            if (read_owned_environment(barrier[0], owned_payload, owned_environment) != 0)
                _exit(refuse_confined(exec_error[1], "scope environment authorization"));
            environment = owned_environment;
        } else {
            char start = 0;
            if (read_exact(barrier[0], &start, 1) != 0 || start != '1') {
                (void)write_exact(exec_error[1], "R", 1);
                _exit(125);
            }
        }
        close(barrier[0]);
        if (scope != MONITORED_OWNED_COALITION &&
            protect_worker(monitor[0], watcher[1], coalition, coordinator, -1, -1, exec_error[1]) != 0)
            _exit(refuse_confined(exec_error[1], "worker session protection"));
        if (coalition != NULL) close(RETIRED_FD);
        if (scope == MONITORED_OWNED_COALITION) {
            if (!same_coalition_workspace(view))
                _exit(refuse_confined(exec_error[1], "owned workspace changed"));
        } else if (view != NULL) {
            const int entered = coalition == NULL
                ? enter_reviewed_view(view) : enter_coalition_workspace(view);
            if (entered != 0) _exit(refuse_confined(exec_error[1], "reviewed workspace"));
        }
        _exit(execute_confined(arguments, environment, scope, limits, exec_error[1]));
    }

    close(APPLIED_FD);
    if (registration_ready[1] >= 0) close(registration_ready[1]);
    close(barrier[0]);
    close(monitor[0]);
    close(watcher[1]);
    close(exec_error[1]);
    // Keep monitor[1] open until exit so the watcher observes monitor death.
    enum scope_event event = SCOPE_ERROR;
    if ((coalition != NULL && resource_coalition_id(child) != coalition->resource_id) ||
        signal(SIGPIPE, SIG_IGN) == SIG_ERR) close(barrier[1]);
    else event = wait_for_scope_event(queue, child, watcher[0], barrier[1], registration_ready[0],
        timeout_ms, deadline_ms, scope, coalition);
    if (registration_ready[0] >= 0) close(registration_ready[0]);
    // The worker PID remains reserved until this monitor reaps the child.
    if (event != SCOPE_EXIT &&
        kill(child, SIGKILL) < 0 && errno != ESRCH) return refuse("scope kill");
    int status;
    if (reap(child, &status) != 0)
        return refuse("worker retirement");
    char exec_buf[2] = { 0, 0 };
    size_t exec_bytes = 0;
    while (exec_bytes < sizeof(exec_buf)) {
        const ssize_t n = read(exec_error[0], exec_buf + exec_bytes, sizeof(exec_buf) - exec_bytes);
        if (n < 0) {
            if (errno == EINTR) continue;
            exec_bytes = 0;
            break;
        }
        if (n == 0) break;
        exec_bytes += (size_t)n;
    }
    close(exec_error[0]);
    const bool worker_exec_succeeded = (exec_bytes == 1 && exec_buf[0] == 'X');
    if (coalition != NULL &&
        acknowledge_coalition_retirement(*coalition, watcher[0], monitor[1]) != 0)
        return refuse("coalition acknowledgement");
    if (witness_scope_retired(child, watcher[0]) != 0)
        return refuse("scope retirement");
    if (coalition != NULL && coalition_task_count(*coalition) != 1)
        return refuse("coalition retirement");
    if (event == SCOPE_ERROR)
        return refuse("scope event");
    const bool monitor_killed = event != SCOPE_EXIT &&
        WIFSIGNALED(status) && WTERMSIG(status) == SIGKILL;
    const int expired = event == SCOPE_DEADLINE && monitor_killed;
    if (coalition == NULL && write_exact(RETIRED_FD, expired ? "T" : "1", 1) != 0) {
        return refuse("retirement evidence");
    }
    if (command_exit_proof && worker_exec_succeeded && !monitor_killed) {
        // The watcher proved emptiness, the monitor checked its final membership,
        // and the single 'X'+EOF marker proved posix_spawn(SETEXEC) succeeded —
        // emit exit/signal proof even if SCOPE_STOP/SCOPE_DEADLINE raced a natural
        // worker exit, so a genuine exit 0/125/signal is distinct from gate refusal.
        char proof[16];
        int length = 0;
        if (WIFEXITED(status)) {
            length = snprintf(proof, sizeof(proof), "E%d\n", WEXITSTATUS(status));
        } else if (WIFSIGNALED(status)) {
            length = snprintf(proof, sizeof(proof), "S%d\n", WTERMSIG(status));
        }
        if (length > 0 &&
            (length >= (int)sizeof(proof) ||
            pwrite_exact(RETIRED_FD, proof, (size_t)length, 1) != 0 || fsync(RETIRED_FD) != 0))
            return refuse("workspace command retirement");
    }
    return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
}

static int parse_limit(const char *value, rlim_t maximum, rlim_t *limit) {
    if (value[0] < '0' || value[0] > '9') return -1;
    char *end;
    errno = 0;
    const unsigned long long parsed = strtoull(value, &end, 10);
    if (errno != 0 || *end != '\0' || parsed > maximum) return -1;
    *limit = (rlim_t)parsed;
    return 0;
}

static int move_scope_descriptor(int descriptor) {
    if (descriptor < 0) return -1;
    const int saved = fcntl(descriptor, F_DUPFD_CLOEXEC, RETIRED_FD + 1);
    close(descriptor);
    return saved;
}

static int connect_scope_socket(const char *root, const char *name) {
    struct sockaddr_un address = { .sun_family = AF_UNIX };
    const int length = snprintf(address.sun_path, sizeof(address.sun_path),
        "%s/%s", root, name);
    if (length < 1 || length >= (int)sizeof(address.sun_path)) return -1;
    address.sun_len = SUN_LEN(&address);
    const int channel = socket(AF_UNIX, SOCK_STREAM, 0);
    if (channel < 0) return -1;
    uid_t peer_uid;
    gid_t peer_gid;
    if (connect(channel, (struct sockaddr *)&address, address.sun_len) != 0 ||
        getpeereid(channel, &peer_uid, &peer_gid) != 0 || peer_uid != geteuid()) {
        close(channel);
        return -1;
    }
    return move_scope_descriptor(channel);
}

static int attach_coalition_channels(const char *root) {
    char resolved[PATH_MAX];
    if (realpath(root, resolved) == NULL || strcmp(root, resolved) != 0) return -1;
    const int directory = open(root, O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (directory < 0) return -1;
    struct stat metadata;
    if (fstat(directory, &metadata) != 0 ||
        metadata.st_uid != geteuid() || (metadata.st_mode & 0777) != 0700) {
        close(directory);
        return -1;
    }

    const int retirement = move_scope_descriptor(openat(directory, "retired",
        O_WRONLY | O_NOFOLLOW | O_CLOEXEC));
    close(directory);
    if (retirement < 0) return -1;
    const int io = connect_scope_socket(root, "io");
    const int errors = connect_scope_socket(root, "err");
    const int control = connect_scope_socket(root, "ctrl");
    if (io < 0 || errors < 0 || control < 0 ||
        dup2(io, STDIN_FILENO) < 0 || dup2(io, STDOUT_FILENO) < 0 ||
        dup2(errors, STDERR_FILENO) < 0 || dup2(control, LEASE_FD) < 0 ||
        dup2(control, APPLIED_FD) < 0 || dup2(retirement, RETIRED_FD) < 0) {
        if (io >= 0) close(io);
        if (errors >= 0) close(errors);
        if (control >= 0) close(control);
        close(retirement);
        return -1;
    }
    close(io);
    close(errors);
    close(control);
    close(retirement);
    return 0;
}

static int close_extra_descriptors(int min_fd) {
    const int needed = proc_pidinfo(getpid(), PROC_PIDLISTFDS, 0, NULL, 0);
    if (needed < 0) return -1;
    if (needed == 0) return 0;
    size_t capacity = (size_t)needed + sizeof(struct proc_fdinfo) * 16;
    if (capacity > (size_t)INT_MAX) capacity = (size_t)INT_MAX;
    struct proc_fdinfo *fds = NULL;
    int bytes = 0;
    for (;;) {
        struct proc_fdinfo *grown = realloc(fds, capacity);
        if (grown == NULL) {
            free(fds);
            return -1;
        }
        fds = grown;
        bytes = proc_pidinfo(getpid(), PROC_PIDLISTFDS, 0, fds, (int)capacity);
        if (bytes < 0 || (size_t)bytes % sizeof(struct proc_fdinfo) != 0) {
            free(fds);
            return -1;
        }
        if ((size_t)bytes + sizeof(struct proc_fdinfo) <= capacity) break;
        if (capacity >= (size_t)INT_MAX) {
            free(fds);
            return -1;
        }
        capacity = capacity > (size_t)INT_MAX / 2 ? (size_t)INT_MAX : capacity * 2;
    }
    const size_t count = (size_t)bytes / sizeof(struct proc_fdinfo);
    for (size_t index = 0; index < count; index++) {
        if (fds[index].proc_fd >= min_fd) {
            (void)close(fds[index].proc_fd);
        }
    }
    free(fds);
    return 0;
}

int main(int argc, char **argv, char **environment) {
    if (geteuid() == 0 || getuid() != geteuid() || getgid() != getegid())
        return refuse("identity");
    const int probe = argc > 1 && strcmp(argv[1], "supervise-probe") == 0;
    const int owned = argc > 1 && strcmp(argv[1], "supervise-owned-coalition") == 0;
    const int cohort = owned || (argc > 1 && strcmp(argv[1], "supervise-coalition") == 0);
    const int supervised = probe || cohort ||
        (argc > 1 && strcmp(argv[1], "supervise") == 0);
    const int min_extra_fd = (supervised && !cohort) ? RETIRED_FD + 1 : STDERR_FILENO + 1;
    if (close_extra_descriptors(min_extra_fd) != 0)
        return refuse("descriptors");
    int first = cohort ? 5 : probe ? 4 : supervised ? 3 : 1;
    rlim_t deadline_ms = 0;
    bool command_exit_proof = false;
    struct workload_limits limits = { 0 };
    if (owned) {
        if (argc <= first + 1 || strcmp(argv[first], "--deadline-ms") != 0 ||
            parse_limit(argv[first + 1], INT64_MAX / 1000000, &deadline_ms) != 0 ||
            deadline_ms == 0)
            return refuse("owned scope deadline");
        first += 2;
        if (argc > first && strcmp(argv[first], "--command-exit-proof") == 0) {
            command_exit_proof = true;
            first++;
        }
    }
    if (supervised && argc > first && strcmp(argv[first], "--limits") == 0) {
        if (argc <= first + 2 ||
            parse_limit(argv[first + 1], INT_MAX, &limits.cpu_seconds) != 0 ||
            parse_limit(argv[first + 2], max_manifest_integer, &limits.address_space_bytes) != 0)
            return refuse("resource limits");
        first += 3;
    }
    if (argc <= first + 1 || argv[first][0] == '\0' || argv[first + 1][0] != '/')
        return refuse("arguments");
    if (supervised) {
        char *end;
        errno = 0;
        const long duration = strtol(argv[2], &end, 10);
        if (errno != 0 || *end != '\0' || duration < 1 || duration > INT_MAX)
            return refuse("deadline");
        struct darwin_coalition coalition;
        if (cohort) {
            if (fresh_launchd_coalition(&coalition) != 0)
                return refuse("dedicated launchd coalition");
            if (attach_coalition_channels(argv[3]) != 0)
                return refuse("coalition channels");
        }
        char *offline_environment[] = { NULL };
        return supervise(&argv[first], owned ? offline_environment : environment,
            (int)duration, (int64_t)deadline_ms,
            cohort ? argv[4] : probe ? argv[3] : NULL,
            owned ? MONITORED_OWNED_COALITION : cohort ? MONITORED_COALITION : MONITORED_SINGLE,
            cohort ? &coalition : NULL, limits, command_exit_proof);
    }
    return execute_confined(&argv[first], environment, UNMONITORED, limits, -1);
}
