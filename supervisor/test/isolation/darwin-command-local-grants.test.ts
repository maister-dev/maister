import type { DarwinCommandLocalOwner } from "../../src/darwin-command-local-grants.ts";

import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer as createTcpServer, type Socket } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";

import { parseIsolationIntent } from "../../../runtime/execution-isolation.ts";
import {
  isolationPolicyDigest,
  parseEffectiveIsolationPolicy,
} from "../../../runtime/isolation-access-policy.ts";
import { prepareDarwinCommandLocalGrants } from "../../src/darwin-command-local-grants.ts";
import { captureDarwinExecutableIdentity } from "../../src/darwin-executable-identity.ts";
import { bindDarwinScopePeers } from "../../src/darwin-peer-proof.ts";
import { openHostEgressListener } from "../../src/host-egress-listener.ts";
import { prepareSeatbeltProfile } from "../../src/seatbelt-profile.ts";
import { assertCanonicalDirectoryNoFollow } from "../../src/workspace-file-root.ts";
import { startDarwinIsolationProbe } from "../../scripts/isolation/darwin-launch.ts";
import { createDeveloperDarwinLaunchControl } from "../../scripts/isolation/darwin-launch-control.ts";
import { compileDarwinBinary } from "./darwin-test-binaries.ts";

const LISTENER_PROBE_C = String.raw`
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <poll.h>
#include <spawn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

static int connect_loopback(int port) {
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0) return -errno;
  struct sockaddr_in address = {
    .sin_len = sizeof(address),
    .sin_family = AF_INET,
    .sin_port = htons((uint16_t)port),
  };
  address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  if (connect(fd, (struct sockaddr *)&address, sizeof(address)) != 0) {
    int err = errno;
    close(fd);
    return -err;
  }
  return fd;
}

static int send_connect(int fd, const char *authority) {
  char request[512];
  int len = snprintf(
    request,
    sizeof(request),
    "CONNECT %s HTTP/1.1\r\nHost: %s\r\n\r\n",
    authority,
    authority
  );
  if (len <= 0 || (size_t)len >= sizeof(request)) return -EINVAL;
  ssize_t sent = write(fd, request, (size_t)len);
  if (sent != len) return -EIO;
  char buf[256];
  size_t total = 0;
  while (total < sizeof(buf) - 1) {
    ssize_t n = read(fd, buf + total, 1);
    if (n <= 0) return -ECONNRESET;
    total += (size_t)n;
    buf[total] = '\0';
    if (total >= 4 && strcmp(buf + total - 4, "\r\n\r\n") == 0) {
      return strncmp(buf, "HTTP/1.1 200 ", 13) == 0 ? 0 : -EACCES;
    }
  }
  return -EPROTO;
}

static int run_tool(const char *tool) {
  if (access(tool, R_OK) != 0 || access(tool, W_OK) == 0) return -1;
  pid_t pid;
  char *argv[] = { (char *)tool, NULL };
  int rc = posix_spawn(&pid, tool, NULL, NULL, argv, environ);
  if (rc != 0) return -1;
  int status = 0;
  if (waitpid(pid, &status, 0) != pid) return -1;
  return (WIFEXITED(status) && WEXITSTATUS(status) == 0) ? 0 : -1;
}

int main(int argc, char **argv) {
  setbuf(stdout, NULL);
  if (argc == 6 && strcmp(argv[1], "own") == 0) {
    const char *tool = argv[2];
    const char *sibling_file = argv[3];
    int port = atoi(argv[4]);
    const char *authority = argv[5];

    if (run_tool(tool) != 0) return 11;
    int sfd = open(sibling_file, O_RDONLY);
    if (sfd >= 0) {
      close(sfd);
      return 12;
    }
    const char *cache = getenv("XDG_CACHE_HOME");
    if (!cache) return 13;
    char out_path[4096];
    snprintf(out_path, sizeof(out_path), "%s/result", cache);
    int ofd = open(out_path, O_WRONLY | O_CREAT | O_TRUNC, 0600);
    if (ofd < 0) return 14;
    if (write(ofd, "owned\n", 6) != 6 || close(ofd) != 0) return 15;

    printf("ready\n");
    char go[16];
    if (!fgets(go, sizeof(go), stdin)) return 16;

    int active_fd = connect_loopback(port);
    if (active_fd < 0) return 17;
    if (send_connect(active_fd, authority) != 0) {
      close(active_fd);
      return 18;
    }
    if (write(active_fd, "ping\n", 5) != 5) {
      close(active_fd);
      return 19;
    }
    char reply[5];
    size_t got = 0;
    while (got < 5) {
      ssize_t n = read(active_fd, reply + got, 5 - got);
      if (n <= 0) {
        close(active_fd);
        return 20;
      }
      got += (size_t)n;
    }
    if (memcmp(reply, "pong\n", 5) != 0) {
      close(active_fd);
      return 21;
    }

    int idle_fd = connect_loopback(port);
    if (idle_fd < 0) {
      close(active_fd);
      return 22;
    }
    if (send_connect(idle_fd, authority) != 0) {
      close(active_fd);
      close(idle_fd);
      return 23;
    }

    printf("connected\n");

    int active_open = 1;
    int idle_open = 1;
    while (active_open || idle_open) {
      struct pollfd fds[2];
      nfds_t count = 0;
      if (active_open) {
        fds[count++] = (struct pollfd){ .fd = active_fd, .events = POLLIN };
      }
      if (idle_open) {
        fds[count++] = (struct pollfd){ .fd = idle_fd, .events = POLLIN };
      }
      if (poll(fds, count, 8000) <= 0) break;
      char buf[64];
      nfds_t idx = 0;
      if (active_open) {
        if (fds[idx].revents != 0) {
          ssize_t n = read(active_fd, buf, sizeof(buf));
          if (n <= 0) active_open = 0;
        }
        idx++;
      }
      if (idle_open) {
        if (fds[idx].revents != 0) {
          ssize_t n = read(idle_fd, buf, sizeof(buf));
          if (n <= 0) idle_open = 0;
        }
      }
    }
    close(active_fd);
    close(idle_fd);
    printf("closed active=%d idle=%d\n", active_open == 0 ? 1 : 0, idle_open == 0 ? 1 : 0);

    int retry_fd = connect_loopback(port);
    if (retry_fd < 0) {
      printf("post-revoke=%d\n", -retry_fd);
    } else {
      int rc = send_connect(retry_fd, authority);
      close(retry_fd);
      printf("post-revoke=%d\n", -rc);
    }

    char hold = 0;
    while (read(STDIN_FILENO, &hold, 1) > 0) {}
    return 0;
  }

  if (argc == 5 && strcmp(argv[1], "sibling") == 0) {
    const char *target_file = argv[2];
    int port = atoi(argv[3]);
    const char *authority = argv[4];

    int fd = open(target_file, O_RDONLY);
    int cache_err = fd >= 0 ? 0 : errno;
    if (fd >= 0) close(fd);

    int lfd = connect_loopback(port);
    int listener_denied = 0;
    if (lfd < 0) {
      listener_denied = 1;
    } else {
      int rc = send_connect(lfd, authority);
      close(lfd);
      listener_denied = rc != 0 ? 1 : 0;
    }
    printf("sibling cache_err=%d listener_denied=%d\n", cache_err, listener_denied);
    return (cache_err != 0 && listener_denied == 1) ? 0 : 1;
  }
  return 10;
}
`;

