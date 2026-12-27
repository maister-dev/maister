#include <arpa/inet.h>
#include <bsm/libbsm.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>
#include <stdlib.h>
#include <sys/proc_info.h>
#include <sys/un.h>

#include "maister-darwin-coalition.h"
#include "maister-darwin-service.h"

enum { ACCEPTED_FD = 3, FD_CAPACITY = 4096, PROCESS_CAPACITY = 256 };

struct process_identity {
    pid_t pid;
    int version;
};

static int member_version(pid_t pid, uint64_t coalition) {
    struct proc_bsdinfo details;
    if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &details, sizeof(details)) !=
        (int)sizeof(details) || details.pbi_uid != getuid() || details.pbi_ruid != getuid())
        return 0;
    mach_port_name_t task = MACH_PORT_NULL;
    if (task_name_for_pid(mach_task_self(), pid, &task) != KERN_SUCCESS)
        return 0;
    audit_token_t token;
    mach_msg_type_number_t words = TASK_AUDIT_TOKEN_COUNT;
    const kern_return_t result = task_info(task, TASK_AUDIT_TOKEN,
        (task_info_t)&token, &words);
    const bool same_coalition = resource_coalition_id(pid) == coalition;
    audit_token_t checked;
    mach_msg_type_number_t checked_words = TASK_AUDIT_TOKEN_COUNT;
    const kern_return_t checked_result = task_info(task, TASK_AUDIT_TOKEN,
        (task_info_t)&checked, &checked_words);
    const kern_return_t closed = mach_port_deallocate(mach_task_self(), task);
    if (closed != KERN_SUCCESS || result != KERN_SUCCESS || words != TASK_AUDIT_TOKEN_COUNT ||
        checked_result != KERN_SUCCESS || checked_words != TASK_AUDIT_TOKEN_COUNT ||
        audit_token_to_pid(token) != pid || !same_coalition ||
        audit_token_to_pidversion(token) != audit_token_to_pidversion(checked)) return 0;
    return audit_token_to_pidversion(token);
}

static bool launchd_monitor(struct process_identity monitor, uint64_t coalition) {
    struct proc_bsdinfo details;
    return member_version(monitor.pid, coalition) == monitor.version &&
        proc_pidinfo(monitor.pid, PROC_PIDTBSDINFO, 0, &details, sizeof(details)) ==
            (int)sizeof(details) && details.pbi_ppid == 1 &&
        member_version(monitor.pid, coalition) == monitor.version;
}

static bool read_socket(pid_t pid, int fd, struct socket_fdinfo *snapshot) {
    return proc_pidfdinfo(pid, fd, PROC_PIDFDSOCKETINFO, snapshot, sizeof(*snapshot))
        == (int)sizeof(*snapshot);
}

static bool established_loopback(const struct socket_info *socket) {
    if (socket->soi_family != AF_INET || socket->soi_type != SOCK_STREAM ||
        socket->soi_protocol != IPPROTO_TCP || socket->soi_kind != SOCKINFO_TCP ||
        socket->soi_so == 0 || socket->soi_error != 0 ||
        socket->soi_proto.pri_tcp.tcpsi_state != TSI_S_ESTABLISHED) return false;
    const struct in_sockinfo *ip = &socket->soi_proto.pri_tcp.tcpsi_ini;
    return ip->insi_vflag == INI_IPV4 && ip->insi_lport != 0 && ip->insi_fport != 0 &&
        ip->insi_laddr.ina_46.i46a_addr4.s_addr == htonl(INADDR_LOOPBACK) &&
        ip->insi_faddr.ina_46.i46a_addr4.s_addr == htonl(INADDR_LOOPBACK);
}

static bool reciprocal(const struct socket_info *accepted, const struct socket_info *peer) {
    const struct in_sockinfo *server = &accepted->soi_proto.pri_tcp.tcpsi_ini;
    const struct in_sockinfo *client = &peer->soi_proto.pri_tcp.tcpsi_ini;
    return established_loopback(peer) && accepted->soi_so != peer->soi_so &&
        server->insi_lport == client->insi_fport && server->insi_fport == client->insi_lport;
}

static bool same_socket(const struct socket_info *first, const struct socket_info *second) {
    return first->soi_so == second->soi_so && first->soi_pcb == second->soi_pcb &&
        first->soi_proto.pri_tcp.tcpsi_ini.insi_gencnt ==
            second->soi_proto.pri_tcp.tcpsi_ini.insi_gencnt;
}

static bool inspect_peer(pid_t pid, const struct socket_info *accepted,
        int *peer_fd, struct socket_fdinfo *peer) {
    struct proc_fdinfo descriptors[FD_CAPACITY];
    const int bytes = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, descriptors, sizeof(descriptors));
    if (bytes <= 0 || bytes >= (int)sizeof(descriptors) ||
        bytes % (int)sizeof(descriptors[0]) != 0) return false;
    *peer_fd = -1;
    for (size_t i = 0; i < (size_t)bytes / sizeof(descriptors[0]); ++i) {
        if (descriptors[i].proc_fdtype != PROX_FDTYPE_SOCKET) continue;
        struct socket_fdinfo candidate;
        if (!read_socket(pid, descriptors[i].proc_fd, &candidate)) return false;
        if (!reciprocal(accepted, &candidate.psi)) continue;
        if (*peer_fd != -1) return false;
        *peer_fd = descriptors[i].proc_fd;
        *peer = candidate;
    }
    return true;
}

