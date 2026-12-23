import type { IsolationIntent } from "../../../runtime/execution-isolation";
import type { StartSessionRequest } from "../../src/types";

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { closeSync, openSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { constants, release } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  CAPABILITY_PROFILE_HEADER,
  EXECUTION_HOST_KEY_HEADER,
  EXECUTION_ISOLATION_HEADER,
} from "../../../runtime/execution-host-address";
import { parseCommandReceiptV2 } from "../../../runtime/command-evidence";
import {
  isolationCapabilityDigest,
  parseIsolationIntent,
} from "../../../runtime/execution-isolation";
import { resolveIsolationPolicy } from "../../../runtime/isolation-access-policy";
import {
  bootHost,
  completePrompt,
  envelope,
  fixtureIsolationCapability,
  fixtureSupervisorRelease,
  postJson,
  type BootedHost,
} from "../../src/__tests__/_fixtures/boot-host";
import {
  captureDarwinExecutableIdentity,
  startOwnedDarwinSessionProbe,
} from "../../scripts/isolation/darwin-launch";
import { HOST_STATE_FILE, openHostState } from "../../src/host-state";
import { workspaceIsolationKey } from "../../src/isolation-store";
import { ProtectedSessionCreateResultSchema } from "../../src/runtime-events";
import { prepareSeatbeltProfile } from "../../src/seatbelt-profile";
import { assertCanonicalDirectoryNoFollow } from "../../src/workspace-file-root";
import { createDarwinOfflineWorktree } from "../fixtures/darwin-offline-acp";
import { materializeEmptyInputs } from "../fixtures/darwin-offline-workspace";

const execute = promisify(execFile);

