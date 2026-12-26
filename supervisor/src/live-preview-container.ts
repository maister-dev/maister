import type { LivePreviewContainer, LivePreviewProfile } from "../../runtime/live-preview-profile";

import { type ChildProcess, execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { constants } from "node:fs";
import { chmod, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

import { z } from "zod";

import {
  isLivePreviewPath,
  LIVE_PREVIEW_LABEL,
  LIVE_PREVIEW_MAX_DURATION_MS,
  LIVE_PREVIEW_MAX_RESPONSE_BYTES,
} from "../../runtime/live-preview-profile";
import { SupervisorError } from "./types";

const execute = promisify(execFile);
const MAX_RELAYS = 32;
let relaySlots = 0;
const inspectedContainer = z.tuple([z.object({
  Id: z.string().regex(/^[a-f0-9]{64}$/u),
  Config: z.object({ Labels: z.record(z.string(), z.string()) }),
  State: z.object({ Running: z.boolean(), Status: z.string() }),
})]);
const servicePortLabel = `${LIVE_PREVIEW_LABEL}.port`;
const expiryLabel = `${LIVE_PREVIEW_LABEL}.expires`;
const relayProgram = [
  'const {connect}=require("node:net");',
  'const upstream=connect({host:"127.0.0.1",port:Number(process.argv[1])});',
  'upstream.on("error",()=>{process.exitCode=1;process.stdin.destroy();process.stdout.destroy();});',
  'upstream.on("close",()=>{process.stdin.destroy();process.stdout.destroy();});',
  'process.stdout.on("error",()=>upstream.destroy());',
  'process.stdout.on("close",()=>upstream.destroy());',
  'process.stdin.pipe(upstream);upstream.pipe(process.stdout);',
].join("");
const closed = (leaseId: string, containerId: string): LivePreviewContainer => ({
  leaseId, containerId, state: "stopped",
});

function serviceError(message: string, cause?: unknown): SupervisorError {
  return new SupervisorError("PRECONDITION", message, { cause, details: { reason: "runtime_storage_unavailable" } });
}

async function docker(args: readonly string[], signal?: AbortSignal) {
  try {
    return await execute("docker", [...args], { timeout: 30_000, maxBuffer: 160 * 1024, signal, encoding: "utf8" });
  } catch {
    signal?.throwIfAborted();
    throw serviceError(`Live preview Docker operation failed (${args[0]})`);
  }
}

function nameOf(id: string) {
  return `maister-preview-${id}`;
}

async function inspect(leaseId: string, containerId?: string, signal?: AbortSignal) {
  const listed = await docker(["container", "ls", "-a", "--no-trunc", "--format", "{{.ID}}",
    "--filter", `name=^${nameOf(leaseId)}$`], signal);
  const ids = listed.stdout.trim().split("\n").filter(Boolean);
  if (ids.length === 0) return null;
  if (ids.length !== 1 || !/^[a-f0-9]{64}$/u.test(ids[0]) || (containerId && containerId !== ids[0]))
    throw serviceError("Live preview process incarnation is ambiguous");
  const result = await docker(["container", "inspect", ids[0]], signal);
  const [container] = inspectedContainer.parse(JSON.parse(result.stdout));
  if (container.Config.Labels[LIVE_PREVIEW_LABEL] !== leaseId || container.Id !== ids[0])
    throw serviceError("Live preview lease does not own its registered container");
  return container;
}

async function createPrivateRelaySocketPath(): Promise<{ relayDir: string; socketPath: string }> {
  const maxPathBytes = process.platform === "linux" ? 107 : 103;
  const candidateBase = tmpdir();
  const base = Buffer.byteLength(join(candidateBase, "maister-preview-relay-XXXXXX", "relay.sock")) <= maxPathBytes
    ? candidateBase
    : "/tmp";
  const relayDir = await mkdtemp(join(base, "maister-preview-relay-"));
  try {
    await chmod(relayDir, 0o700);
    const socketPath = join(relayDir, "relay.sock");
    if (Buffer.byteLength(socketPath) > maxPathBytes)
      throw serviceError("Live preview relay socket path exceeds platform limit");
    return { relayDir, socketPath };
  } catch (error) {
    await rm(relayDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

export async function openLivePreviewRelay(leaseId: string, containerId: string, port: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const container = await inspect(leaseId, containerId, signal);
  if (!container?.State.Running || container.Config.Labels[servicePortLabel] !== String(port))
    throw serviceError("Live preview service registration is unavailable");
  const label = container.Config.Labels[expiryLabel];
  const expiresAt = Number(label);
  const remaining = expiresAt - Date.now();
  if (!Number.isSafeInteger(expiresAt) || String(expiresAt) !== label ||
      remaining <= 0 || remaining > LIVE_PREVIEW_MAX_DURATION_MS)
    throw serviceError("Live preview lease expired or invalid");
  if (relaySlots >= MAX_RELAYS) throw serviceError("Live preview relay connections are at capacity");
  relaySlots++;
  let relayDir: string | undefined;
  let released = false;
  const sockets = new Set<Socket>();
  const children = new Set<ChildProcess>();
  const listener = createServer({ pauseOnConnect: true }, (socket) => {
    if (released || Date.now() >= expiresAt || sockets.size !== 0) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    listener.close();
    const child = spawn("docker", ["exec", "-i", "--user", "65532:65532", container.Id,
      "/usr/bin/node", "-e", relayProgram, String(port)], { stdio: ["pipe", "pipe", "ignore"] });
    children.add(child);
    const killChild = () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    };
    child.on("error", () => {
      children.delete(child);
      socket.destroy();
    });
    child.once("close", () => {
      children.delete(child);
      socket.end();
    });
    child.stdin.on("error", () => socket.destroy());
    socket.on("error", killChild);
    socket.once("close", () => {
      sockets.delete(socket);
      killChild();
    });
    socket.pipe(child.stdin);
    child.stdout.pipe(socket);
  });
  const cleanupDir = () => {
    if (!relayDir) return;
    const dir = relayDir;
    relayDir = undefined;
    void rm(dir, { recursive: true, force: true }).catch(() => {});
  };
  const close = () => {
    if (released) return;
    released = true;
    clearTimeout(timer);
    signal?.removeEventListener("abort", close);
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    for (const socket of sockets) socket.destroy();
    const wasListening = listener.listening;
    listener.close(cleanupDir);
    if (!wasListening) cleanupDir();
    relaySlots--;
  };
  // Docker cleanup can lag behind expiry. Bound both idle listeners and live streams.
  const timer = setTimeout(close, remaining).unref();
  try {
    const privateSocket = await createPrivateRelaySocketPath();
    relayDir = privateSocket.relayDir;
    if (released || Date.now() >= expiresAt) throw serviceError("Live preview lease expired");
    signal?.throwIfAborted();
    listener.listen({ path: privateSocket.socketPath });
    await once(listener, "listening", { signal });
    await chmod(privateSocket.socketPath, 0o600);
    if (released || Date.now() >= expiresAt) throw serviceError("Live preview lease expired");
    const address = listener.address();
    if (address !== privateSocket.socketPath) throw serviceError("Live preview relay could not listen");
    signal?.addEventListener("abort", close, { once: true });
    signal?.throwIfAborted();
    return { socketPath: privateSocket.socketPath, close };
  } catch (error) {
    close();
    throw error;
  }
}

function previewDecoder(encoding: string | undefined): Transform | undefined {
  switch (encoding?.trim().toLowerCase()) {
    case undefined:
    case "identity": return undefined;
    case "x-gzip":
    case "gzip": return createGunzip();
    case "deflate": return createInflate();
    case "br": return createBrotliDecompress();
    default: throw serviceError("Unsupported live preview response encoding");
  }
}

// The Web relay carries decoded bytes and no Content-Encoding. Bound both
// sides of the decoder, including responses that omit Content-Length.
async function readPreviewBody(
  response: IncomingMessage,
  signal: AbortSignal,
  limit: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const overBudget = () => serviceError("Live preview response exceeded its budget");
  const chunks: Buffer[] = [];
  let decoded = 0;
  const sink = new Writable({
    write(chunk: Buffer, _encoding, done) {
      decoded += chunk.byteLength;
      if (decoded > limit) return done(overBudget());
      chunks.push(chunk);
      done();
    },
  });

  try {
    const decoder = previewDecoder(response.headers["content-encoding"]);

    if (decoder) {
      let received = 0;
      const wireLimit = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          received += chunk.byteLength;
          if (received > limit) return done(overBudget());
          done(null, chunk);
        },
      });

      await pipeline(response, wireLimit, decoder, sink, { signal });
    } else {
      await pipeline(response, sink, { signal });
    }
  } catch (error) {
    response.destroy();
    signal.throwIfAborted();
    if (error instanceof SupervisorError) throw error;
    throw serviceError(response.complete
      ? "Live preview response could not be decoded"
      : "Live preview response ended prematurely", error);
  }
  return new Uint8Array(Buffer.concat(chunks, decoded));
}

export function requestUnixHttp(input: {
  socketPath: string;
  path: string;
  method: string;
  headers?: Headers;
  body?: Uint8Array<ArrayBuffer>;
  headersOnly?: boolean;
  maxResponseBytes?: number;
  signal: AbortSignal;
}): Promise<{ status: number; headers: Headers; body: Uint8Array<ArrayBuffer> }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finishError = (error: unknown) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const headers: Record<string, string> = {};
    input.headers?.forEach((value, key) => {
      headers[key] = value;
    });
    if (input.body !== undefined && !("content-length" in headers)) {
      headers["content-length"] = String(input.body.byteLength);
    }
    const target = new URL(input.path, "http://localhost");
    const req = httpRequest(
      {
        agent: false,
        socketPath: input.socketPath,
        path: target.pathname + target.search,
        method: input.method,
        headers,
        signal: input.signal,
      },
      (res) => {
        const responseHeaders = new Headers();
        for (const name of ["content-type", "location"]) {
          const value = res.headers[name];
          if (typeof value === "string") responseHeaders.set(name, value);
          else if (Array.isArray(value) && value.length > 0) responseHeaders.set(name, value.join(", "));
        }
        const status = res.statusCode ?? 500;
        if (input.headersOnly || input.method === "HEAD" || [204, 205, 304].includes(status)) {
          settled = true;
          res.on("error", () => {});
          res.destroy();
          req.destroy();
          resolve({ status, headers: responseHeaders, body: new Uint8Array(0) });
          return;
        }
        void readPreviewBody(res, input.signal, input.maxResponseBytes ?? LIVE_PREVIEW_MAX_RESPONSE_BYTES).then((body) => {
          if (settled) return;
          settled = true;
          resolve({ status, headers: responseHeaders, body });
        }, finishError);
      },
    );
    req.on("error", finishError);
    if (input.body !== undefined) req.end(input.body);
    else req.end();
  });
}

