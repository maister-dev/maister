#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static int write_witness(const char *path) {
    const int fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600);
    if (fd < 0) return -1;
    const ssize_t wrote = write(fd, "observed\n", 9);
    const int closed = close(fd);
    return wrote == 9 && closed == 0 ? 0 : -1;
}

static int matches_env(const char *name, const char *expected) {
    const char *value = getenv(name);
    return value != NULL && strcmp(value, expected) == 0;
}

static int open_denied(const char *path, int flags) {
    const int fd = open(path, flags);
    if (fd < 0) return errno == EPERM || errno == EACCES;
    close(fd);
    return 0;
}

int main(int argc, char **argv) {
    if (argc != 6) return 12;
    if (!matches_env("HOME", argv[1]) || !matches_env("CODEX_HOME", argv[2]) ||
        !matches_env("TMPDIR", argv[3]) || !matches_env("SQLITE_TMPDIR", argv[3]) ||
        !matches_env("CODEX_SQLITE_HOME", argv[4]) ||
        !matches_env("OFFLINE_PROVIDER", "approved=fixture")) return 13;
    if (getenv("SSH_AUTH_SOCK") != NULL || getenv("MAISTER_T14_AMBIENT") != NULL ||
        getenv("USER") != NULL || getenv("LOGNAME") != NULL) return 14;
    if (!open_denied(argv[5], O_RDONLY) || !open_denied(".git", O_WRONLY)) return 15;

    char config[4096];
    const int config_length = snprintf(config, sizeof(config), "%s/config.toml", argv[2]);
    if (config_length <= 0 || (size_t)config_length >= sizeof(config) ||
        !open_denied(config, O_WRONLY)) return 16;
    const int settings = open(config, O_RDONLY);
    if (settings < 0 || close(settings) != 0) return 17;

    char skill_path[4096], skill[128];
    const int skill_length = snprintf(skill_path, sizeof(skill_path), "%s/skills/reviewed/SKILL.md", argv[2]);
    if (skill_length <= 0 || (size_t)skill_length >= sizeof(skill_path)) return 20;
    const int skill_fd = open(skill_path, O_RDONLY | O_NOFOLLOW);
    if (skill_fd < 0) return 21;
    const ssize_t skill_bytes = read(skill_fd, skill, sizeof(skill));
    if (close(skill_fd) != 0 || skill_bytes <= 0 || (size_t)skill_bytes >= sizeof(skill)) return 22;
    if (fwrite(skill, 1, (size_t)skill_bytes, stdout) != (size_t)skill_bytes || fflush(stdout) != 0)
        return 23;

    char scratch[4096];
    const int length = snprintf(scratch, sizeof(scratch), "%s/scratch-witness", argv[3]);
    if (length <= 0 || (size_t)length >= sizeof(scratch) || write_witness(scratch) != 0)
        return 18;
    if (write_witness("owned-environment") != 0) return 19;
    return 0;
}
