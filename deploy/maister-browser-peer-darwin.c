#include <arpa/inet.h>
#include <libproc.h>
#include <netinet/in.h>
#include <stddef.h>
#include <stdlib.h>
#include <sys/proc_info.h>
#include <sys/socket.h>
#include <unistd.h>

static int owns_peer(pid_t pid, const struct sockaddr_in *peer,
                     const struct sockaddr_in *local) {
  struct proc_bsdshortinfo identity;
  if (proc_pidinfo(pid, PROC_PIDT_SHORTBSDINFO, 0, &identity, sizeof(identity)) != sizeof(identity) ||
      identity.pbsi_uid != geteuid() || identity.pbsi_ruid != getuid()) return 0;
  struct proc_fdinfo *files = NULL;
  int size;
  for (size_t count = 256;; count *= 2) {
    struct proc_fdinfo *next = realloc(files, count * sizeof(*files));
    if (next == NULL) {
      free(files);
      return 0;
    }
    files = next;
    size = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, files, (int)(count * sizeof(*files)));
    if (size <= 0 || (size_t)size < count * sizeof(*files)) break;
    if (count == 16384) {
      free(files);
      return 0;
    }
  }
  int match = 0;
  for (int index = 0; index < size / (int)sizeof(*files); index++) {
    if (files[index].proc_fdtype != PROX_FDTYPE_SOCKET) continue;
    struct socket_fdinfo info;
    if (proc_pidfdinfo(pid, files[index].proc_fd, PROC_PIDFDSOCKETINFO, &info, sizeof(info)) != sizeof(info) ||
        info.psi.soi_kind != SOCKINFO_TCP || info.psi.soi_family != AF_INET) continue;
    const struct tcp_sockinfo *tcp = &info.psi.soi_proto.pri_tcp;
    const struct in_sockinfo *endpoint = &tcp->tcpsi_ini;
    if (tcp->tcpsi_state == TSI_S_ESTABLISHED && (endpoint->insi_vflag & INI_IPV4) != 0 &&
        endpoint->insi_lport == peer->sin_port && endpoint->insi_fport == local->sin_port &&
        endpoint->insi_laddr.ina_46.i46a_addr4.s_addr == peer->sin_addr.s_addr &&
        endpoint->insi_faddr.ina_46.i46a_addr4.s_addr == local->sin_addr.s_addr) {
      match = 1;
      break;
    }
  }
  free(files);
  return match;
}

int main(int argc, char **argv) {
  (void)argv;
  if (argc != 1 || getuid() == 0 || geteuid() != getuid()) return 1;
  struct sockaddr_in peer;
  struct sockaddr_in local;
  socklen_t peer_size = sizeof(peer);
  socklen_t local_size = sizeof(local);
  if (getpeername(3, (struct sockaddr *)&peer, &peer_size) ||
      getsockname(3, (struct sockaddr *)&local, &local_size) ||
      peer_size != sizeof(peer) || local_size != sizeof(local) ||
      peer.sin_family != AF_INET || local.sin_family != AF_INET ||
      peer.sin_port == 0 || ntohs(local.sin_port) < 1024 ||
      peer.sin_addr.s_addr != htonl(INADDR_LOOPBACK) ||
      local.sin_addr.s_addr != htonl(INADDR_LOOPBACK)) return 1;
  pid_t *pids = calloc(8192, sizeof(*pids));
  if (pids == NULL) return 1;
  int size = proc_listpids(PROC_UID_ONLY, getuid(), pids, 8192 * sizeof(*pids));
  int matches = 0;
  for (int index = 0; size > 0 && size < 8192 * (int)sizeof(*pids) &&
       index < size / (int)sizeof(*pids) && matches < 2; index++) {
    if (pids[index] > 0) matches += owns_peer(pids[index], &peer, &local);
  }
  free(pids);
  return matches == 1 ? 0 : 1;
}