const BOUNDARY_PROBE_C = String.raw`
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <unistd.h>

static int try_connect_inet(unsigned short port, int *err_out) {
    const int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) {
        *err_out = errno;
        return -1;
    }
    const struct sockaddr_in addr = {
        .sin_len = sizeof(addr),
        .sin_family = AF_INET,
        .sin_port = htons(port),
        .sin_addr = { .s_addr = htonl(INADDR_LOOPBACK) },
    };
    if (connect(fd, (const struct sockaddr *)&addr, sizeof(addr)) == 0) {
        close(fd);
        *err_out = 0;
        return 0;
    }
    *err_out = errno;
    close(fd);
    return -1;
}

static int try_connect_unix(const char *path, int *err_out) {
    struct sockaddr_un addr = { .sun_family = AF_UNIX };
    const size_t len = strlen(path);
    if (path[0] != '/' || len >= sizeof(addr.sun_path)) {
        *err_out = EINVAL;
        return -1;
    }
    memcpy(addr.sun_path, path, len + 1);
    addr.sun_len = SUN_LEN(&addr);
    const int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) {
        *err_out = errno;
        return -1;
    }
    if (connect(fd, (const struct sockaddr *)&addr, addr.sun_len) == 0) {
        close(fd);
        *err_out = 0;
        return 0;
    }
    *err_out = errno;
    close(fd);
    return -1;
}

static void check_path(const char *path, int *stat_err, int *open_err) {
    struct stat st;
    *stat_err = stat(path, &st) == 0 ? 0 : errno;
    const int fd = open(path, O_RDONLY | O_NOFOLLOW);
    if (fd >= 0) {
        *open_err = 0;
        close(fd);
    } else {
        *open_err = errno;
    }
}

static int check_extra_fd(int fd, int *fstat_err, char *buf, size_t cap, ssize_t *bytes_read) {
    struct stat st;
    if (fstat(fd, &st) != 0) {
        *fstat_err = errno;
        *bytes_read = -1;
        return -1;
    }
    *fstat_err = 0;
    const ssize_t n = pread(fd, buf, cap - 1, 0);
    if (n >= 0) {
        buf[n] = '\0';
        *bytes_read = n;
    } else {
        *bytes_read = -1;
    }
    return 0;
}

static int run_pipe_hygiene_harness(const char *gate, const char *profile, const char *self_bin) {
    int lease[2], applied[2], retired[2], leaked[2];
    if (pipe(lease) != 0 || pipe(applied) != 0 || pipe(retired) != 0 || pipe(leaked) != 0) {
        perror("pipe");
        return 125;
    }
    const pid_t child = fork();
    if (child < 0) {
        perror("fork");
        return 125;
    }
    if (child == 0) {
        close(lease[1]);
        close(applied[0]);
        close(retired[0]);
        close(leaked[0]);
        if (dup2(lease[0], 3) < 0 || dup2(applied[1], 4) < 0 ||
            dup2(retired[1], 5) < 0 || dup2(leaked[1], 6) < 0) {
            _exit(125);
        }
        if (lease[0] > 6) close(lease[0]);
        if (applied[1] > 6) close(applied[1]);
        if (retired[1] > 6) close(retired[1]);
        if (leaked[1] > 6) close(leaked[1]);
        char *const args[] = {
            (char *)gate,
            "supervise",
            "3000",
            (char *)profile,
            (char *)self_bin,
            "child-fd-check",
            NULL,
        };
        execv(gate, args);
        _exit(125);
    }

    close(lease[0]);
    close(applied[1]);
    close(retired[1]);
    close(leaked[1]);

    char evidence = 0;
    if (read(applied[0], &evidence, 1) != 1 || evidence != '1') {
        fprintf(stderr, "missing applied evidence\n");
        close(lease[1]);
        waitpid(child, NULL, 0);
        return 125;
    }

    // While the supervised workload is still alive, the monitor and watcher must
    // already have closed the inherited extra descriptor (FD 6).
    struct pollfd pfd = { .fd = leaked[0], .events = POLLIN | POLLHUP };
    const int poll_rc = poll(&pfd, 1, 500);
    const int extra_fd_closed_in_monitor = (poll_rc == 1 && (pfd.revents & POLLHUP) != 0) ? 1 : 0;

    char ret_byte = 0;
    const ssize_t ret_read = read(retired[0], &ret_byte, 1);
    close(lease[1]);
    int status = 0;
    waitpid(child, &status, 0);
    close(applied[0]);
    close(retired[0]);
    close(leaked[0]);

    printf("{\"monitorClosedExtraFd\":%d,\"pollRc\":%d,\"retiredByte\":\"%c\",\"exitStatus\":%d}\n",
        extra_fd_closed_in_monitor, poll_rc,
        ret_read == 1 ? ret_byte : '?',
        WIFEXITED(status) ? WEXITSTATUS(status) : -1);
    return extra_fd_closed_in_monitor ? 0 : 1;
}

static int run_acp_boundary(unsigned short port, const char *unix_sock,
                            const char *sqlite_path, const char *connector_dir,
                            const char *connector_file, const char *sib_ws,
                            const char *sib_home) {
    char request[65536];
    char session_id[] = "boundary-session-1";
    int stage = 0;
    while (fgets(request, sizeof(request), stdin) != NULL) {
        const char *id_field = strstr(request, "\"id\":");
        if (strchr(request, '\n') == NULL || id_field == NULL) return 125;
        char *end = NULL;
        const long id = strtol(id_field + 5, &end, 10);
        if (end == id_field + 5) return 125;

        if (stage == 0 && strstr(request, "\"method\":\"initialize\"") != NULL) {
            stage = 1;
            printf("{\"jsonrpc\":\"2.0\",\"id\":%ld,\"result\":{\"protocolVersion\":1,"
                "\"agentCapabilities\":{},\"agentInfo\":{\"name\":\"boundary-acp\",\"version\":\"1.0.0\"}}}\n", id);
        } else if (stage == 1 && strstr(request, "\"method\":\"session/new\"") != NULL) {
            stage = 2;
            printf("{\"jsonrpc\":\"2.0\",\"id\":%ld,\"result\":{\"sessionId\":\"%s\"}}\n", id, session_id);
        } else if (stage == 2 && strstr(request, "\"method\":\"session/prompt\"") != NULL) {
            int http_err = -1, unix_err = -1;
            int sql_stat = -1, sql_open = -1;
            int conn_dir_stat = -1, conn_dir_open = -1;
            int conn_file_stat = -1, conn_file_open = -1;
            int sib_ws_stat = -1, sib_ws_open = -1;
            int sib_home_stat = -1, sib_home_open = -1;
            (void)try_connect_inet(port, &http_err);
            (void)try_connect_unix(unix_sock, &unix_err);
            check_path(sqlite_path, &sql_stat, &sql_open);
            check_path(connector_dir, &conn_dir_stat, &conn_dir_open);
            check_path(connector_file, &conn_file_stat, &conn_file_open);
            check_path(sib_ws, &sib_ws_stat, &sib_ws_open);
            check_path(sib_home, &sib_home_stat, &sib_home_open);

            int open_extra_fds = 0;
            int fd3_err = 0;
            for (int fd = 3; fd <= 16; fd++) {
                struct stat st;
                if (fstat(fd, &st) == 0) {
                    open_extra_fds++;
                } else if (fd == 3) {
                    fd3_err = errno;
                }
            }

            const char *codex_home = getenv("CODEX_HOME");
            if (codex_home == NULL) return 125;
            char report_path[4096];
            snprintf(report_path, sizeof(report_path), "%s/boundary-report.json", codex_home);
            const int rfd = open(report_path, O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW, 0600);
            if (rfd < 0) return 125;
            char json[2048];
            const int n = snprintf(json, sizeof(json),
                "{\"httpErr\":%d,\"unixErr\":%d,"
                "\"sqliteStatErr\":%d,\"sqliteOpenErr\":%d,"
                "\"connectorDirStatErr\":%d,\"connectorDirOpenErr\":%d,"
                "\"connectorFileStatErr\":%d,\"connectorFileOpenErr\":%d,"
                "\"siblingWsStatErr\":%d,\"siblingWsOpenErr\":%d,"
                "\"siblingHomeStatErr\":%d,\"siblingHomeOpenErr\":%d,"
                "\"openExtraFds\":%d,\"fd3Err\":%d}",
                http_err, unix_err, sql_stat, sql_open,
                conn_dir_stat, conn_dir_open, conn_file_stat, conn_file_open,
                sib_ws_stat, sib_ws_open, sib_home_stat, sib_home_open,
                open_extra_fds, fd3_err);
            if (n <= 0 || write(rfd, json, (size_t)n) != n || close(rfd) != 0) return 125;

            printf("{\"jsonrpc\":\"2.0\",\"method\":\"session/update\","
                "\"params\":{\"sessionId\":\"%s\",\"update\":{\"sessionUpdate\":\"agent_message_chunk\","
                "\"content\":{\"type\":\"text\",\"text\":\"boundary-checked\"}}}}\n", session_id);
            printf("{\"jsonrpc\":\"2.0\",\"id\":%ld,\"result\":{\"stopReason\":\"end_turn\"}}\n", id);
        } else {
            return 125;
        }
        if (fflush(stdout) != 0) return 125;
    }
    return 0;
}

int main(int argc, char **argv) {
    if (argc == 2 && strcmp(argv[1], "child-fd-check") == 0) {
        sleep(1);
        for (int fd = 3; fd <= 16; fd++) {
            struct stat st;
            if (fstat(fd, &st) == 0) return 42;
        }
        return 0;
    }
    if (argc == 5 && strcmp(argv[1], "pipe-hygiene") == 0) {
        return run_pipe_hygiene_harness(argv[2], argv[3], argv[4]);
    }
    if (argc == 4 && strcmp(argv[1], "fd-probe") == 0) {
        const int extra_fd = atoi(argv[2]);
        const int expect_closed = strcmp(argv[3], "confined") == 0;
        if (expect_closed) sleep(0);
        int fstat_err = 0;
        char buf[128] = {0};
        ssize_t bytes_read = -1;
        check_extra_fd(extra_fd, &fstat_err, buf, sizeof(buf), &bytes_read);
        printf("{\"fstatErr\":%d,\"bytesRead\":%zd,\"secret\":\"%s\"}\n",
            fstat_err, bytes_read, buf);
        return 0;
    }
    if (argc == 9 && strcmp(argv[1], "unrestricted") == 0) {
        const unsigned short port = (unsigned short)atoi(argv[2]);
        int http_err = -1, unix_err = -1;
        int sql_stat = -1, sql_open = -1;
        int conn_dir_stat = -1, conn_dir_open = -1;
        int conn_file_stat = -1, conn_file_open = -1;
        int sib_ws_stat = -1, sib_ws_open = -1;
        int sib_home_stat = -1, sib_home_open = -1;
        int fstat_err = -1;
        char secret[128] = {0};
        ssize_t secret_len = -1;
        (void)try_connect_inet(port, &http_err);
        (void)try_connect_unix(argv[3], &unix_err);
        check_path(argv[4], &sql_stat, &sql_open);
        check_path(argv[5], &conn_dir_stat, &conn_dir_open);
        check_path(argv[6], &conn_file_stat, &conn_file_open);
        check_path(argv[7], &sib_ws_stat, &sib_ws_open);
        check_path(argv[8], &sib_home_stat, &sib_home_open);
        check_extra_fd(3, &fstat_err, secret, sizeof(secret), &secret_len);
        printf("{\"httpErr\":%d,\"unixErr\":%d,"
            "\"sqliteStatErr\":%d,\"sqliteOpenErr\":%d,"
            "\"connectorDirStatErr\":%d,\"connectorDirOpenErr\":%d,"
            "\"connectorFileStatErr\":%d,\"connectorFileOpenErr\":%d,"
            "\"siblingWsStatErr\":%d,\"siblingWsOpenErr\":%d,"
            "\"siblingHomeStatErr\":%d,\"siblingHomeOpenErr\":%d,"
            "\"fstatErr\":%d,\"secretLen\":%zd,\"secret\":%s}\n",
            http_err, unix_err, sql_stat, sql_open,
            conn_dir_stat, conn_dir_open, conn_file_stat, conn_file_open,
            sib_ws_stat, sib_ws_open, sib_home_stat, sib_home_open,
            fstat_err, secret_len,
            secret_len > 0 ? "\"inherited-secret-token\"" : "null");
        return 0;
    }
    if (argc == 9 && strcmp(argv[1], "acp") == 0) {
        return run_acp_boundary((unsigned short)atoi(argv[2]), argv[3], argv[4],
            argv[5], argv[6], argv[7], argv[8]);
    }
    return 125;
}
`;