// Scope discovery starts at the attested monitor and never scans unrelated jobs.
// Snapshot evidence cannot prove exclusive ownership of transferable descriptors.
static bool corroborate(struct process_identity monitor, uint64_t coalition) {
    struct socket_fdinfo accepted;
    if (!launchd_monitor(monitor, coalition) ||
        !read_socket(getpid(), ACCEPTED_FD, &accepted) ||
        !established_loopback(&accepted.psi)) return false;

    struct process_identity members[PROCESS_CAPACITY] = { monitor };
    size_t count = 1;
    struct socket_fdinfo peer;
    int peer_fd = -1;
    struct process_identity client = { 0 };
    for (size_t i = 0; i < count; ++i) {
        const struct process_identity parent = members[i];
        if (member_version(parent.pid, coalition) != parent.version) return false;
        struct socket_fdinfo candidate;
        int candidate_fd;
        if (!inspect_peer(parent.pid, &accepted.psi, &candidate_fd, &candidate)) return false;
        if (candidate_fd >= 0) {
            if (peer_fd >= 0) return false;
            peer_fd = candidate_fd;
            peer = candidate;
            client = parent;
        }

        pid_t children[PROCESS_CAPACITY];
        const int children_count = proc_listchildpids(parent.pid, children, sizeof(children));
        if (children_count < 0 || (size_t)children_count >= PROCESS_CAPACITY ||
            (size_t)children_count >= PROCESS_CAPACITY - count ||
            member_version(parent.pid, coalition) != parent.version) return false;
        for (int j = 0; j < children_count; ++j) {
            const int version = member_version(children[j], coalition);
            if (version == 0) return false;
            members[count++] = (struct process_identity){ children[j], version };
        }
    }

    struct socket_fdinfo accepted_again, peer_again;
    return peer_fd >= 0 &&
        read_socket(client.pid, peer_fd, &peer_again) &&
        same_socket(&peer.psi, &peer_again.psi) &&
        read_socket(getpid(), ACCEPTED_FD, &accepted_again) &&
        established_loopback(&accepted_again.psi) &&
        same_socket(&accepted.psi, &accepted_again.psi) &&
        reciprocal(&accepted_again.psi, &peer_again.psi) &&
        member_version(client.pid, coalition) == client.version &&
        launchd_monitor(monitor, coalition);
}

static bool corroborate_unix(struct process_identity monitor, uint64_t coalition,
        bool exact_monitor) {
    struct sockaddr_un endpoint;
    socklen_t endpoint_size = sizeof(endpoint);
    int type;
    socklen_t type_size = sizeof(type);
    audit_token_t token;
    socklen_t token_size = sizeof(token);
    if (!launchd_monitor(monitor, coalition) ||
        getsockname(ACCEPTED_FD, (struct sockaddr *)&endpoint, &endpoint_size) != 0 ||
        endpoint_size < offsetof(struct sockaddr_un, sun_path) || endpoint.sun_family != AF_UNIX ||
        getsockopt(ACCEPTED_FD, SOL_SOCKET, SO_TYPE, &type, &type_size) != 0 ||
        type_size != sizeof(type) || type != SOCK_STREAM ||
        getsockopt(ACCEPTED_FD, SOL_LOCAL, LOCAL_PEERTOKEN, &token, &token_size) != 0 ||
        token_size != sizeof(token) || audit_token_to_ruid(token) != getuid() ||
        audit_token_to_euid(token) != getuid()) return false;
    const pid_t peer = audit_token_to_pid(token);
    const int version = audit_token_to_pidversion(token);
    return peer > 1 && version > 0 &&
        (!exact_monitor || (peer == monitor.pid && version == monitor.version)) &&
        member_version(peer, coalition) == version &&
        launchd_monitor(monitor, coalition);
}

static uint64_t parse_positive(const char *string) {
    if (string[0] < '1' || string[0] > '9') return 0;
    char *end;
    errno = 0;
    const uint64_t value = strtoull(string, &end, 10);
    return errno == 0 && *end == '\0' ? value : 0;
}

static int print_monitor_identity(pid_t pid) {
    const uint64_t coalition = resource_coalition_id(pid);
    if (coalition <= 1) return 1;
    const int version = member_version(pid, coalition);
    const struct process_identity monitor = { pid, version };
    if (version <= 0 || !launchd_monitor(monitor, coalition)) return 1;
    return printf("%d %llu\n", version, (unsigned long long)coalition) < 0 ? 125 : 0;
}

int main(int argc, char **argv) {
    if (getuid() == 0 || getuid() != geteuid()) return 125;
    if (argc == 4 && strcmp(argv[1], "service") == 0)
        return verify_service_coalition(argv[2], argv[3]);
    if (argc == 3 && strcmp(argv[1], "monitor") == 0) {
        const uint64_t pid = parse_positive(argv[2]);
        return pid > 1 && pid <= INT32_MAX ? print_monitor_identity((pid_t)pid) : 125;
    }
    const bool exact_monitor = argc == 5 && strcmp(argv[1], "unix-monitor") == 0;
    const bool unix_socket = exact_monitor || (argc == 5 && strcmp(argv[1], "unix") == 0);
    if (argc != 4 && !unix_socket) return 125;
    char **identity = &argv[unix_socket ? 2 : 1];
    const uint64_t monitor_pid = parse_positive(identity[0]);
    const uint64_t monitor_version = parse_positive(identity[1]);
    const uint64_t coalition = parse_positive(identity[2]);
    if (monitor_pid <= 1 || monitor_pid > INT32_MAX || monitor_version > INT32_MAX ||
        monitor_version == 0 || coalition <= 1) return 125;
    const struct process_identity monitor = { (pid_t)monitor_pid, (int)monitor_version };
    if (unix_socket) return corroborate_unix(monitor, coalition, exact_monitor) ? 0 : 1;
    return corroborate(monitor, coalition) ? 0 : 1;
}
