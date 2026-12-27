#ifndef MAISTER_DARWIN_SERVICE_H
#define MAISTER_DARWIN_SERVICE_H

#include <dlfcn.h>
#include <errno.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <xpc/xpc.h>

// launchd retains the job name for its resource coalition until bootout,
// including after the leader exits and its PID can no longer be inspected.
static int verify_service_coalition(const char *scope, const char *label) {
    if (*scope < '1' || *scope > '9' || !*label) return 125;
    char *end;
    errno = 0;
    const uint64_t id = strtoull(scope, &end, 10);
    if (errno != 0 || *end != '\0' || id <= 1) return 125;
    xpc_object_t (*copy_info)(uint64_t) = dlsym(RTLD_DEFAULT, "xpc_coalition_copy_info");
    if (!copy_info) return 125;
    xpc_object_t info = copy_info(id);
    if (!info) return 125;
    int result = 125;
    if (xpc_get_type(info) == XPC_TYPE_DICTIONARY) {
        const char *name = xpc_dictionary_get_string(info, "name");
        if (name && xpc_dictionary_get_uint64(info, "cid") == id)
            result = strcmp(name, label) == 0 ? 0 : 1;
    }
    xpc_release(info);
    return result;
}

#endif
