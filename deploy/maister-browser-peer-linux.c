#include <arpa/inet.h>
#include <linux/inet_diag.h>
#include <linux/netlink.h>
#include <linux/sock_diag.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <stdint.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>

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
  const int socket_fd = socket(AF_NETLINK, SOCK_RAW | SOCK_CLOEXEC, NETLINK_SOCK_DIAG);
  if (socket_fd < 0) return 1;

  struct sockaddr_nl kernel = { .nl_family = AF_NETLINK };
  struct timeval timeout = { .tv_sec = 0, .tv_usec = 200000 };
  struct {
    struct nlmsghdr header;
    struct inet_diag_req_v2 request;
  } query = {
    .header = { .nlmsg_len = sizeof(query), .nlmsg_type = SOCK_DIAG_BY_FAMILY,
      .nlmsg_flags = NLM_F_REQUEST, .nlmsg_seq = 1 },
    .request = {
      .sdiag_family = AF_INET, .sdiag_protocol = IPPROTO_TCP,
      .idiag_states = 1U << TCP_ESTABLISHED,
      .id = {
        .idiag_sport = peer.sin_port, .idiag_dport = local.sin_port,
        .idiag_src = { peer.sin_addr.s_addr }, .idiag_dst = { local.sin_addr.s_addr },
        .idiag_cookie = { INET_DIAG_NOCOOKIE, INET_DIAG_NOCOOKIE },
      },
    },
  };
  if (setsockopt(socket_fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout)) ||
      sendto(socket_fd, &query, sizeof(query), 0, (const struct sockaddr *)&kernel, sizeof(kernel)) != (ssize_t)sizeof(query)) {
    close(socket_fd);
    return 1;
  }
  union {
    struct nlmsghdr header;
    unsigned char bytes[2048];
  } answer;
  struct sockaddr_nl source = {0};
  socklen_t source_size = sizeof(source);
  ssize_t length = recvfrom(socket_fd, answer.bytes, sizeof(answer.bytes), 0, (struct sockaddr *)&source, &source_size);
  close(socket_fd);
  if (length < (ssize_t)NLMSG_LENGTH(sizeof(struct inet_diag_msg)) || source_size != sizeof(source) || source.nl_family != AF_NETLINK ||
      source.nl_pid != 0 || answer.header.nlmsg_seq != 1 || answer.header.nlmsg_type != SOCK_DIAG_BY_FAMILY ||
      (answer.header.nlmsg_flags & NLM_F_MULTI) != 0 ||
      answer.header.nlmsg_len < NLMSG_LENGTH(sizeof(struct inet_diag_msg)) ||
      (size_t)length != NLMSG_ALIGN(answer.header.nlmsg_len)) return 1;
  const struct inet_diag_msg *peer_info = NLMSG_DATA(&answer.header);
  return peer_info->idiag_family == AF_INET && peer_info->idiag_state == TCP_ESTABLISHED &&
      peer_info->idiag_uid == getuid() && peer_info->idiag_inode != 0 &&
      peer_info->id.idiag_src[0] == peer.sin_addr.s_addr && peer_info->id.idiag_dst[0] == local.sin_addr.s_addr &&
      peer_info->id.idiag_sport == peer.sin_port && peer_info->id.idiag_dport == local.sin_port ? 0 : 1;
}