function commandOwner(
  projectId: string,
  expiresInMs = 8000,
  options: Readonly<{
    toolFamily?: string;
    trustLevel?: string;
    network?: "none" | "allowlist";
    serviceIds?: readonly string[];
  }> = {},
): DarwinCommandLocalOwner {
  const network = options.network ?? "none";
  const serviceIds = [...(options.serviceIds ?? [])].sort();
  const policy = parseEffectiveIsolationPolicy({
    version: 1,
    workspace: "worktree",
    network,
    destinationIds: [],
    serviceIds,
    toolIds: [],
    mcpIds: [],
    readOnlyRootIds: [],
    writableRootIds: [],
    hardLimits: [],
    limits: {
      timeoutMs: expiresInMs,
      memoryBytes: 1073741824,
      processes: 16,
      cpuMillicores: 1000,
    },
  });

  return {
    projectId,
    toolFamily: options.toolFamily ?? "shell-check",
    ...(options.trustLevel !== undefined
      ? { trustLevel: options.trustLevel }
      : {}),
    executionId: randomUUID(),
    intent: parseIsolationIntent({
      version: 1,
      owner: {
        kind: "workspace_command",
        commandId: randomUUID(),
        runId: randomUUID(),
        assignmentId: randomUUID(),
        assignmentEpoch: 1,
      },
      target: {
        hostKey: "eh_" + "a".repeat(32),
        storeId: randomUUID(),
        bootId: randomUUID(),
        capabilityDigest: "b".repeat(64),
        workspace: { id: "ws_" + "c".repeat(32), generation: 1 },
      },
      policy,
      policyDigest: isolationPolicyDigest(policy),
      authorityDigest: "d".repeat(64),
      expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
    }),
  };
}

