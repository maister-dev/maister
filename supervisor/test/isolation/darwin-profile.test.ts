import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

import {
  prepareSeatbeltProfile,
  SeatbeltProfileError,
} from "../../src/seatbelt-profile";

const execute = promisify(execFile);
const probeSource = `
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

static int read_file(const char *path) {
  int fd = open(path, O_RDONLY);
  if (fd < 0) return errno;
  char byte;
  int error = read(fd, &byte, 1) < 0 ? errno : 0;
  close(fd);
  return error;
}

static int write_file(const char *path) {
  int fd = open(path, O_WRONLY | O_APPEND);
  if (fd < 0) return errno;
  int error = write(fd, "!", 1) < 0 ? errno : 0;
  close(fd);
  return error;
}

static int rename_directory(const char *from, const char *to) {
  return rename(from, to) < 0 ? errno : 0;
}

static int connect_loopback(int port) {
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0) return errno;
  struct sockaddr_in address = { .sin_family = AF_INET, .sin_port = htons(port) };
  address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  int error = connect(fd, (struct sockaddr *)&address, sizeof(address)) < 0 ? errno : 0;
  close(fd);
  return error;
}

static int spawn_child(const char *binary) {
  pid_t pid;
  char *args[] = { (char *)binary, NULL };
  int error = posix_spawn(&pid, binary, NULL, NULL, args, environ);
  if (error) return error;
  int status;
  if (waitpid(pid, &status, 0) != pid || !WIFEXITED(status)) return EIO;
  return WEXITSTATUS(status) == 0 ? 0 : 256 + WEXITSTATUS(status);
}

int main(int argc, char **argv) {
  if (argc == 2) return connect_loopback(atoi(argv[1]));
  if (argc != 11) return EINVAL;
  setbuf(stdout, NULL);
  printf("allowedRead=%d\\n", read_file(argv[1]));
  printf("allowedWrite=%d\\n", write_file(argv[1]));
  printf("gitRead=%d\\n", read_file(argv[2]));
  printf("gitWrite=%d\\n", write_file(argv[2]));
  printf("protectedRead=%d\\n", read_file(argv[3]));
  printf("protectedWrite=%d\\n", write_file(argv[3]));
  printf("siblingRead=%d\\n", read_file(argv[4]));
  struct stat metadata;
  printf("siblingMetadata=%d\\n", stat(argv[4], &metadata) < 0 ? errno : 0);
  printf("allowedNestedWrite=%d\\n", write_file(argv[5]));
  printf("parentRename=%d\\n", rename_directory(argv[6], argv[7]));
  printf("allowedExec=%d\\n", spawn_child(argv[8]));
  printf("otherExec=%d\\n", spawn_child(argv[9]));
  printf("network=%d\\n", connect_loopback(atoi(argv[10])));
  return 0;
}
`;

function results(stdout: string): ReadonlyMap<string, number> {
  return new Map(
    stdout
      .trim()
      .split("\n")
      .map((line: string): [string, number] => {
        const [key, value] = line.split("=");

        return [key, Number(value)];
      }),
  );
}

test(
  "Darwin profile confines a real process and permits the assigned checkout",
  { timeout: 15_000 },
  async (t) => {
    assert.equal(
      process.platform,
      "darwin",
      "Run this native fixture on macOS",
    );
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "maister-darwin-profile-")),
    );

    t.after(async () => rm(root, { recursive: true, force: true }));
    const workspace = join(root, "workspace");
    const nested = join(workspace, "nested");

    await mkdir(nested, { recursive: true, mode: 0o700 });
    await chmod(workspace, 0o700);
    const allowed = join(workspace, "src.txt");
    const git = join(workspace, ".git");
    const hidden = join(nested, "control.txt");
    const nestedWritable = join(nested, "source.txt");
    const sibling = join(root, "sibling.txt");
    const moved = join(workspace, "moved");

    await Promise.all([
      writeFile(allowed, "source"),
      writeFile(git, "gitdir: fixture"),
      writeFile(hidden, "private"),
      writeFile(nestedWritable, "nested source"),
      writeFile(sibling, "sibling"),
    ]);

    const source = join(root, "probe.c");
    const probe = join(root, "probe");
    const allowedChild = await realpath("/usr/bin/true");
    const otherChild = join(root, "ungranted-true");

    await copyFile(allowedChild, otherChild);
    await execute(otherChild, [], { timeout: 5_000 });

    await writeFile(source, probeSource);
    await execute("/usr/bin/clang", [
      "-Wall",
      "-Wextra",
      "-Werror",
      source,
      "-o",
      probe,
    ]);

    let connections = 0;
    let observeConnection: () => void = () => {};
    const positiveConnection = new Promise<void>((resolve) => {
      observeConnection = resolve;
    });
    const server = createServer((socket) => {
      connections++;
      observeConnection();
      socket.end();
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    t.after(
      () =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        }),
    );
    const address = server.address();

    assert.ok(address && typeof address !== "string");
    const args = [
      allowed,
      git,
      hidden,
      sibling,
      nestedWritable,
      nested,
      moved,
      allowedChild,
      otherChild,
      String(address.port),
    ];

    await execute(probe, [String(address.port)], { timeout: 5_000 });
    await positiveConnection;
    assert.equal(connections, 1);

    const profile = await prepareSeatbeltProfile({
      executables: [probe, allowedChild],
      readFiles: [git],
      readOnlyRoots: [],
      writableRoots: [workspace],
      protectedFiles: [hidden],
    });
    const { stdout } = await execute(
      "/usr/bin/sandbox-exec",
      ["-p", profile.source, probe, ...args],
      { cwd: workspace, timeout: 5_000 },
    ).catch(
      (
        error: Error & {
          signal?: string;
          code?: number;
          stdout?: string;
          stderr?: string;
        },
      ) => {
        throw new Error(
          `Native fixture exited ${error.signal ?? error.code}: ${error.stdout}${error.stderr}`,
        );
      },
    );
    const observed = results(stdout);

    for (const key of [
      "allowedRead",
      "allowedWrite",
      "gitRead",
      "allowedNestedWrite",
      "allowedExec",
    ]) {
      assert.equal(observed.get(key), 0, `${key}: ${stdout}`);
    }
    for (const key of [
      "gitWrite",
      "protectedRead",
      "protectedWrite",
      "siblingRead",
      "siblingMetadata",
      "parentRename",
      "otherExec",
      "network",
    ]) {
      assert.equal(observed.get(key), 1, `${key}: ${stdout}`);
    }
    assert.equal(connections, 1);
    assert.equal(await readFile(git, "utf8"), "gitdir: fixture");
    assert.equal(await readFile(hidden, "utf8"), "private");
    assert.equal(await readFile(allowed, "utf8"), "source!");
  },
);

test("Darwin profile rejects missing executables, alias substitution and executable writes", async (t) => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "maister-darwin-grants-")),
  );

  t.after(async () => rm(root, { recursive: true, force: true }));
  const original = join(root, "original");
  const replacement = join(root, "replacement");

  await writeFile(original, "fixture", { mode: 0o700 });
  await symlink(original, replacement);
  const grants = { readFiles: [], readOnlyRoots: [], writableRoots: [root] };

  await assert.rejects(
    prepareSeatbeltProfile({ ...grants, executables: [] }),
    SeatbeltProfileError,
  );
  await assert.rejects(
    prepareSeatbeltProfile({ ...grants, executables: [replacement] }),
    SeatbeltProfileError,
  );
  await assert.rejects(
    prepareSeatbeltProfile({ ...grants, executables: [original] }),
    SeatbeltProfileError,
  );
});
