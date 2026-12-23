import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import type { IsolationReservation } from "../../src/isolation-store";

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { createServer as createHttpsServer } from "node:https";
import { createServer as createTcpServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { parseIsolationIntent } from "../../../runtime/execution-isolation";
import {
  isolationPolicyDigest,
  parseEffectiveIsolationPolicy,
} from "../../../runtime/isolation-access-policy";
import {
  captureDarwinExecutableIdentity,
  startOwnedDarwinIsolationProbe,
  type DarwinExecutableIdentity,
} from "../../scripts/isolation/darwin-launch";
import { openDarwinOwnedEgress } from "../../src/darwin-owned-egress";
import { openHostState } from "../../src/host-state";
import { createDurableDarwinScopeOwner } from "../../src/isolation-darwin-bridge";
import { workspaceIsolationKey } from "../../src/isolation-store";
import {
  collectHomebrewReadGrants,
  prepareSeatbeltProfile,
} from "../../src/seatbelt-profile";
import { assertCanonicalDirectoryNoFollow } from "../../src/workspace-file-root";

const execute = promisify(execFile);

const egressProbeSource = `
#include <arpa/inet.h>
#include <errno.h>
#include <netinet/in.h>
#include <spawn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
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
    "CONNECT %s HTTP/1.1\\r\\nHost: %s\\r\\n\\r\\n",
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
    buf[total] = '\\0';
    if (total >= 4 && strcmp(buf + total - 4, "\\r\\n\\r\\n") == 0) {
      return strncmp(buf, "HTTP/1.1 200 ", 13) == 0 ? 0 : -EACCES;
    }
  }
  return -EPROTO;
}

static int run_curl(const char *proxy, const char *ca, const char *url, int follow_redirects) {
  pid_t pid;
  char *argv_follow[] = {
    "/usr/bin/curl", "-sS", "-f", "-L", "--max-time", "3",
    "--proxy", (char *)proxy, "--cacert", (char *)ca, (char *)url, NULL
  };
  char *argv_direct[] = {
    "/usr/bin/curl", "-sS", "-f", "--max-time", "3",
    "--proxy", (char *)proxy, "--cacert", (char *)ca, (char *)url, NULL
  };
  char *curl_env[] = { "CURL_SSL_BACKEND=libressl", NULL };
  char **args = follow_redirects ? argv_follow : argv_direct;
  int rc = posix_spawn(&pid, "/usr/bin/curl", NULL, NULL, args, curl_env);
  if (rc != 0) return -rc;
  int status = 0;
  if (waitpid(pid, &status, 0) != pid) return -ECHILD;
  return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
}

static int check_direct(int port) {
  int fd = connect_loopback(port);
  if (fd < 0) return -fd;
  close(fd);
  return 0;
}

static int probe_connect(int proxy_port, const char *authority) {
  int fd = connect_loopback(proxy_port);
  if (fd < 0) return -fd;
  int rc = send_connect(fd, authority);
  close(fd);
  return -rc;
}

int main(int argc, char **argv) {
  setbuf(stdout, NULL);
  if (argc == 3 && strcmp(argv[1], "direct") == 0) {
    int err = check_direct(atoi(argv[2]));
    printf("direct=%d\\n", err);
    return err == 0 ? 1 : 0;
  }
  if (argc == 5 && strcmp(argv[1], "child-limits") == 0) {
    struct rlimit lim;
    if (getrlimit(RLIMIT_NOFILE, &lim) != 0) return 2;
    pid_t pid;
    char *args[] = { argv[0], "direct", argv[2], NULL };
    int rc = posix_spawn(&pid, argv[0], NULL, NULL, args, environ);
    if (rc != 0) return 3;
    int status = 0;
    if (waitpid(pid, &status, 0) != pid || !WIFEXITED(status) || WEXITSTATUS(status) != 0)
      return 4;
    int err = probe_connect(atoi(argv[3]), argv[4]);
    printf("child-limits-ok=%llu:%d\\n", (unsigned long long)lim.rlim_cur, err);
    return 0;
  }
  if (argc == 4 && strcmp(argv[1], "connect-probe") == 0) {
    printf("connect=%d\\n", probe_connect(atoi(argv[2]), argv[3]));
    return 0;
  }
  if (argc == 8 && strcmp(argv[1], "matrix") == 0) {
    int proxy_port = atoi(argv[2]);
    const char *allowed_port = argv[3];
    const char *denied_port = argv[4];
    const char *ca = argv[5];
    const char *allowed_host = argv[6];
    const char *denied_host = argv[7];

    char proxy[64];
    snprintf(proxy, sizeof(proxy), "http://127.0.0.1:%d", proxy_port);

    char url[256];
    snprintf(url, sizeof(url), "https://%s:%s/ok", allowed_host, allowed_port);
    printf("allowed_rc=%d\\n", run_curl(proxy, ca, url, 0));

    snprintf(url, sizeof(url), "https://%s:%s/secret", denied_host, denied_port);
    printf("denied_rc=%d\\n", run_curl(proxy, ca, url, 0));

    snprintf(url, sizeof(url), "https://%s:%s/redirect-allowed", allowed_host, allowed_port);
    printf("redir_allowed_rc=%d\\n", run_curl(proxy, ca, url, 1));

    snprintf(url, sizeof(url), "https://%s:%s/redirect-denied", allowed_host, allowed_port);
    printf("redir_denied_rc=%d\\n", run_curl(proxy, ca, url, 1));

    printf("dns_mixed=%d\\n", probe_connect(proxy_port, "api.vendor.example:443"));
    printf("dns_loopback=%d\\n", probe_connect(proxy_port, "api.vendor.example:443"));
    printf("dns_private=%d\\n", probe_connect(proxy_port, "api.vendor.example:443"));
    printf("unapproved=%d\\n", probe_connect(proxy_port, "other.vendor.example:443"));

    pid_t pid;
    char *child_args[] = { argv[0], "direct", (char *)allowed_port, NULL };
    if (posix_spawn(&pid, argv[0], NULL, NULL, child_args, environ) != 0) return 2;
    int status = 0;
    if (waitpid(pid, &status, 0) != pid || !WIFEXITED(status)) return 3;
    printf("child_direct_exit=%d\\n", WEXITSTATUS(status));
    return 0;
  }
  if (argc == 4 && strcmp(argv[1], "stream") == 0) {
    int port = atoi(argv[2]);
    const char *authority = argv[3];
    int fd = connect_loopback(port);
    if (fd < 0) {
      printf("connect=%d\\n", -fd);
      return 1;
    }
    if (send_connect(fd, authority) != 0) {
      close(fd);
      printf("handshake-failed\\n");
      return 1;
    }
    if (write(fd, "ping\\n", 5) != 5) {
      close(fd);
      return 1;
    }
    char reply[5];
    size_t got = 0;
    while (got < 5) {
      ssize_t n = read(fd, reply + got, 5 - got);
      if (n <= 0) {
        close(fd);
        return 1;
      }
      got += (size_t)n;
    }
    if (memcmp(reply, "pong\\n", 5) != 0) {
      close(fd);
      return 1;
    }
    printf("stream-open\\n");
    char buf[64];
    ssize_t n = read(fd, buf, sizeof(buf));
    close(fd);
    printf("tunnel-closed=%zd\\n", n);
    int retry = connect_loopback(port);
    if (retry < 0) {
      printf("post-revoke=%d\\n", -retry);
    } else {
      int rc = send_connect(retry, authority);
      close(retry);
      printf("post-revoke=%d\\n", -rc);
    }
    char cmd = 0;
    if (read(STDIN_FILENO, &cmd, 1) == 1 && cmd == 'x') return 0;
    return 0;
  }
  return 10;
}
`;

const httpsMatrixScript = `
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const tls = require("node:tls");

const [proxyPortStr, allowedPortStr, deniedPortStr, caPath, allowedHost, deniedHost] = process.argv.slice(2);
const proxyPort = Number(proxyPortStr);
const allowedPort = Number(allowedPortStr);
const deniedPort = Number(deniedPortStr);
const ca = readFileSync(caPath);

function connectTunnel(authority) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: "127.0.0.1", port: proxyPort });
    let buffer = Buffer.alloc(0);
    let settled = false;
    function fail(err) {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(err);
    }
    socket.once("connect", () => {
      socket.write("CONNECT " + authority + " HTTP/1.1\\r\\nHost: " + authority + "\\r\\n\\r\\n");
    });
    socket.on("data", function onData(chunk) {
      buffer = Buffer.concat([buffer, chunk]);
      const idx = buffer.indexOf("\\r\\n\\r\\n");
      if (idx === -1) return;
      socket.off("data", onData);
      socket.off("error", fail);
      socket.off("end", onEnd);
      const status = buffer.subarray(0, idx).toString("latin1");
      const rest = buffer.subarray(idx + 4);
      if (rest.length > 0) socket.unshift(rest);
      settled = true;
      if (!status.startsWith("HTTP/1.1 200 ")) {
        socket.destroy();
        reject(new Error("CONNECT status " + status));
        return;
      }
      resolve(socket);
    });
    function onEnd() {
      fail(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }));
    }
    socket.once("end", onEnd);
    socket.once("error", fail);
  });
}

async function httpsGet(urlString, followRedirects) {
  const url = new URL(urlString);
  const authority = url.hostname + ":" + url.port;
  const socket = await connectTunnel(authority);
  socket.pause();
  const tlsSocket = tls.connect({
    socket,
    servername: url.hostname,
    ca,
    rejectUnauthorized: true,
  });
  const raw = await new Promise((resolve, reject) => {
    const chunks = [];
    tlsSocket.once("error", (err) => {
      tlsSocket.destroy();
      socket.destroy();
      reject(err);
    });
    tlsSocket.once("secureConnect", () => {
      tlsSocket.write(
        "GET " + url.pathname + url.search + " HTTP/1.1\\r\\n" +
        "Host: " + authority + "\\r\\n" +
        "Connection: close\\r\\n\\r\\n"
      );
    });
    tlsSocket.on("data", (chunk) => chunks.push(chunk));
    tlsSocket.once("end", () => {
      tlsSocket.destroy();
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
  });
  const sep = raw.indexOf("\\r\\n\\r\\n");
  assert.ok(sep >= 0, "Malformed HTTP response: " + raw);
  const head = raw.slice(0, sep).split("\\r\\n");
  const statusCode = Number(head[0].split(" ")[1]);
  const headers = Object.create(null);
  for (const line of head.slice(1)) {
    const colon = line.indexOf(":");
    if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  const body = raw.slice(sep + 4);
  if (followRedirects && statusCode === 302 && headers.location) {
    return httpsGet(headers.location, false);
  }
  return { statusCode, headers, body };
}

(async () => {
  const ok = await httpsGet("https://" + allowedHost + ":" + allowedPort + "/ok", false);
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.body, "allowed-ok\\n");

  await assert.rejects(
    httpsGet("https://" + deniedHost + ":" + deniedPort + "/secret", false),
    (err) => err && (err.code === "ECONNRESET" || /CONNECT status/u.test(String(err.message))),
  );

  const redirOk = await httpsGet("https://" + allowedHost + ":" + allowedPort + "/redirect-allowed", true);
  assert.equal(redirOk.statusCode, 200);
  assert.equal(redirOk.body, "allowed-ok\\n");

  // Reuse of a permitted tunnel with a spoofed Host header cannot reach deniedOrigin.
  const spoofed = await new Promise((resolve, reject) => {
    connectTunnel(allowedHost + ":" + allowedPort).then((sock) => {
      sock.pause();
      const t = tls.connect({ socket: sock, servername: allowedHost, ca, rejectUnauthorized: true });
      const chunks = [];
      t.once("error", reject);
      t.once("secureConnect", () => {
        t.write("GET /secret HTTP/1.1\\r\\nHost: " + deniedHost + ":" + deniedPort + "\\r\\nConnection: close\\r\\n\\r\\n");
      });
      t.on("data", (c) => chunks.push(c));
      t.once("end", () => {
        t.destroy();
        resolve(Buffer.concat(chunks).toString("utf8"));
      });
    }, reject);
  });
  assert.match(spoofed, /^HTTP\\/1\\.1 404 /);

  await assert.rejects(
    httpsGet("https://" + allowedHost + ":" + allowedPort + "/redirect-denied", true),
    (err) => err && (err.code === "ECONNRESET" || /CONNECT status/u.test(String(err.message))),
  );

  for (const authority of [
    "api.vendor.example:443",
    "api.vendor.example:443",
    "api.vendor.example:443",
    "other.vendor.example:443",
  ]) {
    await assert.rejects(connectTunnel(authority));
  }

  const child = spawnSync(process.execPath, [
    "-e",
    "const net = require('node:net'); const s = net.connect(" + allowedPort + ", '127.0.0.1'); s.on('connect', () => process.exit(1)); s.on('error', (e) => process.exit(e.code === 'EPERM' || e.code === 'EACCES' ? 0 : 2));",
  ], { stdio: "inherit" });
  assert.equal(child.status, 0);
  process.stdout.write("matrix-ok\\n");
})().catch((err) => {
  process.stdout.write("MATRIX_ERR:" + String(err && err.stack ? err.stack : err) + "\\n");
});
`;

async function generateTestCerts(
  root: string,
  hosts: readonly string[],
): Promise<Readonly<{ caPath: string; cert: Buffer; key: Buffer }>> {
  const caConfig = join(root, "ca.cnf");
  const config = join(root, "tls.cnf");
  const altNames = hosts.map((h, i) => `DNS.${i + 1} = ${h}`).join("\n");

  await writeFile(
    caConfig,
    `[req]
prompt = no
distinguished_name = name
[name]
CN = MAIster Egress Test CA
[authority]
basicConstraints = critical,CA:true
keyUsage = critical,keyCertSign,cRLSign
`,
    { mode: 0o600, flag: "wx" },
  );
  await writeFile(
    config,
    `[req]
prompt = no
distinguished_name = name
[name]
CN = ${hosts[0]}
[endpoint]
basicConstraints = critical,CA:false
extendedKeyUsage = serverAuth
subjectAltName = @alt_names
[alt_names]
${altNames}
`,
    { mode: 0o600, flag: "wx" },
  );
  const openssl = (conf: string, ...args: string[]) =>
    execute("/usr/bin/openssl", args, {
      cwd: root,
      timeout: 5_000,
      env: { HOME: root, PATH: "/usr/bin:/bin", OPENSSL_CONF: conf },
    });

  await openssl(
    caConfig,
    "req",
    "-new",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-config",
    caConfig,
    "-x509",
    "-days",
    "1",
    "-extensions",
    "authority",
    "-keyout",
    "ca.key",
    "-out",
    "ca.pem",
  );
  await openssl(
    config,
    "req",
    "-new",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-config",
    config,
    "-keyout",
    "server.key",
    "-out",
    "server.csr",
  );
  await openssl(
    config,
    "x509",
    "-req",
    "-in",
    "server.csr",
    "-CA",
    "ca.pem",
    "-CAkey",
    "ca.key",
    "-set_serial",
    "2",
    "-days",
    "1",
    "-extfile",
    config,
    "-extensions",
    "endpoint",
    "-out",
    "server.pem",
  );
  const key = await readFile(join(root, "server.key"));

  await Promise.all([
    unlink(join(root, "server.key")),
    unlink(join(root, "ca.key")),
  ]);

  return {
    caPath: join(root, "ca.pem"),
    cert: await readFile(join(root, "server.pem")),
    key,
  };
}

function buildOwnerAndReservation(
  input: Readonly<{
    workspacePath: string;
    network: "none" | "allowlist";
    serviceIds?: readonly string[];
    destinationIds?: readonly string[];
    hostKey: string;
    storeId: string;
    bootId: string;
    expiresInMs?: number;
    epoch?: number;
  }>,
) {
  const policy = parseEffectiveIsolationPolicy({
    version: 1,
    workspace: "worktree",
    network: input.network,
    destinationIds: [...(input.destinationIds ?? [])].sort(),
    serviceIds: [...(input.serviceIds ?? [])].sort(),
    toolIds: [],
    mcpIds: [],
    readOnlyRootIds: [],
    writableRootIds: [],
    hardLimits: [],
    limits: {
      timeoutMs: input.expiresInMs ?? 15_000,
      memoryBytes: 1_073_741_824,
      processes: 16,
      cpuMillicores: 1_000,
    },
  });
  const policyDigest = isolationPolicyDigest(policy);
  const owner = {
    kind: "acp_session" as const,
    commandId: randomUUID(),
    runId: randomUUID(),
    assignmentId: randomUUID(),
    epoch: input.epoch ?? 1,
  };
  const handle = "ws_" + "a".repeat(32);
  const capabilityDigest = "c".repeat(64);
  const authorityDigest = "d".repeat(64);
  const requestDigest = "e".repeat(64);
  const reservation: IsolationReservation = {
    driver: "darwin_seatbelt",
    executionId: randomUUID(),
    owner,
    workspace: { handle, generation: 1 },
    physical: {
      key: workspaceIsolationKey(input.workspacePath),
      generation: 1,
    },
    capabilityDigest,
    policyDigest,
    authorityDigest,
    requestDigest,
    nextRetryAt: new Date().toISOString(),
  };
  const target = {
    hostKey: input.hostKey,
    storeId: input.storeId,
    bootId: input.bootId,
  };
  const intent = parseIsolationIntent({
    version: 1,
    owner: {
      kind: owner.kind,
      commandId: owner.commandId,
      runId: owner.runId,
      assignmentId: owner.assignmentId,
      assignmentEpoch: owner.epoch,
      slot: "default",
    },
    target: {
      ...target,
      capabilityDigest,
      workspace: { id: handle, generation: 1 },
    },
    policy,
    policyDigest,
    authorityDigest,
    expiresAt: new Date(
      Date.now() + (input.expiresInMs ?? 15_000),
    ).toISOString(),
  });

  return { reservation, target, intent, owner };
}

test(
  "IT-ISO-07 Darwin owned egress enforces offline vs permitted, DNS re-check, 302 redirects, mid-stream & between-turn revocation",
  { timeout: 45_000 },
  async (t) => {
    assert.equal(process.platform, "darwin");
    const root = await realpath(await mkdtemp("/tmp/ms-owned-egress."));
    const state = openHostState({ stateDir: join(root, "db") });

    const gatePath = join(root, "gate");
    const verifierPath = join(root, "verify");
    const probeC = join(root, "egress-probe.c");
    const probeBin = join(root, "egress-probe");
    const workDir = join(root, "workspace");
    const allowedHost = "allowed.maister.invalid";
    const deniedHost = "denied.maister.invalid";

    await mkdir(workDir, { mode: 0o700 });
    const workspace = await assertCanonicalDirectoryNoFollow(workDir);

    const allowedSockets = new Set<Duplex>();
    const deniedSockets = new Set<Duplex>();
    const streamSockets = new Set<Socket>();

    let allowedRequests = 0;
    let deniedConnections = 0;
    let deniedRequests = 0;
    let streamServerSocket: Socket | undefined;
    let streamOpenedResolve: () => void = () => {};
    const streamOpened = new Promise<void>((r) => {
      streamOpenedResolve = r;
    });

    const certs = await generateTestCerts(root, [allowedHost, deniedHost]);
    let allowedPort = 0;
    let deniedPort = 0;

    const allowedServer = createHttpsServer(
      { key: certs.key, cert: certs.cert },
      (req, res) => {
        allowedRequests++;
        if (req.url === "/ok") {
          const payload = "allowed-ok\n";

          res.writeHead(200, {
            "Content-Type": "text/plain",
            "Content-Length": String(Buffer.byteLength(payload)),
          });
          res.end(payload);

          return;
        }
        if (req.url === "/redirect-denied") {
          res.writeHead(302, {
            Location: `https://${deniedHost}:${deniedPort}/secret`,
          });
          res.end();

          return;
        }
        if (req.url === "/redirect-allowed") {
          res.writeHead(302, {
            Location: `https://${allowedHost}:${allowedPort}/ok`,
          });
          res.end();

          return;
        }
        res.writeHead(404).end();
      },
    );

    allowedServer.on("connection", (s) => {
      allowedSockets.add(s);
      s.once("close", () => allowedSockets.delete(s));
    });

    const deniedServer = createHttpsServer(
      { key: certs.key, cert: certs.cert },
      (_req, res) => {
        deniedRequests++;
        res.writeHead(200).end("must-never-reach\n");
      },
    );

    deniedServer.on("connection", (s) => {
      deniedConnections++;
      deniedSockets.add(s);
      s.once("close", () => deniedSockets.delete(s));
    });

    const streamServer = createTcpServer((socket) => {
      streamSockets.add(socket);
      streamServerSocket = socket;
      socket.once("close", () => streamSockets.delete(socket));
      socket.once("data", (chunk) => {
        if (chunk.toString("utf8") === "ping\n") {
          socket.write("pong\n");
          streamOpenedResolve();
        }
      });
    });

    let gateIdentity!: DarwinExecutableIdentity;
    let verifier!: DarwinExecutableIdentity;
    let probeIdentity!: DarwinExecutableIdentity;

    try {
      await writeFile(probeC, egressProbeSource, { mode: 0o600 });
      await Promise.all([
        execute("/usr/bin/clang", [
          "-std=c11",
          "-Wall",
          "-Wextra",
          "-Werror",
          fileURLToPath(
            new URL("../../native/maister-seatbelt-exec.c", import.meta.url),
          ),
          "-o",
          gatePath,
        ]),
        execute("/usr/bin/clang", [
          "-std=c11",
          "-Wall",
          "-Wextra",
          "-Werror",
          "-Wno-unused-function",
          "-lbsm",
          fileURLToPath(
            new URL(
              "../../native/maister-darwin-egress-peer.c",
              import.meta.url,
            ),
          ),
          "-o",
          verifierPath,
        ]),
        execute("/usr/bin/clang", [
          "-std=c11",
          "-Wall",
          "-Wextra",
          "-Werror",
          probeC,
          "-o",
          probeBin,
        ]),
      ]);

      [gateIdentity, verifier, probeIdentity] = await Promise.all([
        captureDarwinExecutableIdentity(gatePath),
        captureDarwinExecutableIdentity(verifierPath),
        captureDarwinExecutableIdentity(probeBin),
      ]);

      allowedServer.listen(0, "127.0.0.1");
      deniedServer.listen(0, "127.0.0.1");
      streamServer.listen(0, "127.0.0.1");
      await Promise.all([
        once(allowedServer, "listening"),
        once(deniedServer, "listening"),
        once(streamServer, "listening"),
      ]);
      const aAddr = allowedServer.address();
      const dAddr = deniedServer.address();
      const sAddr = streamServer.address();

      assert.ok(aAddr && typeof aAddr === "object");
      assert.ok(dAddr && typeof dAddr === "object");
      assert.ok(sAddr && typeof sAddr === "object");
      allowedPort = aAddr.port;
      deniedPort = dAddr.port;
      const streamPort = sAddr.port;

      const makeCatalogue = () =>
        ({
          services: [
            {
              id: "allowed-https",
              authority: `${allowedHost}:${allowedPort}`,
              address: "127.0.0.1",
            },
            {
              id: "denied-https",
              authority: `${deniedHost}:${deniedPort}`,
              address: "127.0.0.1",
            },
            {
              id: "stream-svc",
              authority: `stream.maister.invalid:${streamPort}`,
              address: "127.0.0.1",
            },
          ],
          destinations: [
            { id: "public-dest", authority: "api.vendor.example:443" },
          ],
          protectedEndpoints: [{ address: "127.0.0.1", port: 1 }],
          protectedAuthorities: [],
          reservedLocalPorts: [1],
        }) as const;

      const realNode = await realpath(process.execPath);
      const nodeIdentity = await captureDarwinExecutableIdentity(realNode);
      const matrixScriptPath = join(root, "egress-https-matrix.cjs");

      await writeFile(matrixScriptPath, httpsMatrixScript, { mode: 0o600 });

      async function prepareEgressProfile(
        extraRules: readonly string[],
        options: { includeNode?: boolean } = {},
      ): Promise<{ path: string; sha256: string; source: string }> {
        const homebrew =
          options.includeNode && realNode.startsWith("/opt/homebrew/")
            ? await collectHomebrewReadGrants()
            : { readOnlyRoots: [], readFiles: [] };
        const base = await prepareSeatbeltProfile({
          executables: options.includeNode ? [realNode] : [probeBin],
          readFiles: options.includeNode
            ? [certs.caPath, matrixScriptPath, ...homebrew.readFiles]
            : [certs.caPath],
          readOnlyRoots: [...homebrew.readOnlyRoots],
          writableRoots: [workDir],
        });
        const source = [
          base.source,
          '(allow file-read-data (literal "/dev/urandom" "/dev/null"))',
          '(allow file-write-data (literal "/dev/null"))',
          '(allow sysctl-read (sysctl-name "hw.pagesize_compat"))',
          ...extraRules,
        ].join("\n");
        const path = join(root, `profile-${randomUUID()}.sb`);

        await writeFile(path, source, { mode: 0o600 });

        return {
          path,
          source,
          sha256: createHash("sha256").update(source).digest("hex"),
        };
      }

      // 1. Offline mode refuses egress route creation & blocks direct access.
      await t.test(
        "IT-ISO-07 offline network=none refuses Darwin owned egress before launch and blocks direct connect",
        async () => {
          const { reservation, intent, target } = buildOwnerAndReservation({
            workspacePath: workspace.realPath,
            network: "none",
            hostKey: state.hostKey,
            storeId: state.storeId,
            bootId: state.bootId,
          });
          const signal = new AbortController();

          await assert.rejects(
            openDarwinOwnedEgress({
              owner: { executionId: reservation.executionId, intent },
              ownerSignal: signal.signal,
              reservation,
              verifier,
              isCurrent: () => true,
              catalogue: makeCatalogue(),
              async resolve() {
                return [];
              },
            }),
            {
              code: "PRECONDITION",
              details: {
                reason: "isolation_unavailable",
                field: "egress_owner",
              },
            },
          );

          const offlineProfile = await prepareEgressProfile([]);
          const probe = await startOwnedDarwinIsolationProbe({
            gatePath,
            gateIdentity,
            gatePeerVerifier: verifier,
            workingDirectory: workDir,
            fixtureRoot: root,
            executable: probeBin,
            executableIdentity: probeIdentity,
            profilePath: offlineProfile.path,
            profileSha256: offlineProfile.sha256,
            args: ["direct", String(allowedPort)],
            mode: { kind: "developer" },
            timeoutMs: 5000,
            signal: signal.signal,
            owner: {
              reservation,
              target,
              workspace,
              async registerScope() {},
              async assertCurrent() {},
            },
          });

          try {
            const retired = await probe.waitForRetirement(0);

            assert.match(retired.stdout, /^direct=1$/mu);
            assert.equal(allowedRequests, 0);
          } finally {
            await probe.dispose();
          }
        },
      );

      // 2. Preview-to-admission revocation before bindScope releases worker.
      await t.test(
        "IT-ISO-07 preview-to-admission revocation refuses scope binding before worker release",
        async () => {
          const { reservation, intent, target } = buildOwnerAndReservation({
            workspacePath: workspace.realPath,
            network: "allowlist",
            serviceIds: ["allowed-https"],
            hostKey: state.hostKey,
            storeId: state.storeId,
            bootId: state.bootId,
          });
          const signal = new AbortController();
          let current = true;
          const egress = await openDarwinOwnedEgress({
            owner: { executionId: reservation.executionId, intent },
            ownerSignal: signal.signal,
            reservation,
            verifier,
            isCurrent: () => current,
            catalogue: makeCatalogue(),
            async resolve() {
              return [];
            },
          });

          const profile = await prepareEgressProfile([egress.seatbeltRule]);

          // Revoke admission authority after preview/open but before bindScope.
          current = false;
          try {
            await assert.rejects(
              startOwnedDarwinIsolationProbe({
                gatePath,
                gateIdentity,
                gatePeerVerifier: verifier,
                workingDirectory: workDir,
                fixtureRoot: root,
                executable: probeBin,
                executableIdentity: probeIdentity,
                profilePath: profile.path,
                profileSha256: profile.sha256,
                args: [
                  "connect-probe",
                  String(egress.port),
                  `${allowedHost}:${allowedPort}`,
                ],
                mode: { kind: "developer" },
                timeoutMs: 5000,
                signal: signal.signal,
                scopeServices: [egress],
                owner: {
                  reservation,
                  target,
                  workspace,
                  async registerScope() {},
                  async assertCurrent() {},
                },
              }).then(async (resolved) => {
                await resolved.dispose();

                return resolved;
              }),
              /Cannot bind protected Darwin egress/u,
            );
          } finally {
            await egress.close();
          }
          assert.equal(egress.signal.aborted, true);
          assert.equal(allowedRequests, 0);
        },
      );

      // 3. Permitted vs denied endpoints, HTTP 302 redirect authorization, DNS re-check, and child inherited limits.
      await t.test(
        "IT-ISO-07 permitted endpoint succeeds while denied endpoint, HTTP 302 redirect, and private DNS rebind are refused",
        async () => {
          const { reservation, intent, target } = buildOwnerAndReservation({
            workspacePath: workspace.realPath,
            network: "allowlist",
            serviceIds: ["allowed-https"],
            destinationIds: ["public-dest"],
            hostKey: state.hostKey,
            storeId: state.storeId,
            bootId: state.bootId,
          });
          const signal = new AbortController();
          const resolveCalls: string[] = [];
          const dnsSequence: (readonly string[])[] = [
            ["8.8.8.8", "169.254.169.254"],
            ["127.0.0.1"],
            ["10.0.0.5"],
          ];
          const egress = await openDarwinOwnedEgress({
            owner: { executionId: reservation.executionId, intent },
            ownerSignal: signal.signal,
            reservation,
            verifier,
            isCurrent: () => !signal.signal.aborted,
            catalogue: makeCatalogue(),
            async resolve(host) {
              resolveCalls.push(host);

              return dnsSequence.shift() ?? ["192.168.1.1"];
            },
          });

          const profile = await prepareEgressProfile([egress.seatbeltRule], {
            includeNode: true,
          });
          let probe:
            | Awaited<ReturnType<typeof startOwnedDarwinIsolationProbe>>
            | undefined;

          try {
            probe = await startOwnedDarwinIsolationProbe({
              gatePath,
              gateIdentity,
              gatePeerVerifier: verifier,
              workingDirectory: workDir,
              fixtureRoot: root,
              executable: realNode,
              executableIdentity: nodeIdentity,
              profilePath: profile.path,
              profileSha256: profile.sha256,
              args: [
                matrixScriptPath,
                String(egress.port),
                String(allowedPort),
                String(deniedPort),
                certs.caPath,
                allowedHost,
                deniedHost,
              ],
              mode: { kind: "developer" },
              timeoutMs: 12_000,
              signal: signal.signal,
              scopeServices: [egress],
              owner: {
                reservation,
                target,
                workspace,
                async registerScope() {},
                async assertCurrent() {},
              },
            });

            const result = await probe.waitForRetirement(0);

            assert.equal(
              result.stdout.trim(),
              "matrix-ok",
              `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
            );

            assert.equal(allowedRequests, 5);
            assert.equal(deniedConnections, 0);
            assert.equal(deniedRequests, 0);
            assert.deepEqual(resolveCalls, [
              "api.vendor.example",
              "api.vendor.example",
              "api.vendor.example",
            ]);
            assert.ok(egress.refusals() >= 6);
            assert.deepEqual(egress.counts(), [
              { kind: "service", destinationId: "allowed-https", count: 5 },
            ]);
          } finally {
            await probe?.dispose();
            await egress.close();
          }
        },
      );

      // 4. Mid-stream revocation closes active tunnel & upstream socket while child stays alive.
      await t.test(
        "IT-ISO-07 mid-stream revocation closes active CONNECT tunnel and rejects new connects while child lives",
        async () => {
          const { reservation, intent, target } = buildOwnerAndReservation({
            workspacePath: workspace.realPath,
            network: "allowlist",
            serviceIds: ["stream-svc"],
            hostKey: state.hostKey,
            storeId: state.storeId,
            bootId: state.bootId,
          });
          const signal = new AbortController();
          const egress = await openDarwinOwnedEgress({
            owner: { executionId: reservation.executionId, intent },
            ownerSignal: signal.signal,
            reservation,
            verifier,
            isCurrent: () => !signal.signal.aborted,
            catalogue: makeCatalogue(),
            async resolve() {
              return [];
            },
          });
          const profile = await prepareEgressProfile([egress.seatbeltRule]);
          let probe:
            | Awaited<ReturnType<typeof startOwnedDarwinIsolationProbe>>
            | undefined;

          try {
            probe = await startOwnedDarwinIsolationProbe({
              gatePath,
              gateIdentity,
              gatePeerVerifier: verifier,
              workingDirectory: workDir,
              fixtureRoot: root,
              executable: probeBin,
              executableIdentity: probeIdentity,
              profilePath: profile.path,
              profileSha256: profile.sha256,
              args: [
                "stream",
                String(egress.port),
                `stream.maister.invalid:${streamPort}`,
              ],
              mode: { kind: "developer" },
              timeoutMs: 10_000,
              signal: signal.signal,
              scopeServices: [egress],
              owner: {
                reservation,
                target,
                workspace,
                async registerScope() {},
                async assertCurrent() {},
              },
            });

            await probe.waitForOutput(/^stream-open$/m);
            await streamOpened;
            assert.ok(streamServerSocket && !streamServerSocket.destroyed);
            assert.equal(streamSockets.size, 1);

            const upstreamClosed = once(streamServerSocket, "close", {
              signal: AbortSignal.timeout(2_000),
            });

            // Mid-session revocation while child is alive and stream is open.
            egress.revoke();
            await upstreamClosed;
            assert.equal(streamSockets.size, 0);
            assert.equal(egress.signal.aborted, true);

            await probe.waitForOutput(/^tunnel-closed=0$/m);
            await probe.waitForOutput(/^post-revoke=[1-9][0-9]*$/m);

            probe.io.write("x");
            const retired = await probe.waitForRetirement(0);

            assert.equal(retired.retired, true);
          } finally {
            await probe?.dispose();
            await egress.close();
          }
        },
      );

      // 5. Between-turn revocation, child inherited limits, and HostState scope retirement.
      await t.test(
        "IT-ISO-07 between-turn revocation retires old scope, enforces destination re-check on next turn, and inherits limits",
        async () => {
          const stamp = new Date().toISOString();
          const turn1 = buildOwnerAndReservation({
            workspacePath: workspace.realPath,
            network: "allowlist",
            serviceIds: ["allowed-https"],
            hostKey: state.hostKey,
            storeId: state.storeId,
            bootId: state.bootId,
            epoch: 1,
          });
          const owner1 = turn1.owner;
          const wsHandle = turn1.reservation.workspace!.handle;

          state.setFence(owner1.runId, owner1.assignmentId, 1);
          state.insertWorkspace({
            id: wsHandle,
            runId: owner1.runId,
            projectSlug: "egress-fixture",
            kind: "directory",
            path: workspace.path,
            realPath: workspace.realPath,
            runDir: workspace.realPath,
            repoPath: null,
            adoptedAt: stamp,
            releasedAt: null,
            contextMounts: null,
          });
          state.putReceipt(
            {
              commandId: owner1.commandId,
              runId: owner1.runId,
              assignmentId: owner1.assignmentId,
              epoch: 1,
              kind: "session.create",
              requestDigest: turn1.reservation.requestDigest,
              hostSessionId: null,
              hostKey: state.hostKey,
              eventId: null,
              phase: "accepted",
              httpStatus: 202,
              body: {},
              receivedAt: stamp,
              completedAt: null,
            },
            { kind: "producer", outputBindingCount: 0 },
            turn1.reservation,
          );

          const scope1Ctrl = new AbortController();
          const egress1 = await openDarwinOwnedEgress({
            owner: {
              executionId: turn1.reservation.executionId,
              intent: turn1.intent,
            },
            ownerSignal: scope1Ctrl.signal,
            reservation: turn1.reservation,
            verifier,
            isCurrent: () => (state.getFence(owner1.runId)?.epoch ?? 0) === 1,
            catalogue: makeCatalogue(),
            async resolve() {
              return [];
            },
          });
          const profile1 = await prepareEgressProfile([egress1.seatbeltRule]);
          const durable1 = createDurableDarwinScopeOwner(state, {
            reservation: turn1.reservation,
            workspace,
            hostSessionId: randomUUID(),
            async assertCurrent() {
              assert.equal(state.getFence(owner1.runId)?.epoch, 1);
            },
          });

          let probe1:
            | Awaited<ReturnType<typeof startOwnedDarwinIsolationProbe>>
            | undefined;
          let scope1Key: string | undefined;

          try {
            probe1 = await startOwnedDarwinIsolationProbe({
              gatePath,
              gateIdentity,
              gatePeerVerifier: verifier,
              workingDirectory: workDir,
              fixtureRoot: root,
              executable: probeBin,
              executableIdentity: probeIdentity,
              profilePath: profile1.path,
              profileSha256: profile1.sha256,
              args: [
                "child-limits",
                String(allowedPort),
                String(egress1.port),
                `${allowedHost}:${allowedPort}`,
              ],
              mode: { kind: "developer" },
              timeoutMs: 8_000,
              signal: scope1Ctrl.signal,
              scopeServices: [egress1],
              owner: durable1,
            });
            scope1Key = probe1.registration?.registration.witness.scopeKey;
            assert.ok(scope1Key);
            const retired1 = await probe1.waitForRetirement(0);

            assert.match(retired1.stdout, /^child-limits-ok=[0-9]+:0$/mu);
          } finally {
            await probe1?.dispose();
            await egress1.close();
          }

          assert.equal(
            state.isolation.get(turn1.reservation.executionId)?.phase,
            "retired",
          );
          assert.equal(
            state.isolation.get(turn1.reservation.executionId)?.retirement_kind,
            "scope_empty",
          );
          assert.equal(egress1.signal.aborted, true);
          assert.equal(allowedSockets.size, 0);

          // Revoke Turn 1 destination between corrective turns (bump epoch, switch to stream-svc only).
          state.setFence(owner1.runId, owner1.assignmentId, 2);
          const turn2 = buildOwnerAndReservation({
            workspacePath: workspace.realPath,
            network: "allowlist",
            serviceIds: ["stream-svc"],
            hostKey: state.hostKey,
            storeId: state.storeId,
            bootId: state.bootId,
            epoch: 2,
          });
          const turn2Owner = {
            ...turn2.owner,
            runId: owner1.runId,
            assignmentId: owner1.assignmentId,
          };
          const turn2Reservation: IsolationReservation = {
            ...turn2.reservation,
            owner: turn2Owner,
            workspace: turn1.reservation.workspace,
            physical: turn1.reservation.physical,
          };
          const turn2Intent = parseIsolationIntent({
            ...turn2.intent,
            owner: {
              ...turn2.intent.owner,
              runId: owner1.runId,
              assignmentId: owner1.assignmentId,
            },
          });

          state.putReceipt(
            {
              commandId: turn2Owner.commandId,
              runId: turn2Owner.runId,
              assignmentId: turn2Owner.assignmentId,
              epoch: 2,
              kind: "session.create",
              requestDigest: turn2Reservation.requestDigest,
              hostSessionId: null,
              hostKey: state.hostKey,
              eventId: null,
              phase: "accepted",
              httpStatus: 202,
              body: {},
              receivedAt: new Date().toISOString(),
              completedAt: null,
            },
            { kind: "producer", outputBindingCount: 0 },
            turn2Reservation,
          );

          const scope2Ctrl = new AbortController();
          const egress2 = await openDarwinOwnedEgress({
            owner: {
              executionId: turn2Reservation.executionId,
              intent: turn2Intent,
            },
            ownerSignal: scope2Ctrl.signal,
            reservation: turn2Reservation,
            verifier,
            isCurrent: () => (state.getFence(owner1.runId)?.epoch ?? 0) === 2,
            catalogue: makeCatalogue(),
            async resolve() {
              return [];
            },
          });
          const profile2 = await prepareEgressProfile([egress2.seatbeltRule]);
          const durable2 = createDurableDarwinScopeOwner(state, {
            reservation: turn2Reservation,
            workspace,
            hostSessionId: randomUUID(),
            async assertCurrent() {
              assert.equal(state.getFence(owner1.runId)?.epoch, 2);
            },
          });
          let probe2:
            | Awaited<ReturnType<typeof startOwnedDarwinIsolationProbe>>
            | undefined;

          try {
            probe2 = await startOwnedDarwinIsolationProbe({
              gatePath,
              gateIdentity,
              gatePeerVerifier: verifier,
              workingDirectory: workDir,
              fixtureRoot: root,
              executable: probeBin,
              executableIdentity: probeIdentity,
              profilePath: profile2.path,
              profileSha256: profile2.sha256,
              args: [
                "connect-probe",
                String(egress2.port),
                `${allowedHost}:${allowedPort}`,
              ],
              mode: { kind: "developer" },
              timeoutMs: 8_000,
              signal: scope2Ctrl.signal,
              scopeServices: [egress2],
              owner: durable2,
            });
            const scope2Key =
              probe2.registration?.registration.witness.scopeKey;

            assert.ok(scope2Key);
            assert.notEqual(scope2Key, scope1Key);
            const retired2 = await probe2.waitForRetirement(0);

            assert.notEqual(
              retired2.stdout.trim(),
              "connect=0",
              "Old destination must be refused in Turn 2 after revocation",
            );
          } finally {
            await probe2?.dispose();
            await egress2.close();
          }

          assert.equal(
            state.isolation.get(turn2Reservation.executionId)?.retirement_kind,
            "scope_empty",
          );

          // Turn 3 with policy revoked to network=none refuses before launch.
          state.setFence(owner1.runId, owner1.assignmentId, 3);
          const turn3 = buildOwnerAndReservation({
            workspacePath: workspace.realPath,
            network: "none",
            hostKey: state.hostKey,
            storeId: state.storeId,
            bootId: state.bootId,
            epoch: 3,
          });

          await assert.rejects(
            openDarwinOwnedEgress({
              owner: {
                executionId: turn3.reservation.executionId,
                intent: turn3.intent,
              },
              ownerSignal: new AbortController().signal,
              reservation: turn3.reservation,
              verifier,
              isCurrent: () => true,
              catalogue: makeCatalogue(),
              async resolve() {
                return [];
              },
            }),
            {
              code: "PRECONDITION",
              details: {
                reason: "isolation_unavailable",
                field: "egress_owner",
              },
            },
          );
        },
      );
    } finally {
      state.close();
      for (const s of [...allowedSockets, ...deniedSockets, ...streamSockets])
        s.destroy();
      await Promise.all([
        new Promise<void>((r) => allowedServer.close(() => r())),
        new Promise<void>((r) => deniedServer.close(() => r())),
        new Promise<void>((r) => streamServer.close(() => r())),
      ]);
      await rm(root, { recursive: true, force: true });
    }
  },
);