export async function livePreviewExecutorReady(): Promise<boolean> {
  if (process.env.MAISTER_LIVE_PREVIEW_DOCKER_NETWORK !== "none") return false;
  const response = await docker(["network", "inspect", "--format", "{{.Driver}}", "none"]);
  return response.stdout.trim() === "null";
}

export async function retireDueLivePreviewContainers(
  retire: (leaseId: string, containerId: string, expiresAt: number) => Promise<boolean>,
): Promise<number> {
  if (!process.env.MAISTER_LIVE_PREVIEW_DOCKER_NETWORK) return 0;
  const result = await docker(["container", "ls", "-a", "--no-trunc", "--filter", `label=${LIVE_PREVIEW_LABEL}`,
    "--format", `{{.ID}} {{.Label "${LIVE_PREVIEW_LABEL}"}} {{.Label "${LIVE_PREVIEW_LABEL}.expires"}}`]);
  let retired = 0;
  for (const line of result.stdout.split("\n")) {
    const [containerId, leaseId, expiry] = line.trim().split(" ");
    if (!/^[a-f0-9]{64}$/u.test(containerId ?? "") || !/^[a-f0-9-]{36}$/u.test(leaseId ?? "") ||
        !/^\d{13}$/u.test(expiry ?? "")) continue;
    if (await retire(leaseId, containerId, Number(expiry))) retired++;
  }
  return retired;
}

