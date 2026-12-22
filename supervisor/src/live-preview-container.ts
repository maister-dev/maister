import type { LivePreviewContainer, LivePreviewProfile } from "../../runtime/live-preview-profile";

import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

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
  'upstream.on("error",()=>{process.exitCode=1;process.stdin.destroy();});',
  'upstream.on("close",()=>process.stdin.destroy());',
  'process.stdin.pipe(upstream);upstream.pipe(process.stdout);',
].join("");
const closed = (leaseId: string, containerId: string): LivePreviewContainer => ({
  leaseId, containerId, state: "stopped",
});

function serviceError(message: string): SupervisorError {
  return new SupervisorError("PRECONDITION", message, { details: { reason: "runtime_storage_unavailable" } });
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
  let released = false;
  const sockets = new Set<import("node:net").Socket>();
  const listener = createServer((socket) => {
    if (released || Date.now() >= expiresAt || sockets.size !== 0) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    listener.close();
    const child = spawn("docker", ["exec", "-i", "--user", "65532:65532", container.Id,
      "/usr/bin/node", "-e", relayProgram, String(port)], { stdio: ["pipe", "pipe", "ignore"] });
    child.on("error", () => socket.destroy());
    child.once("close", () => socket.end());
    child.stdin.on("error", () => socket.destroy());
    socket.on("error", () => child.kill());
    socket.once("close", () => {
      sockets.delete(socket);
      child.kill();
    });
    socket.pipe(child.stdin);
    child.stdout.pipe(socket);
  });
  const close = () => {
    if (released) return;
    released = true;
    clearTimeout(timer);
    signal?.removeEventListener("abort", close);
    listener.close();
    for (const socket of sockets) socket.destroy();
    relaySlots--;
  };
  // Docker cleanup can lag behind expiry. Bound both idle listeners and live streams.
  const timer = setTimeout(close, remaining).unref();
  try {
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening", { signal });
    if (released || Date.now() >= expiresAt) throw serviceError("Live preview lease expired");
    const address = listener.address();
    if (typeof address !== "object" || !address) throw serviceError("Live preview relay could not listen");
    signal?.addEventListener("abort", close, { once: true });
    signal?.throwIfAborted();
    return { port: address.port, close };
  } catch (error) {
    close();
    throw error;
  }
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

export async function startLivePreviewContainer(input: {
  leaseId: string; worktree: string; profile: LivePreviewProfile; expiresAt: number; signal: AbortSignal;
  authorizeStart: () => Promise<void>;
}): Promise<LivePreviewContainer> {
  const { leaseId, profile, worktree, expiresAt, signal, authorizeStart } = input;
  if (!await livePreviewExecutorReady()) throw serviceError("Live preview requires Docker network isolation");
  if (worktree.includes(",") || expiresAt <= Date.now()) throw serviceError("Live preview workspace or lease is invalid");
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
        const response = await fetch(`http://127.0.0.1:${relay.port}${profile.readinessPath}`, {
          redirect: "manual", signal: probe,
        });
        await response.body?.cancel();
        if (response.ok) return { leaseId, containerId: container.Id, state: "ready" };
      } finally {
        relay.close();
      }
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof TypeError) && !(error instanceof DOMException)) throw error;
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
    const response = await fetch(`http://127.0.0.1:${relay.port}${input.path}`, {
      method: input.method, headers: input.headers, body: input.body, redirect: "manual",
      signal: AbortSignal.any([input.signal, AbortSignal.timeout(15_000)]),
    });
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    if (reader) try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        bytes += part.value.byteLength;
        if (bytes > LIVE_PREVIEW_MAX_RESPONSE_BYTES) throw serviceError("Live preview response exceeded its budget");
        chunks.push(part.value);
      }
    } finally {
      await reader.cancel();
    }
    const headers = new Headers();
    for (const name of ["content-type", "location"]) {
      const value = response.headers.get(name);
      if (value) headers.set(name, value);
    }
    const status = response.status;
    return new Response([204, 205, 304].includes(status) || input.method === "HEAD" ? null
      : new Uint8Array(Buffer.concat(chunks, bytes)), { status, headers });
  } finally {
    relay.close();
  }
}
