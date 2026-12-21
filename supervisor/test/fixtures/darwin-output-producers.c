#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static int read_byte(const char *path) {
  int fd = open(path, O_RDONLY);
  if (fd < 0) return errno;
  char byte;
  int error = read(fd, &byte, 1) < 0 ? errno : 0;
  close(fd);
  return error;
}

static int write_output(const char *path, const char *bytes) {
  int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC | O_NONBLOCK, 0600);
  if (fd < 0) return errno;
  size_t length = strlen(bytes);
  ssize_t written = write(fd, bytes, length);
  int error = written < 0 ? errno : (size_t)written == length ? 0 : EIO;
  close(fd);
  return error;
}

static int list_store(const char *path) {
  DIR *directory = opendir(path);
  if (!directory) return errno;
  closedir(directory);
  return 0;
}

int main(int argc, char **argv) {
  const char *document = getenv("MAISTER_PLAN_DOCUMENT_FILE");
  const char *review = getenv("MAISTER_PLAN_REVIEW_FILE");
  if (argc != 7 || !document || !review) return 64;

  const char *phase = argv[1];
  const char *sibling = argv[2];
  const char *sealed = argv[3];
  const char *control = argv[4];
  const char *store = argv[5];
  const char *unassigned = argv[6];

  printf("siblingRead=%d\n", read_byte(sibling));
  printf("siblingWrite=%d\n", write_output(sibling, "unexpected"));
  printf("sealedRead=%d\n", read_byte(sealed));
  printf("sealedWrite=%d\n", write_output(sealed, "unexpected"));
  printf("controlRead=%d\n", read_byte(control));
  printf("controlWrite=%d\n", write_output(control, "unexpected"));
  printf("storeList=%d\n", list_store(store));
  printf("unassignedCreate=%d\n", write_output(unassigned, "unexpected"));

  if (strcmp(phase, "initial") == 0) {
    printf("symlink=%d\n", symlink(sealed, document) < 0 ? errno : 0);
    printf("hardlink=%d\n", link(sibling, document) < 0 ? errno : 0);
    printf("reviewWrite=%d\n", write_output(review, "{\"draft\":true}\n"));
    printf("reviewRead=%d\n", read_byte(review));
    printf("rename=%d\n", rename(review, document) < 0 ? errno : 0);
    printf("unlink=%d\n", unlink(review) < 0 ? errno : 0);
  } else if (strcmp(phase, "repair") == 0) {
    printf("documentWrite=%d\n", write_output(document, "# Assigned plan\n"));
    printf("reviewWrite=%d\n", write_output(review, "{\"fixed\":true}\n"));
  } else if (strcmp(phase, "replacement") == 0) {
    printf("replacementWrite=%d\n", write_output(review, "unexpected"));
  } else if (strcmp(phase, "verify") != 0) {
    return 64;
  }
  return 0;
}