export function isLivePreviewStatReadableByContainer(
  info: Readonly<{
    isDirectory: () => boolean;
    uid: number;
    gid: number;
    mode: number;
  }>,
): boolean {
  const dir = info.isDirectory();
  if (info.uid === 65532) {
    const need = dir ? 0o500 : 0o400;
    return (info.mode & need) === need;
  }
  if (info.gid === 65532) {
    const need = dir ? 0o050 : 0o040;
    return (info.mode & need) === need;
  }
  const worldNeed = dir ? 0o005 : 0o004;
  return (info.mode & worldNeed) === worldNeed;
}

export async function startLivePreviewContainer(input: {
  leaseId: string; worktree: string; profile: LivePreviewProfile; expiresAt: number; signal: AbortSignal;
  authorizeStart: () => Promise<void>;
}): Promise<LivePreviewContainer> {
  const { leaseId, profile, worktree, expiresAt, signal, authorizeStart } = input;
  if (!await livePreviewExecutorReady()) throw serviceError("Live preview requires Docker network isolation");
  if (worktree.includes(",") || expiresAt <= Date.now()) throw serviceError("Live preview workspace or lease is invalid");
  if (process.platform === "linux") {
    let handle;
    try {
      handle = await open(
        worktree,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      const info = await handle.stat();
      if (!info.isDirectory() || !isLivePreviewStatReadableByContainer(info)) {
        throw serviceError("Live preview workspace is not readable by the preview container user");
      }
    } catch (error) {
      if (error instanceof SupervisorError) throw error;
      throw serviceError("Live preview workspace is not readable by the preview container user");
    } finally {
      if (handle) await handle.close().catch(() => {});
    }
  }
  let container = await inspect(leaseId, undefined, signal);
  if (!container) {
    await authorizeStart();
    const directory = await mkdtemp(join(tmpdir(), "maister-preview-env-"));
    const file = join(directory, "environment");
    try {
      await writeFile(file, Object.entries({
        ...profile.environment, PORT: String(profile.port), HOST: "127.0.0.1",
      }).map(([key, value]) => `${key}=${value}`).join("\n") + "\n", { mode: 0o600, flag: "wx" });
      // A delayed create after timeout or supervisor exit cannot launch code.
      // The separately issued start always addresses an already-known container ID.
      await docker([
        "create", "--pull=never", "--name", nameOf(leaseId),
        "--label", `${LIVE_PREVIEW_LABEL}=${leaseId}`, "--label", `${expiryLabel}=${expiresAt}`,
        "--label", `${servicePortLabel}=${profile.port}`,
        "--network", "none",
        "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
        "--cpus", String(profile.cpuMillis / 1000), "--memory", `${profile.memoryMiB}m`,
        "--memory-swap", `${profile.memoryMiB}m`, "--pids-limit", String(profile.processes),
        "--log-opt", "max-size=1m", "--log-opt", "max-file=1",
        "--read-only", "--tmpfs", "/tmp:rw,noexec,nosuid,size=64m", "--user", "65532:65532",
        "--mount", `type=bind,source=${worktree},target=/workspace,readonly`, "--workdir", "/workspace",
        "--env-file", file, "--entrypoint", profile.executable, profile.image, ...profile.args,
      ]);
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
    container = await inspect(leaseId, undefined, signal);
  }
  if (container?.State.Status === "created") {
    await authorizeStart();
    await docker(["start", container.Id]);
    container = await inspect(leaseId, container.Id, signal);
  }
  if (!container || !container.State.Running) throw serviceError("Live preview process exited before readiness");
  const deadline = Math.min(Date.now() + 15_000, expiresAt);
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    const probe = AbortSignal.any([signal, AbortSignal.timeout(1800)]);
    try {
      const relay = await openLivePreviewRelay(leaseId, container.Id, profile.port, probe);
      try {
        const response = await requestUnixHttp({
          socketPath: relay.socketPath,
          path: profile.readinessPath,
          method: "GET",
          headersOnly: true,
          signal: probe,
        });
        if (response.status >= 200 && response.status < 300) return { leaseId, containerId: container.Id, state: "ready" };
      } finally {
        relay.close();
      }
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof SupervisorError) throw error;
    }
    await delay(150, undefined, { signal });
  }
  throw serviceError("Live preview readiness deadline expired");
}

