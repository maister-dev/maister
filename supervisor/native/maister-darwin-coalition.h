#ifndef MAISTER_DARWIN_COALITION_H
#define MAISTER_DARWIN_COALITION_H

#include <dlfcn.h>
#include <errno.h>
#include <libproc.h>
#include <mach/mach.h>
#include <signal.h>
#include <stdint.h>
#include <time.h>
#include <unistd.h>

// This private libproc flavor is qualified against the running Darwin build.
// https://github.com/apple-oss-distributions/xnu/blob/main/bsd/sys/proc_info_private.h
enum { MAISTER_PROC_PIDCOALITIONINFO = 20, COALITION_PID_CAPACITY = 16384 };

typedef int (*coalition_usage_fn)(uint64_t, void *, size_t);
typedef int (*coalition_signal_fn)(audit_token_t *, int);

struct darwin_coalition {
    uint64_t resource_id;
    coalition_usage_fn usage;
    coalition_signal_fn signal_member;
};

static uint64_t resource_coalition_id(pid_t pid) {
    uint64_t result[5] = { 0 };
    const int bytes = proc_pidinfo(pid, MAISTER_PROC_PIDCOALITIONINFO, 0,
        result, sizeof(result));
    return bytes == (int)sizeof(result) ? result[0] : 0;
}

static int coalition_task_count(struct darwin_coalition scope) {
    // The first two fields of coalition_resource_usage are monotonic
    // tasks_started and tasks_exited. Libsystem accepts a larger buffer.
    uint64_t usage[64] = { 0 };
    if (scope.usage(scope.resource_id, usage, sizeof(usage)) != 0 ||
        usage[0] < usage[1] || usage[0] - usage[1] > INT32_MAX) return -1;
    return (int)(usage[0] - usage[1]);
}

static int fresh_launchd_coalition(struct darwin_coalition *scope) {
    if (getppid() != 1) return -1;
    const struct darwin_coalition current = {
        .resource_id = resource_coalition_id(getpid()),
        .usage = (coalition_usage_fn)dlsym(RTLD_DEFAULT, "coalition_info_resource_usage"),
        .signal_member = (coalition_signal_fn)dlsym(RTLD_DEFAULT, "proc_signal_with_audittoken"),
    };
    if (current.resource_id <= 1 || current.usage == NULL ||
        current.signal_member == NULL || coalition_task_count(current) != 1)
        return -1;
    *scope = current;
    return 0;
}

static int stop_coalition_member(pid_t pid, struct darwin_coalition scope) {
    mach_port_name_t name = MACH_PORT_NULL;
    if (task_name_for_pid(mach_task_self(), pid, &name) != KERN_SUCCESS)
        return 0; // A vanished task cannot authorize a signal.
    audit_token_t identity;
    mach_msg_type_number_t words = TASK_AUDIT_TOKEN_COUNT;
    const kern_return_t status = task_info(name, TASK_AUDIT_TOKEN,
        (task_info_t)&identity, &words);
    if (mach_port_deallocate(mach_task_self(), name) != KERN_SUCCESS) return -1;
    if (status != KERN_SUCCESS || words != TASK_AUDIT_TOKEN_COUNT ||
        resource_coalition_id(pid) != scope.resource_id) return 0;

    // The kernel checks the token's PID generation at signal delivery.
    const int result = scope.signal_member(&identity, SIGKILL);
    return result == 0 || result == ESRCH ? 0 : -1;
}

static int retire_coalition_members(struct darwin_coalition scope,
        pid_t coordinator, uint64_t deadline) {
    const pid_t self = getpid();
    const struct timespec recheck = { .tv_sec = 0, .tv_nsec = 10000000 };
    pid_t members[COALITION_PID_CAPACITY];
    do {
        const int tasks = coalition_task_count(scope);
        const int keep = coordinator != self &&
            resource_coalition_id(coordinator) == scope.resource_id ? 2 : 1;
        if (tasks == keep) return 0;
        if (tasks < keep) return -1;

        const int bytes = proc_listpids(PROC_RUID_ONLY, getuid(), members,
            sizeof(members));
        if (bytes <= 0 || bytes >= (int)sizeof(members) ||
            bytes % (int)sizeof(members[0]) != 0) return -1;
        for (size_t i = 0; i < (size_t)bytes / sizeof(members[0]); i++) {
            const pid_t candidate = members[i];
            if (candidate <= 1 || candidate == self || candidate == coordinator ||
                resource_coalition_id(candidate) != scope.resource_id) continue;
            if (stop_coalition_member(candidate, scope) != 0) return -1;
        }
        struct timespec remaining = recheck;
        while (nanosleep(&remaining, &remaining) != 0) {
            if (errno != EINTR) return -1;
        }
    } while (clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW) < deadline);
    return -1;
}

#endif
