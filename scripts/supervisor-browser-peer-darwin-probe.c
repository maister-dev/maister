#include <arpa/inet.h>
#include <libproc.h>
#include <netinet/in.h>
#include <stdio.h>
#include <sys/proc_info.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>

static int process_owns_tcp_peer(pid_t pid, const struct sockaddr_in *client,
                                 const struct sockaddr_in *server) {
    struct proc_fdinfo list[256];
    int size = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, list, sizeof(list));
    if (size <= 0 || size == sizeof(list)) return 0;
    for (unsigned i = 0; i < size / sizeof(list[0]); i++) {
        if (list[i].proc_fdtype != PROX_FDTYPE_SOCKET) continue;
        struct socket_fdinfo info;
        if (proc_pidfdinfo(pid, list[i].proc_fd, PROC_PIDFDSOCKETINFO, &info, sizeof(info)) != sizeof(info)) continue;
        if (info.psi.soi_kind != SOCKINFO_TCP || info.psi.soi_family != AF_INET) continue;
        struct in_sockinfo *endpoint = &info.psi.soi_proto.pri_tcp.tcpsi_ini;
        if (endpoint->insi_lport == client->sin_port && endpoint->insi_fport == server->sin_port
            && endpoint->insi_laddr.ina_46.i46a_addr4.s_addr == client->sin_addr.s_addr
            && endpoint->insi_faddr.ina_46.i46a_addr4.s_addr == server->sin_addr.s_addr) {
            return 1;
        }
    }
    return 0;
}

int main(void) {
    int listener = socket(AF_INET, SOCK_STREAM, 0);
    if (listener < 0) { perror("socket"); return 1; }
    struct sockaddr_in server = {
        .sin_len = sizeof(server),
        .sin_family = AF_INET,
        .sin_addr.s_addr = htonl(INADDR_LOOPBACK),
    };
    socklen_t server_length = sizeof(server);
    if (bind(listener, (struct sockaddr *)&server, sizeof(server)) != 0 ||
        listen(listener, 1) != 0 ||
        getsockname(listener, (struct sockaddr *)&server, &server_length) != 0) {
        perror("loopback listener");
        return 1;
    }
    alarm(5);
    const pid_t client_pid = fork();
    if (client_pid < 0) { perror("fork"); return 1; }
    if (client_pid == 0) {
        close(listener);
        const int connection = socket(AF_INET, SOCK_STREAM, 0);
        if (connection < 0 || connect(connection, (struct sockaddr *)&server, sizeof(server)) != 0) _exit(2);
        char ack;
        _exit(read(connection, &ack, 1) == 1 ? 0 : 3);
    }
    struct sockaddr_in client;
    socklen_t client_length = sizeof(client);
    const int accepted = accept(listener, (struct sockaddr *)&client, &client_length);
    if (accepted < 0) { perror("accept"); return 1; }

    struct proc_bsdshortinfo principal;
    const int principal_read = proc_pidinfo(client_pid, PROC_PIDT_SHORTBSDINFO, 0, &principal, sizeof(principal));
    const int valid_process = process_owns_tcp_peer(client_pid, &client, &server);
    const int wrong_process = process_owns_tcp_peer(getpid(), &client, &server);
    const int matching_principal = principal_read == sizeof(principal) && principal.pbsi_uid == geteuid();
    printf("matching_tcp_principal=%d matching_tcp_peer=%d wrong_tcp_peer=%d\n",
           matching_principal, valid_process, wrong_process);

    const ssize_t notified = write(accepted, "x", 1);
    close(accepted);
    close(listener);
    int child_status;
    const pid_t completed = waitpid(client_pid, &child_status, 0);
    return matching_principal && valid_process == 1 && wrong_process == 0 && notified == 1 &&
        completed == client_pid && WIFEXITED(child_status) && WEXITSTATUS(child_status) == 0 ? 0 : 1;
}