export async function stopLivePreviewContainer(leaseId: string, containerId?: string): Promise<LivePreviewContainer> {
  const container = await inspect(leaseId, containerId);
  if (!container) return closed(leaseId, containerId ?? "");
  await docker(["container", "rm", "--force", container.Id]);
  if (await inspect(leaseId, container.Id)) throw serviceError("Live preview process retirement is unconfirmed");
  return closed(leaseId, container.Id);
}

export async function readLivePreviewContainerLogs(leaseId: string, containerId?: string): Promise<string> {
  const container = await inspect(leaseId, containerId);
  if (!container) throw serviceError("Live preview logs are unavailable");
  const result = await docker(["container", "logs", "--tail", "100", container.Id]);
  return (result.stdout + result.stderr).slice(-32000);
}

export async function livePreviewHttpResponse(input: {
  leaseId: string; containerId: string; port: number; path: string; method: string;
  headers: Headers; body?: Uint8Array<ArrayBuffer>; signal: AbortSignal;
}): Promise<Response> {
  if (!isLivePreviewPath(input.path)) throw serviceError("Invalid live preview route");
  const relay = await openLivePreviewRelay(input.leaseId, input.containerId, input.port, input.signal);
  try {
    const response = await requestUnixHttp({
      socketPath: relay.socketPath,
      path: input.path,
      method: input.method,
      headers: input.headers,
      body: input.body,
      maxResponseBytes: LIVE_PREVIEW_MAX_RESPONSE_BYTES,
      signal: AbortSignal.any([input.signal, AbortSignal.timeout(15_000)]),
    });
    const status = response.status;
    return new Response([204, 205, 304].includes(status) || input.method === "HEAD" ? null
      : response.body, { status, headers: response.headers });
  } finally {
    relay.close();
  }
}