test("IT-ISO-12 a fresh private cache refuses a stale owner and waits for exact retirement before removal", async () => {
  const root = await realpath(await mkdtemp("/tmp/ms-cache."));
  const owner = commandOwner("original", 250);
  const signal = new AbortController();
  const parent = await assertCanonicalDirectoryNoFollow(root);
  const grants = await prepareDarwinCommandLocalGrants({
    parent,
    owner,
    tools: [],
    ownerSignal: signal.signal,
    isCurrent: () => true,
  });

  try {
    assert.notEqual(grants.cache.realPath, parent.realPath);
    assert.equal((await stat(grants.cache.realPath)).mode & 0o777, 0o700);
    await assert.rejects(
      grants.verify({ ...owner, projectId: "sibling" }),
      /grant ownership/u,
    );
    await grants.verify(owner);
    const expiryDeadline = Date.now() + 2_000;
    let expired = false;
    while (Date.now() < expiryDeadline) {
      try {
        await grants.verify(owner);
        await delay(25);
      } catch (err) {
        assert.match(String(err), /grant ownership/u);
        expired = true;
        break;
      }
    }
    assert.ok(expired, "Grant verification must refuse after expiry");
    await assert.rejects(
      grants.dispose(async () => {
        throw new Error("Scope retirement unconfirmed");
      }),
      /retirement unconfirmed/u,
    );
    assert.ok(await stat(grants.cache.realPath));
    await grants.dispose(async () => {});
    await assert.rejects(stat(grants.cache.realPath), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "IT-ISO-12 Seatbelt runs exact reviewed tools and isolates sibling caches until native retirement",
  { timeout: 15000 },
  async () => {
    const root = await realpath(await mkdtemp("/tmp/ms-tools."));
    const owner = commandOwner("original");
    const parent = await assertCanonicalDirectoryNoFollow(root);
    const signal = new AbortController();
    let current = true;
    const [tool, shell] = await Promise.all([
      captureDarwinExecutableIdentity("/usr/bin/true"),
      captureDarwinExecutableIdentity("/bin/bash"),
    ]);
    const input = {
      parent,
      owner,
      tools: [tool],
      ownerSignal: signal.signal,
      isCurrent: () => current,
    };
    const own = await prepareDarwinCommandLocalGrants(input);
    const sibling = await prepareDarwinCommandLocalGrants({
      ...input,
      owner: { ...owner, projectId: "sibling" },
    });
    let probe:
      Awaited<ReturnType<typeof startDarwinIsolationProbe>> | undefined;

    try {
      const hidden = join(sibling.cache.realPath, "sibling");
      const output = join(own.cache.realPath, "result");

      await writeFile(hidden, "other project", { mode: 0o600, flag: "wx" });
      await assert.rejects(readFile(output), { code: "ENOENT" });
      const gate = join(root, "gate");

      await compileDarwinBinary({
        source: new URL("../../native/maister-seatbelt-exec.c", import.meta.url),
        output: gate,
      });
      const { cache, tools } = await own.verify(owner);
      const profile = await prepareSeatbeltProfile({
        executables: [shell.path, ...tools],
        readFiles: [],
        readOnlyRoots: [],
        writableRoots: [cache.realPath],
      });
      const profilePath = join(root, "profile.sb");

      await writeFile(profilePath, profile.source, { mode: 0o600, flag: "wx" });
      probe = await startDarwinIsolationProbe({
        gatePath: gate,
        executable: shell.path,
        executableIdentity: shell,
        fixtureRoot: root,
        workingDirectory: own.cache.realPath,
        profilePath,
        timeoutMs: 6000,
        mode: { kind: "developer" },
        env: { XDG_CACHE_HOME: cache.realPath },
        args: [
          "--noprofile",
          "--norc",
          "-c",
          'set -e; "$1"; [[ -r "$1" && ! -w "$1" ]]; if read -r _ < "$2"; then exit 40; fi; printf "owned\\n" > "$XDG_CACHE_HOME/result"; printf "ready\\n"; read -r _',
          "check",
          tool.path,
          hidden,
        ],
      });
      await probe.waitForOutput(/ready/);
      assert.equal(await readFile(output, "utf8"), "owned\n");
      assert.equal(await readFile(hidden, "utf8"), "other project");

      const stop = () => probe?.stop();

      own.signal.addEventListener("abort", stop, { once: true });
      current = false;
      assert.equal((await probe.waitForRetirement(137)).exitCode, 137);
      assert.equal(own.signal.aborted, true);
      await assert.rejects(own.verify(owner), /grant ownership/u);
      await own.dispose(async () => {
        assert.equal((await probe!.waitForRetirement(137)).exitCode, 137);
      });
      await assert.rejects(stat(own.cache.realPath), { code: "ENOENT" });
      assert.equal(await readFile(hidden, "utf8"), "other project");
    } finally {
      if (probe) {
        probe.stop();
        try {
          await probe.dispose();
        } catch (error) {
          throw new AggregateError(
            [error],
            "Native tool and cache witness retained",
          );
        }
      }
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("IT-ISO-12 cache scoping by (projectId, toolFamily, trustLevel) shares only proven matches and falls back to clean per-Run cache", async () => {
  const root = await realpath(await mkdtemp("/tmp/ms-cache-scope."));
  const parent = await assertCanonicalDirectoryNoFollow(root);
  const signal = new AbortController();

  try {
    const reviewedScope = {
      projectId: "proj-alpha",
      toolFamily: "node-toolchain",
      trustLevel: "reviewed",
    } as const;
    const run1Owner = commandOwner("proj-alpha", 8000, {
      toolFamily: "node-toolchain",
      trustLevel: "reviewed",
    });
    const run2Owner = commandOwner("proj-alpha", 8000, {
      toolFamily: "node-toolchain",
      trustLevel: "reviewed",
    });
    const untrustedOwner = commandOwner("proj-alpha", 8000, {
      toolFamily: "node-toolchain",
      trustLevel: "untrusted",
    });
    const siblingProjectOwner = commandOwner("proj-beta", 8000, {
      toolFamily: "node-toolchain",
      trustLevel: "reviewed",
    });

    const run1 = await prepareDarwinCommandLocalGrants({
      parent,
      owner: run1Owner,
      tools: [],
      ownerSignal: signal.signal,
      isCurrent: () => true,
      sharedCache: {
        requested: true,
        proven: true,
        scope: reviewedScope,
      },
    });

    assert.equal(run1.cacheMode, "shared");
    assert.deepEqual(run1.cacheScope, reviewedScope);

    const sharedEntry = join(run1.cache.realPath, "package-index");

    await writeFile(sharedEntry, "cached-v1", { mode: 0o600, flag: "wx" });

    // Matching (projectId, toolFamily, trustLevel) with proven sharing reuses the same directory.
    const run2 = await prepareDarwinCommandLocalGrants({
      parent,
      owner: run2Owner,
      tools: [],
      ownerSignal: signal.signal,
      isCurrent: () => true,
      sharedCache: {
        requested: true,
        proven: true,
        scope: reviewedScope,
      },
    });

    assert.equal(run2.cacheMode, "shared");
    assert.equal(run2.cache.realPath, run1.cache.realPath);
    assert.equal(await readFile(sharedEntry, "utf8"), "cached-v1");

    // Verification refuses sibling projectId, different trustLevel, and different toolFamily.
    await assert.rejects(
      run1.verify({ ...run1Owner, projectId: "proj-beta" }),
      /grant ownership/u,
    );
    await assert.rejects(
      run1.verify({ ...run1Owner, trustLevel: "untrusted" }),
      /grant ownership/u,
    );
    await assert.rejects(
      run1.verify({ ...run1Owner, toolFamily: "python-toolchain" }),
      /grant ownership/u,
    );

    // Different trustLevel gets a separate isolated directory even on the same project/toolFamily.
    const untrusted = await prepareDarwinCommandLocalGrants({
      parent,
      owner: untrustedOwner,
      tools: [],
      ownerSignal: signal.signal,
      isCurrent: () => true,
      sharedCache: {
        requested: true,
        proven: true,
        scope: {
          projectId: "proj-alpha",
          toolFamily: "node-toolchain",
          trustLevel: "untrusted",
        },
      },
    });

    assert.equal(untrusted.cacheMode, "shared");
    assert.notEqual(untrusted.cache.realPath, run1.cache.realPath);
    await assert.rejects(
      readFile(join(untrusted.cache.realPath, "package-index")),
      { code: "ENOENT" },
    );

    // Different projectId gets a separate isolated directory.
    const sibling = await prepareDarwinCommandLocalGrants({
      parent,
      owner: siblingProjectOwner,
      tools: [],
      ownerSignal: signal.signal,
      isCurrent: () => true,
      sharedCache: {
        requested: true,
        proven: true,
        scope: {
          projectId: "proj-beta",
          toolFamily: "node-toolchain",
          trustLevel: "reviewed",
        },
      },
    });

    assert.notEqual(sibling.cache.realPath, run1.cache.realPath);

    // Unproven sharing, disabled sharing, missing trustLevel, and scope mismatch fall back to clean per-Run caches.
    const unproven = await prepareDarwinCommandLocalGrants({
      parent,
      owner: commandOwner("proj-alpha", 8000, {
        toolFamily: "node-toolchain",
        trustLevel: "reviewed",
      }),
      tools: [],
      ownerSignal: signal.signal,
      isCurrent: () => true,
      sharedCache: {
        requested: true,
        proven: false,
        scope: reviewedScope,
      },
    });

    assert.equal(unproven.cacheMode, "per_run");
    assert.equal(unproven.cacheScope, null);
    assert.notEqual(unproven.cache.realPath, run1.cache.realPath);
    await assert.rejects(
      readFile(join(unproven.cache.realPath, "package-index")),
      { code: "ENOENT" },
    );

    const disabled = await prepareDarwinCommandLocalGrants({
      parent,
      owner: commandOwner("proj-alpha", 8000, {
        toolFamily: "node-toolchain",
        trustLevel: "reviewed",
      }),
      tools: [],
      ownerSignal: signal.signal,
      isCurrent: () => true,
      sharedCache: {
        requested: false,
        proven: true,
        scope: reviewedScope,
      },
    });

    assert.equal(disabled.cacheMode, "per_run");
    assert.equal(disabled.cacheScope, null);
    assert.notEqual(disabled.cache.realPath, run1.cache.realPath);

    const missingTrust = await prepareDarwinCommandLocalGrants({
      parent,
      owner: commandOwner("proj-alpha", 8000, {
        toolFamily: "node-toolchain",
      }),
      tools: [],
      ownerSignal: signal.signal,
      isCurrent: () => true,
      sharedCache: {
        requested: true,
        proven: true,
        scope: reviewedScope,
      },
    });

    assert.equal(missingTrust.cacheMode, "per_run");
    assert.equal(missingTrust.cacheScope, null);
    assert.notEqual(missingTrust.cache.realPath, run1.cache.realPath);

    const mismatchedScope = await prepareDarwinCommandLocalGrants({
      parent,
      owner: commandOwner("proj-alpha", 8000, {
        toolFamily: "node-toolchain",
        trustLevel: "reviewed",
      }),
      tools: [],
      ownerSignal: signal.signal,
      isCurrent: () => true,
      sharedCache: {
        requested: true,
        proven: true,
        scope: {
          projectId: "proj-alpha",
          toolFamily: "node-toolchain",
          trustLevel: "untrusted",
        },
      },
    });

    assert.equal(mismatchedScope.cacheMode, "per_run");
    assert.equal(mismatchedScope.cacheScope, null);
    assert.notEqual(mismatchedScope.cache.realPath, run1.cache.realPath);

    // Disposing run1 while run2 is active must not delete the shared cache underneath run2.
    await run1.dispose(async () => {});
    assert.ok(await stat(run2.cache.realPath));
    assert.equal(await readFile(sharedEntry, "utf8"), "cached-v1");

    // Disposing run2 waits for positive scope_empty confirmation before removing the shared cache.
    await assert.rejects(
      run2.dispose(async () => {
        throw new Error("scope_empty unconfirmed");
      }),
      /scope_empty unconfirmed/u,
    );
    assert.ok(await stat(run2.cache.realPath));
    await run2.dispose(async () => {});
    await assert.rejects(stat(run2.cache.realPath), { code: "ENOENT" });

    // An unretired shared-scope check (isScopeEmpty returning false) prevents deletion until confirmed empty.
    let scopeEmpty = false;
    const guarded = await prepareDarwinCommandLocalGrants({
      parent,
      owner: commandOwner("proj-alpha", 8000, {
        toolFamily: "node-toolchain",
        trustLevel: "reviewed",
      }),
      tools: [],
      ownerSignal: signal.signal,
      isCurrent: () => true,
      sharedCache: {
        requested: true,
        proven: true,
        scope: reviewedScope,
        isScopeEmpty: () => scopeEmpty,
      },
    });

    assert.equal(guarded.cacheMode, "shared");
    await assert.rejects(
      guarded.dispose(async () => {}),
      /grant ownership/u,
    );
    assert.ok(await stat(guarded.cache.realPath));
    scopeEmpty = true;
    await guarded.dispose(async () => {});
    await assert.rejects(stat(guarded.cache.realPath), { code: "ENOENT" });

    // Tampered shared directory (e.g. non-0700 mode) falls back to a fresh clean per-Run private cache.
    const tamperedHash = createHash("sha256")
      .update(
        JSON.stringify({
          projectId: "proj-alpha",
          toolFamily: "node-toolchain",
          trustLevel: "tampered",
        }),
      )
      .digest("hex")
      .slice(0, 32);
    const tamperedDir = join(root, `scoped-${tamperedHash}`);

    await mkdir(tamperedDir, { mode: 0o755 });
    const fallback = await prepareDarwinCommandLocalGrants({
      parent,
      owner: commandOwner("proj-alpha", 8000, {
        toolFamily: "node-toolchain",
        trustLevel: "tampered",
      }),
      tools: [],
      ownerSignal: signal.signal,
      isCurrent: () => true,
      sharedCache: {
        requested: true,
        proven: true,
        scope: {
          projectId: "proj-alpha",
          toolFamily: "node-toolchain",
          trustLevel: "tampered",
        },
      },
    });

    assert.equal(fallback.cacheMode, "per_run");
    assert.equal(fallback.cacheScope, null);
    assert.notEqual(fallback.cache.realPath, tamperedDir);
    await fallback.dispose(async () => {});

    // Symlink planted inside scoped-<digest> causes verify() to refuse and subsequent prepare() to fall back to per_run.
    const symlinkScope = {
      projectId: "proj-alpha",
      toolFamily: "node-toolchain",
      trustLevel: "symlink-check",
    } as const;
    const symlinkOwner = commandOwner("proj-alpha", 8000, {
      toolFamily: "node-toolchain",
      trustLevel: "symlink-check",
    });
    const symlinked = await prepareDarwinCommandLocalGrants({
      parent,
      owner: symlinkOwner,
      tools: [],
      ownerSignal: signal.signal,
      isCurrent: () => true,
      sharedCache: {
        requested: true,
        proven: true,
        scope: symlinkScope,
      },
    });

    assert.equal(symlinked.cacheMode, "shared");
    await symlink("/etc/passwd", join(symlinked.cache.realPath, "escape-link"));
    await assert.rejects(symlinked.verify(symlinkOwner), /grant ownership/u);

    const symlinkFallback = await prepareDarwinCommandLocalGrants({
      parent,
      owner: commandOwner("proj-alpha", 8000, {
        toolFamily: "node-toolchain",
        trustLevel: "symlink-check",
      }),
      tools: [],
      ownerSignal: signal.signal,
      isCurrent: () => true,
      sharedCache: {
        requested: true,
        proven: true,
        scope: symlinkScope,
      },
    });

    assert.equal(symlinkFallback.cacheMode, "per_run");
    assert.equal(symlinkFallback.cacheScope, null);
    assert.notEqual(symlinkFallback.cache.realPath, symlinked.cache.realPath);
    await symlinkFallback.dispose(async () => {});
    await symlinked.dispose(async () => {});

    // Concurrent holder1.dispose() + prepareDarwinCommandLocalGrants() under a delayed isScopeEmpty() barrier.
    const raceScope = {
      projectId: "proj-alpha",
      toolFamily: "node-toolchain",
      trustLevel: "concurrent-race",
    } as const;
    let releaseScopeEmpty!: (empty: boolean) => void;
    let enteredIsScopeEmpty!: () => void;
    const scopeEmptyEntered = new Promise<void>((resolve) => {
      enteredIsScopeEmpty = resolve;
    });
    const scopeEmptyGate = new Promise<boolean>((resolve) => {
      releaseScopeEmpty = resolve;
    });
    const holder1 = await prepareDarwinCommandLocalGrants({
      parent,
      owner: commandOwner("proj-alpha", 8000, {
        toolFamily: "node-toolchain",
        trustLevel: "concurrent-race",
      }),
      tools: [],
      ownerSignal: signal.signal,
      isCurrent: () => true,
      sharedCache: {
        requested: true,
        proven: true,
        scope: raceScope,
        isScopeEmpty: async () => {
          enteredIsScopeEmpty();

          return scopeEmptyGate;
        },
      },
    });

    assert.equal(holder1.cacheMode, "shared");
    const holder1Dispose = holder1.dispose(async () => {});

    await scopeEmptyEntered;
    const holder2Owner = commandOwner("proj-alpha", 8000, {
      toolFamily: "node-toolchain",
      trustLevel: "concurrent-race",
    });
    const holder2Promise = prepareDarwinCommandLocalGrants({
      parent,
      owner: holder2Owner,
      tools: [],
      ownerSignal: signal.signal,
      isCurrent: () => true,
      sharedCache: {
        requested: true,
        proven: true,
        scope: raceScope,
      },
    });

    releaseScopeEmpty(true);
    const [, holder2] = await Promise.all([holder1Dispose, holder2Promise]);

    assert.equal(holder2.cacheMode, "shared");
    assert.ok(await stat(holder2.cache.realPath));
    assert.ok(await stat(`${holder2.cache.realPath}.scope.json`));
    await holder2.verify(holder2Owner);
    await holder2.dispose(async () => {});
    await assert.rejects(stat(holder2.cache.realPath), { code: "ENOENT" });

    await Promise.all([
      untrusted.dispose(async () => {}),
      sibling.dispose(async () => {}),
      unproven.dispose(async () => {}),
      disabled.dispose(async () => {}),
      missingTrust.dispose(async () => {}),
      mismatchedScope.dispose(async () => {}),
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// The grant and listener check ownership independently. The child's EOF does
// not order either abort event or the upstream service's socket close events.
async function assertListenerClosed(
  grantSignal: AbortSignal,
  listenerSignal: AbortSignal,
  serviceSockets: ReadonlySet<Socket>,
): Promise<void> {
  const signal = AbortSignal.timeout(1_000);

  await Promise.all([
    ...[grantSignal, listenerSignal]
      .filter((owner) => !owner.aborted)
      .map((owner) => once(owner, "abort", { signal })),
    ...Array.from(serviceSockets, (socket) =>
      once(socket, "close", { signal }),
    ),
  ]);
  assert.equal(grantSignal.aborted, true);
  assert.equal(listenerSignal.aborted, true);
  assert.equal(serviceSockets.size, 0);
}

test(
  "IT-ISO-12 Seatbelt enforces read-only tool, scoped cache, and permitted temporary listener while denying sibling and closing on revocation",
  { timeout: 20_000 },
  async () => {
    const root = await realpath(await mkdtemp("/tmp/ms-listener."));
    const parent = await assertCanonicalDirectoryNoFollow(root);
    const gate = join(root, "gate");
    const verifierPath = join(root, "verify");
    const probeSrc = join(root, "listener-probe.c");
    const probeBin = join(root, "listener-probe");
    const serviceSockets = new Set<Socket>();
    let serviceConnections = 0;

    const localService = createTcpServer((socket) => {
      serviceConnections++;
      serviceSockets.add(socket);
      socket.once("close", () => serviceSockets.delete(socket));
      socket.on("data", (chunk) => {
        if (chunk.toString("utf8") === "ping\n") socket.write("pong\n");
      });
    });

    let siblingGrant:
      Awaited<ReturnType<typeof prepareDarwinCommandLocalGrants>> | undefined;
    let ownGrant:
      Awaited<ReturnType<typeof prepareDarwinCommandLocalGrants>> | undefined;
    let ownProbe:
      Awaited<ReturnType<typeof startDarwinIsolationProbe>> | undefined;
    let siblingProbe:
      Awaited<ReturnType<typeof startDarwinIsolationProbe>> | undefined;
    let listener:
      Awaited<ReturnType<typeof openHostEgressListener>> | undefined;

    try {
      await writeFile(probeSrc, LISTENER_PROBE_C, { mode: 0o600, flag: "wx" });
      await Promise.all([
        compileDarwinBinary({
          source: new URL(
            "../../native/maister-seatbelt-exec.c",
            import.meta.url,
          ),
          output: gate,
        }),
        compileDarwinBinary({
          source: new URL(
            "../../native/maister-darwin-egress-peer.c",
            import.meta.url,
          ),
          output: verifierPath,
          flags: [
            "-std=c11",
            "-Wall",
            "-Wextra",
            "-Werror",
            "-Wno-unused-function",
            "-lbsm",
          ],
        }),
        compileDarwinBinary({
          source: probeSrc,
          output: probeBin,
          flags: ["-std=c11", "-Wall", "-Wextra", "-Werror"],
        }),
      ]);

      localService.listen(0, "127.0.0.1");
      await once(localService, "listening");
      const svcAddress = localService.address();

      assert.ok(svcAddress && typeof svcAddress === "object");
      const serviceAuthority = `local-preview.maister.invalid:${svcAddress.port}`;

      const [tool, probeIdentity, verifier] = await Promise.all([
        captureDarwinExecutableIdentity("/usr/bin/true"),
        captureDarwinExecutableIdentity(probeBin),
        captureDarwinExecutableIdentity(verifierPath),
      ]);

      const ownOwner = commandOwner("original", 12_000, {
        toolFamily: "preview-runner",
        trustLevel: "reviewed",
        network: "allowlist",
        serviceIds: ["local-preview"],
      });
      const siblingOwner = commandOwner("sibling", 12_000, {
        toolFamily: "preview-runner",
        trustLevel: "reviewed",
        network: "allowlist",
        serviceIds: ["local-preview"],
      });

      const ownCtrl = new AbortController();
      let ownCurrent = true;
      const own = await prepareDarwinCommandLocalGrants({
        parent,
        owner: ownOwner,
        tools: [tool],
        ownerSignal: ownCtrl.signal,
        isCurrent: () => ownCurrent,
        sharedCache: {
          requested: true,
          proven: true,
          scope: {
            projectId: "original",
            toolFamily: "preview-runner",
            trustLevel: "reviewed",
          },
        },
      });

      ownGrant = own;
      const sibling = await prepareDarwinCommandLocalGrants({
        parent,
        owner: siblingOwner,
        tools: [tool],
        ownerSignal: new AbortController().signal,
        isCurrent: () => true,
      });

      siblingGrant = sibling;

      const siblingSecret = join(sibling.cache.realPath, "secret");

      await writeFile(siblingSecret, "sibling-only", {
        mode: 0o600,
        flag: "wx",
      });

      let peers: Awaited<ReturnType<typeof bindDarwinScopePeers>> | undefined;

      listener = await openHostEgressListener({
        owner: { executionId: ownOwner.executionId, intent: ownOwner.intent },
        ownerSignal: own.signal,
        isCurrent: () => ownCurrent && !own.signal.aborted,
        catalogue: {
          services: [
            {
              id: "local-preview",
              authority: serviceAuthority,
              address: "127.0.0.1",
            },
          ],
          destinations: [],
          protectedEndpoints: [{ address: "127.0.0.1", port: 1 }],
          protectedAuthorities: [],
          reservedLocalPorts: [1],
        },
        async resolve() {
          return [];
        },
        async provePeer(socket, _owner, signal) {
          return peers ? peers.tcp(socket, signal) : false;
        },
      });

      const ownBaseProfile = await prepareSeatbeltProfile({
        executables: [probeIdentity.path, ...own.tools],
        readFiles: [],
        readOnlyRoots: [],
        writableRoots: [own.cache.realPath],
      });
      const listenerRule = `(allow network-outbound (remote tcp "localhost:${listener.port}"))`;
      const ownProfilePath = join(root, "own-listener.sb");

      await writeFile(
        ownProfilePath,
        [ownBaseProfile.source, listenerRule].join("\n"),
        { mode: 0o600, flag: "wx" },
      );

      ownProbe = await startDarwinIsolationProbe({
        gatePath: gate,
        executable: probeIdentity.path,
        executableIdentity: probeIdentity,
        fixtureRoot: root,
        workingDirectory: own.cache.realPath,
        profilePath: ownProfilePath,
        timeoutMs: 12_000,
        mode: { kind: "developer" },
        env: { XDG_CACHE_HOME: own.cache.realPath },
        args: [
          "own",
          tool.path,
          siblingSecret,
          String(listener.port),
          serviceAuthority,
        ],
      });

      await ownProbe.waitForOutput(/^ready$/mu);
      const ownOutput = join(own.cache.realPath, "result");

      assert.equal(await readFile(ownOutput, "utf8"), "owned\n");

      assert.ok(ownProbe.gatePid);
      const ownControl = createDeveloperDarwinLaunchControl(
        ownProbe.uid,
        ownProbe.channelRoot,
      );

      peers = await bindDarwinScopePeers({
        verifier,
        monitorPid: ownProbe.gatePid,
        inspectMonitor: async () =>
          (await ownControl.inspect(ownProbe!.label)).pid,
        signal: listener.signal,
      });

      ownProbe.io.write("go\n");
      await ownProbe.waitForOutput(/^connected$/mu);
      assert.equal(serviceConnections, 2);
      assert.deepEqual(listener.counts(), [
        { kind: "service", destinationId: "local-preview", count: 2 },
      ]);

      // Sibling owner (even if Seatbelt allowed localhost:<listener.port>) is denied BOTH cache and listener.
      const siblingBaseProfile = await prepareSeatbeltProfile({
        executables: [probeIdentity.path],
        readFiles: [],
        readOnlyRoots: [],
        writableRoots: [],
      });
      const siblingProfilePath = join(root, "sibling-listener.sb");

      await writeFile(
        siblingProfilePath,
        [siblingBaseProfile.source, listenerRule].join("\n"),
        { mode: 0o600, flag: "wx" },
      );
      siblingProbe = await startDarwinIsolationProbe({
        gatePath: gate,
        executable: probeIdentity.path,
        executableIdentity: probeIdentity,
        fixtureRoot: root,
        workingDirectory: sibling.cache.realPath,
        profilePath: siblingProfilePath,
        timeoutMs: 8000,
        mode: { kind: "developer" },
        args: ["sibling", ownOutput, String(listener.port), serviceAuthority],
      });
      const siblingRetired = await siblingProbe.waitForRetirement(0);

      assert.match(
        siblingRetired.stdout,
        /^sibling cache_err=[1-9][0-9]* listener_denied=1$/mu,
      );
      assert.ok(listener.refusals() >= 1);
      assert.equal(serviceConnections, 2);
      assert.equal(serviceSockets.size, 2);
      assert.equal(own.signal.aborted, false);
      assert.equal(listener.signal.aborted, false);

      // The confined child must lose both connections before the grant's natural expiry.
      ownCurrent = false;
      await ownProbe.waitForOutput(/^closed active=1 idle=1$/mu);
      await ownProbe.waitForOutput(/^post-revoke=[1-9][0-9]*$/mu);
      await assertListenerClosed(own.signal, listener.signal, serviceSockets);
      assert.ok(Date.now() < Date.parse(ownOwner.intent.expiresAt));
      await assert.rejects(own.verify(ownOwner), /grant ownership/u);

      // Teardown refuses while scope_empty retirement is unconfirmed (child is still running).
      await assert.rejects(
        own.dispose(async () => {
          const state = await ownControl.inspect(ownProbe!.label);

          if (state.pid !== null) throw new Error("scope_empty unconfirmed");
        }),
        /scope_empty unconfirmed/u,
      );
      assert.ok(await stat(own.cache.realPath));

      // Retire the native scope, confirm scope_empty, then remove cache & close listener.
      ownProbe.stop();
      assert.equal((await ownProbe.waitForRetirement(137)).exitCode, 137);
      await own.dispose(async () => {
        const state = await ownControl.inspect(ownProbe!.label);

        assert.equal(state.pid, null);
        assert.equal(state.exitCode, 137);
      });
      await listener.close();
      await assert.rejects(stat(own.cache.realPath), { code: "ENOENT" });
      await sibling.dispose(async () => {});
    } finally {
      await listener?.close();
      for (const s of serviceSockets) s.destroy();
      await new Promise<void>((resolve) => localService.close(() => resolve()));
      await Promise.all([
        (async () => {
          if (!siblingProbe) return;
          siblingProbe.stop();
          await siblingProbe.dispose();
        })(),
        (async () => {
          if (!ownProbe) return;
          ownProbe.stop();
          await ownProbe.dispose();
        })(),
      ]);
      await Promise.all([
        siblingGrant?.dispose(async () => {}).catch(() => {}),
        ownGrant?.dispose(async () => {}).catch(() => {}),
      ]);
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "IT-ISO-12 expired grant closes active and idle temporary listener connections while child runs and waits for scope_empty",
  { timeout: 20_000 },
  async () => {
    const root = await realpath(await mkdtemp("/tmp/ms-listener-exp."));
    const parent = await assertCanonicalDirectoryNoFollow(root);
    const gate = join(root, "gate");
    const verifierPath = join(root, "verify");
    const probeSrc = join(root, "listener-probe.c");
    const probeBin = join(root, "listener-probe");
    const serviceSockets = new Set<Socket>();

    const localService = createTcpServer((socket) => {
      serviceSockets.add(socket);
      socket.once("close", () => serviceSockets.delete(socket));
      socket.on("data", (chunk) => {
        if (chunk.toString("utf8") === "ping\n") socket.write("pong\n");
      });
    });

    let probe:
      Awaited<ReturnType<typeof startDarwinIsolationProbe>> | undefined;
    let listener:
      Awaited<ReturnType<typeof openHostEgressListener>> | undefined;

    try {
      await writeFile(probeSrc, LISTENER_PROBE_C, { mode: 0o600, flag: "wx" });
      await Promise.all([
        compileDarwinBinary({
          source: new URL(
            "../../native/maister-seatbelt-exec.c",
            import.meta.url,
          ),
          output: gate,
        }),
        compileDarwinBinary({
          source: new URL(
            "../../native/maister-darwin-egress-peer.c",
            import.meta.url,
          ),
          output: verifierPath,
          flags: [
            "-std=c11",
            "-Wall",
            "-Wextra",
            "-Werror",
            "-Wno-unused-function",
            "-lbsm",
          ],
        }),
        compileDarwinBinary({
          source: probeSrc,
          output: probeBin,
          flags: ["-std=c11", "-Wall", "-Wextra", "-Werror"],
        }),
      ]);

      localService.listen(0, "127.0.0.1");
      await once(localService, "listening");
      const svcAddress = localService.address();

      assert.ok(svcAddress && typeof svcAddress === "object");
      const serviceAuthority = `local-expiry.maister.invalid:${svcAddress.port}`;

      const [tool, probeIdentity, verifier] = await Promise.all([
        captureDarwinExecutableIdentity("/usr/bin/true"),
        captureDarwinExecutableIdentity(probeBin),
        captureDarwinExecutableIdentity(verifierPath),
      ]);

      const owner = commandOwner("original", 3000, {
        toolFamily: "preview-runner",
        trustLevel: "reviewed",
        network: "allowlist",
        serviceIds: ["local-expiry"],
      });
      const grants = await prepareDarwinCommandLocalGrants({
        parent,
        owner,
        tools: [tool],
        ownerSignal: new AbortController().signal,
        isCurrent: () => true,
      });
      const missingSibling = join(root, "never-exists");

      let peers: Awaited<ReturnType<typeof bindDarwinScopePeers>> | undefined;

      listener = await openHostEgressListener({
        owner: { executionId: owner.executionId, intent: owner.intent },
        ownerSignal: grants.signal,
        isCurrent: () => !grants.signal.aborted,
        catalogue: {
          services: [
            {
              id: "local-expiry",
              authority: serviceAuthority,
              address: "127.0.0.1",
            },
          ],
          destinations: [],
          protectedEndpoints: [{ address: "127.0.0.1", port: 1 }],
          protectedAuthorities: [],
          reservedLocalPorts: [1],
        },
        async resolve() {
          return [];
        },
        async provePeer(socket, _owner, signal) {
          return peers ? peers.tcp(socket, signal) : false;
        },
      });

      const baseProfile = await prepareSeatbeltProfile({
        executables: [probeIdentity.path, ...grants.tools],
        readFiles: [],
        readOnlyRoots: [],
        writableRoots: [grants.cache.realPath],
      });
      const profilePath = join(root, "expiry-listener.sb");

      await writeFile(
        profilePath,
        [
          baseProfile.source,
          `(allow network-outbound (remote tcp "localhost:${listener.port}"))`,
        ].join("\n"),
        { mode: 0o600, flag: "wx" },
      );

      probe = await startDarwinIsolationProbe({
        gatePath: gate,
        executable: probeIdentity.path,
        executableIdentity: probeIdentity,
        fixtureRoot: root,
        workingDirectory: grants.cache.realPath,
        profilePath,
        timeoutMs: 8000,
        mode: { kind: "developer" },
        env: { XDG_CACHE_HOME: grants.cache.realPath },
        args: [
          "own",
          tool.path,
          missingSibling,
          String(listener.port),
          serviceAuthority,
        ],
      });

      await probe.waitForOutput(/^ready$/mu);
      assert.ok(probe.gatePid);
      const control = createDeveloperDarwinLaunchControl(
        probe.uid,
        probe.channelRoot,
      );

      peers = await bindDarwinScopePeers({
        verifier,
        monitorPid: probe.gatePid,
        inspectMonitor: async () => (await control.inspect(probe!.label)).pid,
        signal: listener.signal,
      });

      probe.io.write("go\n");
      await probe.waitForOutput(/^connected$/mu);

      // Grant expires naturally while child holds active and idle listener connections.
      await probe.waitForOutput(/^closed active=1 idle=1$/mu);
      await probe.waitForOutput(/^post-revoke=[1-9][0-9]*$/mu);
      await assertListenerClosed(
        grants.signal,
        listener.signal,
        serviceSockets,
      );
      await assert.rejects(grants.verify(owner), /grant ownership/u);

      // Wait for scope_empty retirement before cache deletion.
      probe.stop();
      assert.equal((await probe.waitForRetirement(137)).exitCode, 137);
      await grants.dispose(async () => {
        const state = await control.inspect(probe!.label);

        assert.equal(state.pid, null);
        assert.equal(state.exitCode, 137);
      });
      await listener.close();
      await assert.rejects(stat(grants.cache.realPath), { code: "ENOENT" });
    } finally {
      await listener?.close();
      for (const s of serviceSockets) s.destroy();
      await new Promise<void>((resolve) => localService.close(() => resolve()));
      if (probe) {
        probe.stop();
        await probe.dispose();
      }
      await rm(root, { recursive: true, force: true });
    }
  },
);