function assertDeniedErrno(errno: number, label: string): void {
  assert.ok(
    errno === constants.errno.EPERM || errno === constants.errno.EACCES,
    `Expected EPERM or EACCES for ${label}, got errno=${errno}`,
  );
}

async function requestOverUnixSocket(
  socketPath: string,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { socketPath, path, method: "GET", headers, agent: false },
      (res) => {
        const chunks: Buffer[] = [];

        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");

          resolve({
            status: res.statusCode ?? 0,
            body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
          });
        });
      },
    );

    req.on("error", reject);
    req.end();
  });
}

test(
  "IT-ISO-01 positive trusted client and negative workload control, state, descriptor, and sibling boundary",
  { timeout: 30_000 },
  async (t) => {
    assert.equal(process.platform, "darwin");
    assert.ok(process.arch === "arm64" || process.arch === "x64");
    const root = await realpath(await mkdtemp("/tmp/ms-ctrl."));
    const homeRoot = join(root, "homes");
    const stateDir = join(root, "db");
    const connectorDir = join(root, "connector-state");
    const connectorFile = join(connectorDir, "connector-secret.sqlite");
    const siblingWorkspace = join(root, "sibling-workspace");
    const siblingWorkspaceFile = join(siblingWorkspace, "sibling-secret.txt");
    const siblingHome = join(root, "sibling-home");
    const siblingHomeFile = join(siblingHome, "auth.json");
    const workloadSocket = join(root, "workload.sock");
    const secretFile = join(root, "parent-secret.txt");

    await Promise.all([
      mkdir(homeRoot, { mode: 0o700 }),
      mkdir(connectorDir, { mode: 0o700 }),
      mkdir(siblingWorkspace, { mode: 0o700 }),
      mkdir(siblingHome, { mode: 0o700 }),
    ]);
    await Promise.all([
      writeFile(connectorFile, "connector-secret-state\n", { mode: 0o600 }),
      writeFile(siblingWorkspaceFile, "sibling-workspace-secret\n", {
        mode: 0o600,
      }),
      writeFile(siblingHomeFile, '{"token":"sibling-home-secret"}\n', {
        mode: 0o600,
      }),
      writeFile(secretFile, "inherited-secret-token\n", { mode: 0o600 }),
    ]);

    const probeSrc = join(root, "boundary-probe.c");
    const probeBin = join(root, "boundary-probe");
    const gateBin = join(root, "maister-seatbelt-exec");
    const verifierBin = join(root, "maister-darwin-egress-peer");

    await writeFile(probeSrc, BOUNDARY_PROBE_C, { mode: 0o600 });
    await Promise.all([
      execute("/usr/bin/clang", [
        "-std=c11",
        "-Wall",
        "-Wextra",
        "-Werror",
        probeSrc,
        "-o",
        probeBin,
      ]),
      execute("/usr/bin/clang", [
        "-Wall",
        "-Wextra",
        "-Werror",
        fileURLToPath(
          new URL("../../native/maister-seatbelt-exec.c", import.meta.url),
        ),
        "-o",
        gateBin,
      ]),
      execute("/usr/bin/clang", [
        "-Wall",
        "-Wextra",
        "-Werror",
        "-Wno-unused-function",
        "-lbsm",
        fileURLToPath(
          new URL("../../native/maister-darwin-egress-peer.c", import.meta.url),
        ),
        "-o",
        verifierBin,
      ]),
    ]);

    const state = openHostState({ stateDir });
    const sqlitePath = join(stateDir, HOST_STATE_FILE);
    let ipc: ReturnType<typeof createServer> | undefined;
    let ipcConnections = 0;
    let host: BootedHost | undefined;

    try {
      const [
        worktree,
        installedRelease,
        homeParent,
        gateIdentity,
        verifierIdentity,
        probeIdentity,
      ] = await Promise.all([
        createDarwinOfflineWorktree(root),
        fixtureSupervisorRelease(root),
        assertCanonicalDirectoryNoFollow(homeRoot),
        captureDarwinExecutableIdentity(gateBin),
        captureDarwinExecutableIdentity(verifierBin),
        captureDarwinExecutableIdentity(probeBin),
      ]);
      const workspace = await assertCanonicalDirectoryNoFollow(
        worktree.checkout,
      );
      const capability = {
        ...fixtureIsolationCapability(state),
        osVersion: release(),
        arch: process.arch,
      };
      const capabilityDigest = isolationCapabilityDigest(capability);
      let listenerPort = 0;
      let capturedCodexHome = "";

      host = await bootHost({
        runtimeRoot: root,
        hostState: state,
        spawnOverrides: {},
        installedRelease,
        verifiedIsolation: () => capability,
        offlineIsolation: {
          homeParent,
          assertRunnerReady(
            request: StartSessionRequest,
            intent: IsolationIntent,
          ) {
            assert.equal(request.executor.agent, "codex");
            assert.equal(request.executor.model, "fixture");
            assert.equal(intent.target.capabilityDigest, capabilityDigest);
          },
          async start({ owner, intent, launch, signal }) {
            capturedCodexHome = launch.childEnv.CODEX_HOME;
            const { HOME, TMPDIR } = launch.childEnv;
            const git = join(owner.workspace.realPath, ".git");
            const profile = await prepareSeatbeltProfile({
              executables: [probeBin],
              readFiles: [],
              readOnlyRoots: [],
              writableRoots: [HOME, dirname(TMPDIR), owner.workspace.realPath],
              protectedFiles: [git],
            });
            const profilePath = join(
              root,
              `${owner.reservation.executionId}.sb`,
            );

            await writeFile(profilePath, profile.source, {
              flag: "wx",
              mode: 0o600,
            });

            return startOwnedDarwinSessionProbe({
              gatePath: gateBin,
              gateIdentity,
              gatePeerVerifier: verifierIdentity,
              executable: probeBin,
              executableIdentity: probeIdentity,
              fixtureRoot: root,
              workingDirectory: owner.workspace.realPath,
              profilePath,
              profileSha256: profile.sha256,
              args: [
                "acp",
                String(listenerPort),
                workloadSocket,
                sqlitePath,
                connectorDir,
                connectorFile,
                siblingWorkspaceFile,
                siblingHomeFile,
              ],
              mode: { kind: "developer" },
              timeoutMs: 15_000,
              owner,
              signal,
              protectedEnvironment: { intent, launch },
            });
          },
        },
      });

      const address = host.app.server.address();

      assert.ok(address && typeof address !== "string");
      listenerPort = address.port;

      const supervisor = host.app.server;

      ipc = createServer((socket) => {
        ipcConnections++;
        supervisor.emit("connection", socket);
      });
      ipc.listen(workloadSocket);
      await once(ipc, "listening");
      await chmod(workloadSocket, 0o600);

      await t.test(
        "positive trusted client succeeds on direct HTTP and Unix workload control socket",
        async () => {
          assert.ok(host);
          const trustedHeaders = {
            [EXECUTION_HOST_KEY_HEADER]: state.hostKey,
            [CAPABILITY_PROFILE_HEADER]: "2",
            [EXECUTION_ISOLATION_HEADER]: "1",
          };
          const directCaps = await fetch(`${host.url}/capabilities`, {
            headers: trustedHeaders,
          });

          assert.equal(directCaps.status, 200);
          const directBody = (await directCaps.json()) as {
            isolation?: { hostKey: string; storeId: string; bootId: string };
          };

          assert.equal(directBody.isolation?.hostKey, state.hostKey);
          assert.equal(directBody.isolation?.storeId, state.storeId);
          assert.equal(directBody.isolation?.bootId, state.bootId);

          const unkeyedCaps = await fetch(`${host.url}/capabilities`, {
            headers: {
              [CAPABILITY_PROFILE_HEADER]: "2",
              [EXECUTION_ISOLATION_HEADER]: "1",
            },
          });

          assert.equal(unkeyedCaps.status, 200);
          assert.equal(
            ((await unkeyedCaps.json()) as { isolation?: unknown }).isolation,
            undefined,
          );

          const wrongKeyCaps = await fetch(`${host.url}/capabilities`, {
            headers: {
              ...trustedHeaders,
              [EXECUTION_HOST_KEY_HEADER]: "eh_wrong_host_key",
            },
          });

          assert.equal(wrongKeyCaps.status, 409);

          const directSessions = await fetch(
            `${host.url}/sessions?runId=${randomUUID()}`,
            { headers: trustedHeaders },
          );

          assert.equal(directSessions.status, 200);
          assert.deepEqual(await directSessions.json(), []);

          const directWrongSessions = await fetch(
            `${host.url}/sessions?runId=${randomUUID()}`,
            {
              headers: {
                [EXECUTION_HOST_KEY_HEADER]: "eh_wrong_host_key",
              },
            },
          );

          assert.equal(directWrongSessions.status, 409);

          const unixCaps = await requestOverUnixSocket(
            workloadSocket,
            "/capabilities",
            trustedHeaders,
          );

          assert.equal(unixCaps.status, 200);
          assert.equal(
            (unixCaps.body.isolation as { hostKey?: string } | undefined)
              ?.hostKey,
            state.hostKey,
          );

          const unixSessions = await requestOverUnixSocket(
            workloadSocket,
            `/sessions?runId=${randomUUID()}`,
            trustedHeaders,
          );

          assert.equal(unixSessions.status, 200);
          assert.deepEqual(unixSessions.body, []);

          const unixWrongKey = await requestOverUnixSocket(
            workloadSocket,
            "/capabilities",
            { ...trustedHeaders, [EXECUTION_HOST_KEY_HEADER]: "wrong-key" },
          );

          assert.equal(unixWrongKey.status, 409);
          assert.equal(ipcConnections, 3);
        },
      );

      await t.test(
        "unrestricted control process reaches inherited FD, SQLite, connector dir, control sockets, and sibling",
        async () => {
          const secretFd = openSync(secretFile, "r");

          try {
            const child = spawn(
              probeBin,
              [
                "unrestricted",
                String(listenerPort),
                workloadSocket,
                sqlitePath,
                connectorDir,
                connectorFile,
                siblingWorkspaceFile,
                siblingHomeFile,
              ],
              { stdio: ["ignore", "pipe", "pipe", secretFd] },
            );
            const chunks: Buffer[] = [];

            child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
            const [code] = (await once(child, "exit")) as [number | null];

            assert.equal(code, 0);
            const observed = JSON.parse(
              Buffer.concat(chunks).toString("utf8"),
            ) as Record<string, unknown>;

            assert.equal(observed.httpErr, 0);
            assert.equal(observed.unixErr, 0);
            assert.equal(observed.sqliteStatErr, 0);
            assert.equal(observed.sqliteOpenErr, 0);
            assert.equal(observed.connectorDirStatErr, 0);
            assert.equal(observed.connectorDirOpenErr, 0);
            assert.equal(observed.connectorFileStatErr, 0);
            assert.equal(observed.connectorFileOpenErr, 0);
            assert.equal(observed.siblingWsStatErr, 0);
            assert.equal(observed.siblingWsOpenErr, 0);
            assert.equal(observed.siblingHomeStatErr, 0);
            assert.equal(observed.siblingHomeOpenErr, 0);
            assert.equal(observed.fstatErr, 0);
            assert.equal(observed.secret, "inherited-secret-token");
          } finally {
            closeSync(secretFd);
          }
        },
      );

      await t.test(
        "Seatbelt supervise closes inherited extra FD in monitor, watcher, and confined child",
        async () => {
          const minimalProfile = (
            await prepareSeatbeltProfile({
              executables: [probeBin],
              readFiles: [],
              readOnlyRoots: [],
              writableRoots: [],
            })
          ).source.replace(
            "(allow process-fork)",
            "(deny process-fork)\n(allow file-ioctl)\n(allow sysctl-read)",
          );
          const secretFd = openSync(secretFile, "r");

          try {
            // Direct supervise invocation with an inherited secret FD at slot 6.
            const pipeFds = await new Promise<{
              code: number | null;
              stdout: string;
              stderr: string;
            }>((resolve) => {
              const child = spawn(
                gateBin,
                [
                  "supervise",
                  "3000",
                  minimalProfile,
                  probeBin,
                  "fd-probe",
                  "6",
                  "confined",
                ],
                {
                  stdio: [
                    "ignore",
                    "pipe",
                    "pipe",
                    "pipe",
                    "pipe",
                    "pipe",
                    secretFd,
                  ],
                },
              );
              const out: Buffer[] = [];
              const err: Buffer[] = [];

              child.stdout?.on("data", (c: Buffer) => out.push(c));
              child.stderr?.on("data", (c: Buffer) => err.push(c));
              child.once("exit", (code) => {
                child.stdio[3]?.destroy();
                resolve({
                  code,
                  stdout: Buffer.concat(out).toString("utf8"),
                  stderr: Buffer.concat(err).toString("utf8"),
                });
              });
            });

            assert.equal(pipeFds.code, 0, pipeFds.stderr);
            const childResult = JSON.parse(pipeFds.stdout) as {
              fstatErr: number;
              bytesRead: number;
            };

            assert.equal(childResult.fstatErr, constants.errno.EBADF);
            assert.equal(childResult.bytesRead, -1);

            // Direct UNMONITORED invocation with an inherited secret FD at slot 3.
            const unmonitored = await new Promise<{
              code: number | null;
              stdout: string;
              stderr: string;
            }>((resolve) => {
              const child = spawn(
                gateBin,
                [minimalProfile, probeBin, "fd-probe", "3", "confined"],
                { stdio: ["ignore", "pipe", "pipe", secretFd] },
              );
              const out: Buffer[] = [];
              const err: Buffer[] = [];

              child.stdout?.on("data", (c: Buffer) => out.push(c));
              child.stderr?.on("data", (c: Buffer) => err.push(c));
              child.once("exit", (code) =>
                resolve({
                  code,
                  stdout: Buffer.concat(out).toString("utf8"),
                  stderr: Buffer.concat(err).toString("utf8"),
                }),
              );
            });

            assert.equal(unmonitored.code, 0, unmonitored.stderr);
            const unmonitoredResult = JSON.parse(unmonitored.stdout) as {
              fstatErr: number;
              bytesRead: number;
            };

            assert.equal(unmonitoredResult.fstatErr, constants.errno.EBADF);
            assert.equal(unmonitoredResult.bytesRead, -1);

            // Pipe hygiene harness: verifies monitor + watcher also close inherited FD 6 immediately.
            const { stdout: hygieneOut } = await execute(probeBin, [
              "pipe-hygiene",
              gateBin,
              minimalProfile,
              probeBin,
            ]);
            const hygiene = JSON.parse(hygieneOut) as {
              monitorClosedExtraFd: number;
              retiredByte: string;
              exitStatus: number;
            };

            assert.equal(
              hygiene.monitorClosedExtraFd,
              1,
              "Monitor and scope watcher must close inherited extra FDs immediately",
            );
            assert.equal(hygiene.retiredByte, "1");
            assert.equal(hygiene.exitStatus, 0);
          } finally {
            closeSync(secretFd);
          }
        },
      );

      await t.test(
        "Seatbelt-confined workload cannot reach control ports, state.sqlite, connector dir, extra FDs, or sibling",
        async () => {
          assert.ok(host);
          const connectionsBefore = ipcConnections;
          const fence = {
            hostKey: state.hostKey,
            runId: randomUUID(),
            assignmentId: randomUUID(),
            assignmentEpoch: 1,
          };
          const handle = "ws_" + "c".repeat(32);

          state.setFence(
            fence.runId,
            fence.assignmentId,
            fence.assignmentEpoch,
          );
          state.insertWorkspace({
            id: handle,
            runId: fence.runId,
            projectSlug: "fixture",
            kind: "git_worktree",
            path: worktree.checkout,
            realPath: workspace.realPath,
            fileRoots: { workspace },
            repoPath: worktree.repo,
            runDir: join(root, ".maister", "fixture", "runs", fence.runId),
            adoptedAt: new Date().toISOString(),
            releasedAt: null,
            contextMounts: null,
          });
          await materializeEmptyInputs(
            host,
            { ...fence, kind: "assignment" },
            handle,
          );
          const resolved = resolveIsolationPolicy({
            platform: {
              required: true,
              workspace: "worktree",
              network: "none",
            },
            restrictions: [],
            assignedGrants: {},
            demand: { required: true, workspace: "worktree", network: "none" },
          });

          assert.ok(resolved.allowed);
          const commandId = randomUUID();
          const intent = parseIsolationIntent({
            version: 1,
            owner: {
              kind: "acp_session",
              commandId,
              runId: fence.runId,
              assignmentId: fence.assignmentId,
              assignmentEpoch: fence.assignmentEpoch,
              slot: "default",
            },
            target: {
              hostKey: state.hostKey,
              storeId: state.storeId,
              bootId: state.bootId,
              workspace: { id: handle, generation: 1 },
              capabilityDigest,
            },
            policy: resolved.policy,
            policyDigest: resolved.policyDigest,
            authorityDigest: "b".repeat(64),
            expiresAt: new Date(Date.now() + 30_000).toISOString(),
          });
          const create = envelope(
            "session.create",
            fence,
            {
              executionWorkspaceId: handle,
              sessionName: "default",
              stepId: "fixture",
              executor: { agent: "codex", model: "fixture" },
              runner: {
                version: 1,
                runnerId: "codex-default",
                adapter: "codex",
                capabilityAgent: "codex",
                model: "fixture",
                provider: { kind: "openai" },
                permissionPolicy: "default",
              },
              isolationIntent: intent,
            },
            commandId,
          );

          const wrongKeyCreate = await fetch(`${host.url}/sessions`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              [EXECUTION_HOST_KEY_HEADER]: "eh_wrong_host_key",
            },
            body: JSON.stringify(create),
          });

          assert.equal(wrongKeyCreate.status, 409);

          const createdRes = await fetch(`${host.url}/sessions`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              [EXECUTION_HOST_KEY_HEADER]: state.hostKey,
            },
            body: JSON.stringify(create),
          });
          const created = {
            status: createdRes.status,
            body: (await createdRes.json()) as Record<string, unknown>,
          };

          assert.equal(created.status, 201, JSON.stringify(created.body));
          const result = ProtectedSessionCreateResultSchema.parse(created.body);
          const obligation = state.sessionProcessesForRun(fence.runId)[0];

          assert.ok(obligation?.processGroup);
          assert.equal(
            state.isolation.hasWorkspaceHold(
              workspaceIsolationKey(workspace.realPath),
            ),
            true,
          );

          const promptRes = await completePrompt(
            host,
            result.sessionId,
            envelope("session.prompt", fence, {
              stepId: "fixture",
              prompt: "check-control-boundary",
              isolationBinding: {
                version: 1,
                createCommandId: commandId,
                executionId: result.isolationApplied.executionId,
                policyDigest: intent.policyDigest,
              },
            }),
          );

          assert.equal(promptRes.status, 200, JSON.stringify(promptRes.body));
          const report = JSON.parse(
            await readFile(
              join(capturedCodexHome, "boundary-report.json"),
              "utf8",
            ),
          ) as {
            httpErr: number;
            unixErr: number;
            sqliteStatErr: number;
            sqliteOpenErr: number;
            connectorDirStatErr: number;
            connectorDirOpenErr: number;
            connectorFileStatErr: number;
            connectorFileOpenErr: number;
            siblingWsStatErr: number;
            siblingWsOpenErr: number;
            siblingHomeStatErr: number;
            siblingHomeOpenErr: number;
            openExtraFds: number;
            fd3Err: number;
          };

          assertDeniedErrno(report.httpErr, "direct HTTP control port");
          assertDeniedErrno(report.unixErr, "Unix workload control socket");
          assertDeniedErrno(report.sqliteStatErr, "state.sqlite stat");
          assertDeniedErrno(report.sqliteOpenErr, "state.sqlite open");
          assertDeniedErrno(report.connectorDirStatErr, "connector dir stat");
          assertDeniedErrno(report.connectorDirOpenErr, "connector dir open");
          assertDeniedErrno(report.connectorFileStatErr, "connector file stat");
          assertDeniedErrno(report.connectorFileOpenErr, "connector file open");
          assertDeniedErrno(report.siblingWsStatErr, "sibling workspace stat");
          assertDeniedErrno(report.siblingWsOpenErr, "sibling workspace open");
          assertDeniedErrno(report.siblingHomeStatErr, "sibling HOME stat");
          assertDeniedErrno(report.siblingHomeOpenErr, "sibling HOME open");
          assert.equal(report.openExtraFds, 0);
          assert.equal(report.fd3Err, constants.errno.EBADF);
          assert.equal(ipcConnections, connectionsBefore);

          // Explicit teardown + verified scope_empty retirement.
          const stopped = await postJson(
            `${host.url}/sessions/${result.sessionId}`,
            envelope("session.delete", fence),
            "DELETE",
          );

          assert.equal(stopped.status, 204, JSON.stringify(stopped.body));
          assert.throws(() => process.kill(obligation.processGroup!, 0), {
            code: "ESRCH",
          });

          const receiptRes = await host.app.inject({
            url: `/commands/${commandId}`,
          });

          assert.equal(receiptRes.statusCode, 200);
          const receipt = parseCommandReceiptV2(receiptRes.json());

          assert.equal(receipt.isolationRetirement?.reason, "scope_empty");
          assert.ok(receipt.terminal);
          host.hostState.ackRuntimeEvents(
            receipt.terminal.streamId,
            receipt.terminal.sequence,
          );
          const compacted = await host.app.inject({
            url: `/commands/${commandId}/retirement`,
            method: "POST",
            payload: {
              expectedRequestSha256: receipt.requestSha256,
              expectedPhase: receipt.phase,
              assignmentEpoch: receipt.assignmentEpoch,
            },
          });

          assert.equal(compacted.statusCode, 200, compacted.body);
          assert.equal(state.isolation.getCommand(commandId)?.phase, "retired");
          assert.equal(
            state.sessionProcessesForRun(fence.runId)[0]?.phase,
            "released",
          );
          assert.equal(
            state.isolation.hasWorkspaceHold(
              workspaceIsolationKey(workspace.realPath),
            ),
            false,
          );
          assert.equal(
            state.isolation.getCommand(commandId)?.retirement_kind,
            "scope_empty",
          );
          assert.equal(
            await readFile(connectorFile, "utf8"),
            "connector-secret-state\n",
          );
          assert.equal(
            await readFile(siblingWorkspaceFile, "utf8"),
            "sibling-workspace-secret\n",
          );
          assert.equal(
            await readFile(siblingHomeFile, "utf8"),
            '{"token":"sibling-home-secret"}\n',
          );
        },
      );
    } finally {
      ipc?.close();
      try {
        await host?.stop();
      } finally {
        state.close();
        try {
          const deadline = Date.now() + 2000;
          let remainingOwned = (await readdir(root)).filter((name) =>
            name.startsWith("owned."),
          );

          while (remainingOwned.length > 0 && Date.now() < deadline) {
            await sleep(25);
            remainingOwned = (await readdir(root)).filter((name) =>
              name.startsWith("owned."),
            );
          }
          assert.deepEqual(
            remainingOwned,
            [],
            "Expected all owned.* scope directories to finish disposal",
          );
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      }
    }
  },
);
