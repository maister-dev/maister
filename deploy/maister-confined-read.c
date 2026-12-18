#define _GNU_SOURCE
#define _DARWIN_C_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <limits.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <unistd.h>

#if defined(__linux__)
#include <sys/syscall.h>
#if defined(SYS_openat2) && defined(__has_include)
#if __has_include(<linux/openat2.h>)
#include <linux/openat2.h>
#define MAISTER_HAVE_OPENAT2 1
#endif
#endif
#endif

enum {
  EXIT_INVALID_ARGS = 1,
  EXIT_NOT_FOUND = 2,
  EXIT_SYMLINK = 3,
  EXIT_NOT_REGULAR = 4,
  EXIT_HARDLINK = 5,
  EXIT_TOO_LARGE = 6,
  EXIT_ROOT_CHANGED = 7,
  EXIT_FILE_CHANGED = 8,
  EXIT_ACCESS = 9,
  EXIT_IO = 10,
};

#define MAX_REL_PATH 4096
#define READ_CHUNK_SIZE 65536

static int write_all(int fd, const void *buf, size_t len) {
  const unsigned char *p = (const unsigned char *)buf;
  while (len > 0) {
    ssize_t n = write(fd, p, len);
    if (n < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    if (n == 0) return -1;
    p += (size_t)n;
    len -= (size_t)n;
  }
  return 0;
}

static _Noreturn void fail_token(int code, const char *token) {
  char line[64];
  int n = snprintf(line, sizeof(line), "%s\n", token);
  if (n > 0 && (size_t)n < sizeof(line)) {
    (void)write_all(STDERR_FILENO, line, (size_t)n);
  }
  _exit(code);
}

static _Noreturn void fail_errno(int err) {
  switch (err) {
    case ENOENT:
    case ENOTDIR:
    case ENAMETOOLONG:
      fail_token(EXIT_NOT_FOUND, "not_found");
    case ELOOP:
#ifdef EXDEV
    case EXDEV:
#endif
      fail_token(EXIT_SYMLINK, "symlink");
    case EISDIR:
    case ENXIO:
      fail_token(EXIT_NOT_REGULAR, "not_regular");
    case EACCES:
    case EPERM:
      fail_token(EXIT_ACCESS, "access");
#ifdef ESTALE
    case ESTALE:
      fail_token(EXIT_FILE_CHANGED, "file_changed");
#endif
    default:
      fail_token(EXIT_IO, "io");
  }
}

static int parse_u64(const char *s, uint64_t *out) {
  if (s == NULL || s[0] < '0' || s[0] > '9') return -1;
  char *end = NULL;
  errno = 0;
  unsigned long long v = strtoull(s, &end, 10);
  if (errno != 0 || end == s || *end != '\0') return -1;
  *out = (uint64_t)v;
  return 0;
}

static int validate_relative_path(const char *rel) {
  if (rel == NULL || rel[0] == '\0' || rel[0] == '/') return -1;
  size_t len = 0;
  const char *seg_start = rel;
  for (const char *p = rel;; p++) {
    unsigned char c = (unsigned char)*p;
    if (c == '\0' || c == '/') {
      size_t seg_len = (size_t)(p - seg_start);
      if (seg_len == 0) return -1;
#ifdef NAME_MAX
      if (seg_len > NAME_MAX) return -1;
#endif
      if ((seg_len == 1 && seg_start[0] == '.') ||
          (seg_len == 2 && seg_start[0] == '.' && seg_start[1] == '.') ||
          (seg_len == 4 && seg_start[0] == '.' &&
           (seg_start[1] == 'g' || seg_start[1] == 'G') &&
           (seg_start[2] == 'i' || seg_start[2] == 'I') &&
           (seg_start[3] == 't' || seg_start[3] == 'T'))) {
        return -1;
      }
      if (c == '\0') break;
      seg_start = p + 1;
    } else if (c <= 0x1f || c == 0x7f) {
      return -1;
    }
    len++;
    if (len > MAX_REL_PATH) return -1;
  }
  return len > 0 ? 0 : -1;
}

static struct timespec stat_mtime(const struct stat *st) {
#ifdef __APPLE__
  return st->st_mtimespec;
#else
  return st->st_mtim;
#endif
}

static struct timespec stat_ctime(const struct stat *st) {
#ifdef __APPLE__
  return st->st_ctimespec;
#else
  return st->st_ctim;
#endif
}

static int timespec_equal(struct timespec a, struct timespec b) {
  return a.tv_sec == b.tv_sec && a.tv_nsec == b.tv_nsec;
}

static int format_timespec_ns(char *buf, size_t cap, struct timespec ts) {
  int64_t sec = (int64_t)ts.tv_sec;
  int64_t nsec = (int64_t)ts.tv_nsec;
  if (nsec < 0 || nsec >= INT64_C(1000000000)) return -1;
  if (sec > (INT64_MAX - nsec) / INT64_C(1000000000) ||
      sec < INT64_MIN / INT64_C(1000000000)) {
    return -1;
  }
  int64_t total = sec * INT64_C(1000000000) + nsec;
  int n = snprintf(buf, cap, "%" PRId64, total);
  return (n > 0 && (size_t)n < cap) ? 0 : -1;
}

static int open_leaf_walk(int root_fd, const char *rel) {
  int dir_fd = root_fd;
  const char *p = rel;
  char seg[MAX_REL_PATH + 1];

  for (;;) {
    const char *slash = strchr(p, '/');
    if (slash == NULL) {
      int leaf_fd;
      do {
        leaf_fd = openat(dir_fd, p, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
      } while (leaf_fd < 0 && errno == EINTR);
      int saved = errno;
      if (dir_fd != root_fd) close(dir_fd);
      if (leaf_fd < 0) {
        errno = saved;
        return -1;
      }
      return leaf_fd;
    }

    size_t seg_len = (size_t)(slash - p);
    if (seg_len == 0 || seg_len >= sizeof(seg)) {
      if (dir_fd != root_fd) close(dir_fd);
      errno = EINVAL;
      return -1;
    }
    memcpy(seg, p, seg_len);
    seg[seg_len] = '\0';

    int next_fd;
    do {
      next_fd = openat(
          dir_fd, seg,
          O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
    } while (next_fd < 0 && errno == EINTR);
    int saved = errno;
    if (next_fd < 0) {
      if (saved == ENOTDIR) {
        struct stat st;
        if (fstatat(dir_fd, seg, &st, AT_SYMLINK_NOFOLLOW) == 0 &&
            S_ISLNK(st.st_mode)) {
          saved = ELOOP;
        }
      }
      if (dir_fd != root_fd) close(dir_fd);
      errno = saved;
      return -1;
    }
    if (dir_fd != root_fd) close(dir_fd);
    dir_fd = next_fd;
    p = slash + 1;
  }
}

static int open_leaf(int root_fd, const char *rel) {
#ifdef MAISTER_HAVE_OPENAT2
  struct open_how how;
  memset(&how, 0, sizeof(how));
  how.flags = (uint64_t)(O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
  how.resolve = RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS;
  for (;;) {
    long res = syscall(SYS_openat2, root_fd, rel, &how, (size_t)sizeof(how));
    if (res >= 0) return (int)res;
    if (errno == EINTR) continue;
    /* Older/strict container seccomp policies reject openat2 with EPERM.
       Degrade to per-segment openat(..., O_NOFOLLOW), which still fails
       closed with access on actual permission denials. */
    if (errno == ENOSYS || errno == EPERM) break;
    return -1;
  }
#endif
  return open_leaf_walk(root_fd, rel);
}

static void verify_root(const char *root_dir, int root_fd, uint64_t expected_dev,
                        uint64_t expected_ino) {
  struct stat fd_info;
  if (fstat(root_fd, &fd_info) != 0) fail_token(EXIT_ROOT_CHANGED, "root_changed");
  if (!S_ISDIR(fd_info.st_mode) || fd_info.st_nlink == 0 ||
      (uint64_t)fd_info.st_dev != expected_dev ||
      (uint64_t)fd_info.st_ino != expected_ino) {
    fail_token(EXIT_ROOT_CHANGED, "root_changed");
  }
  struct stat path_info;
  if (lstat(root_dir, &path_info) != 0) fail_token(EXIT_ROOT_CHANGED, "root_changed");
  if (S_ISLNK(path_info.st_mode) || !S_ISDIR(path_info.st_mode) ||
      (uint64_t)path_info.st_dev != expected_dev ||
      (uint64_t)path_info.st_ino != expected_ino) {
    fail_token(EXIT_ROOT_CHANGED, "root_changed");
  }
}

int main(int argc, char *argv[]) {
  if (signal(SIGPIPE, SIG_IGN) == SIG_ERR) {
    fail_token(EXIT_IO, "io");
  }
  if (argc != 7) fail_token(EXIT_INVALID_ARGS, "invalid_args");

  const char *root_dir = argv[1];
  const char *rel_path = argv[4];
  uint64_t expected_dev = 0;
  uint64_t expected_ino = 0;
  uint64_t max_bytes = 0;
  int require_single_link = 0;

  if (root_dir[0] != '/' ||
      parse_u64(argv[2], &expected_dev) != 0 ||
      parse_u64(argv[3], &expected_ino) != 0 ||
      validate_relative_path(rel_path) != 0 ||
      parse_u64(argv[5], &max_bytes) != 0) {
    fail_token(EXIT_INVALID_ARGS, "invalid_args");
  }
  if (strcmp(argv[6], "1") == 0) {
    require_single_link = 1;
  } else if (strcmp(argv[6], "0") == 0) {
    require_single_link = 0;
  } else {
    fail_token(EXIT_INVALID_ARGS, "invalid_args");
  }

  int root_fd;
  do {
    root_fd = open(root_dir,
                   O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
  } while (root_fd < 0 && errno == EINTR);
  if (root_fd < 0) fail_token(EXIT_ROOT_CHANGED, "root_changed");

  verify_root(root_dir, root_fd, expected_dev, expected_ino);

  int leaf_fd = open_leaf(root_fd, rel_path);
  if (leaf_fd < 0) {
    int err = errno;
    close(root_fd);
    if (err == EINVAL) fail_token(EXIT_INVALID_ARGS, "invalid_args");
    fail_errno(err);
  }

  struct stat before;
  if (fstat(leaf_fd, &before) != 0) {
    int err = errno;
    close(leaf_fd);
    close(root_fd);
    fail_errno(err);
  }
  if (!S_ISREG(before.st_mode)) {
    close(leaf_fd);
    close(root_fd);
    fail_token(EXIT_NOT_REGULAR, "not_regular");
  }
  if (require_single_link && before.st_nlink != 1) {
    close(leaf_fd);
    close(root_fd);
    fail_token(EXIT_HARDLINK, "hardlink");
  }
  if (before.st_size < 0 || (uint64_t)before.st_size > max_bytes) {
    close(leaf_fd);
    close(root_fd);
    fail_token(EXIT_TOO_LARGE, "too_large");
  }

  const uint64_t expected_size = (uint64_t)before.st_size;
  unsigned char buf[READ_CHUNK_SIZE];
  uint64_t total = 0;

  for (;;) {
    ssize_t n = read(leaf_fd, buf, sizeof(buf));
    if (n < 0) {
      if (errno == EINTR) continue;
      int err = errno;
      close(leaf_fd);
      close(root_fd);
      fail_errno(err);
    }
    if (n == 0) break;
    uint64_t un = (uint64_t)n;
    if (un > max_bytes - total) {
      close(leaf_fd);
      close(root_fd);
      fail_token(EXIT_TOO_LARGE, "too_large");
    }
    if (un > expected_size - total) {
      close(leaf_fd);
      close(root_fd);
      fail_token(EXIT_FILE_CHANGED, "file_changed");
    }
    if (write_all(STDOUT_FILENO, buf, (size_t)n) != 0) {
      close(leaf_fd);
      close(root_fd);
      fail_token(EXIT_IO, "io");
    }
    total += un;
  }

  if (total != expected_size) {
    close(leaf_fd);
    close(root_fd);
    fail_token(EXIT_FILE_CHANGED, "file_changed");
  }

  struct stat after;
  if (fstat(leaf_fd, &after) != 0) {
    close(leaf_fd);
    close(root_fd);
    fail_token(EXIT_FILE_CHANGED, "file_changed");
  }
  if (!S_ISREG(after.st_mode) ||
      after.st_dev != before.st_dev ||
      after.st_ino != before.st_ino ||
      after.st_size != before.st_size ||
      !timespec_equal(stat_mtime(&after), stat_mtime(&before)) ||
      !timespec_equal(stat_ctime(&after), stat_ctime(&before))) {
    close(leaf_fd);
    close(root_fd);
    fail_token(EXIT_FILE_CHANGED, "file_changed");
  }
  if (require_single_link && after.st_nlink != 1) {
    close(leaf_fd);
    close(root_fd);
    fail_token(EXIT_HARDLINK, "hardlink");
  }

  verify_root(root_dir, root_fd, expected_dev, expected_ino);

  close(leaf_fd);
  close(root_fd);

  char mtime_buf[32];
  char ctime_buf[32];
  if (format_timespec_ns(mtime_buf, sizeof(mtime_buf), stat_mtime(&after)) != 0 ||
      format_timespec_ns(ctime_buf, sizeof(ctime_buf), stat_ctime(&after)) != 0) {
    fail_token(EXIT_IO, "io");
  }

  char meta[256];
  int meta_len = snprintf(
      meta, sizeof(meta),
      "{\"dev\":\"%" PRIu64 "\",\"ino\":\"%" PRIu64 "\",\"size\":\"%" PRIu64
      "\",\"mtimeNs\":\"%s\",\"ctimeNs\":\"%s\"}\n",
      (uint64_t)after.st_dev, (uint64_t)after.st_ino, (uint64_t)after.st_size,
      mtime_buf, ctime_buf);
  if (meta_len <= 0 || (size_t)meta_len >= sizeof(meta)) {
    fail_token(EXIT_IO, "io");
  }
  if (write_all(STDERR_FILENO, meta, (size_t)meta_len) != 0) {
    _exit(EXIT_IO);
  }
  return 0;
}
