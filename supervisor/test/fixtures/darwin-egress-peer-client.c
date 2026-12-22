#include <arpa/inet.h>
#include <bsm/libbsm.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/socket.h>
#include <sys/wait.h>

#include "../../native/maister-darwin-coalition.h"

int main(int argc, char **argv) {
    struct darwin_coalition scope;
    if (argc != 3 || fresh_launchd_coalition(&scope) != 0) return 125;
    mach_port_t task;
    audit_token_t token;
    mach_msg_type_number_t words = TASK_AUDIT_TOKEN_COUNT;
    if (task_name_for_pid(mach_task_self(), getpid(), &task) != KERN_SUCCESS ||
        task_info(task, TASK_AUDIT_TOKEN, (task_info_t)&token, &words) != KERN_SUCCESS ||
        words != TASK_AUDIT_TOKEN_COUNT) return 125;
    FILE *identity = fopen(argv[1], "w");
    if (identity == NULL) return 125;
    if (fprintf(identity, "%d %d %llu\n", getpid(), audit_token_to_pidversion(token),
        (unsigned long long)scope.resource_id) < 0 || fclose(identity) != 0) return 125;
    // The connection belongs to the monitor's grandchild, as with an ACP CLI.
    const pid_t worker = fork();
    if (worker < 0) return 125;
    if (worker == 0) {
        const pid_t cli = fork();
        if (cli < 0) return 125;
        if (cli != 0) {
            int status;
            return waitpid(cli, &status, 0) == cli && WIFEXITED(status) ? WEXITSTATUS(status) : 125;
        }
    } else {
        int status;
        return waitpid(worker, &status, 0) == worker && WIFEXITED(status) ? WEXITSTATUS(status) : 125;
    }
    struct sockaddr_in target = {
        .sin_len = sizeof(target),
        .sin_family = AF_INET,
        .sin_port = htons((uint16_t)atoi(argv[2])),
        .sin_addr.s_addr = htonl(INADDR_LOOPBACK),
    };
    const int socket_fd = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (socket_fd < 0 || connect(socket_fd, (struct sockaddr *)&target, sizeof(target)) != 0)
        return 125;
    char byte;
    return read(socket_fd, &byte, sizeof(byte)) == 0 ? 0 : 125;
}
