import type { Socket } from "node:net";
import type {
  HostEgressLease,
  HostEgressLeaseInput,
  HostEgressOwner,
} from "./host-egress-lease";

import { once } from "node:events";
import { chmod } from "node:fs/promises";
import { createServer } from "node:net";
import { isAbsolute } from "node:path";

import { createHostEgressLease } from "./host-egress-lease";
import { SupervisorError } from "./types";

export type HostEgressListenerInput = HostEgressLeaseInput &
  Readonly<{
    /** Bind the kernel-observed connection to the live, exactly matching native scope. */
    provePeer: (
      socket: Socket,
      owner: HostEgressOwner,
      signal: AbortSignal,
    ) => Promise<boolean>;
  }>;

type EgressListenerLifetime = Readonly<{
  signal: AbortSignal;
  counts: HostEgressLease["counts"];
  refusals: () => number;
  close: () => Promise<void>;
}>;

export type HostEgressListener = EgressListenerLifetime &
  Readonly<{ port: number }>;

export type HostUnixEgressListener = EgressListenerLifetime &
  Readonly<{ socketPath: string }>;

type ListenerAddress =
  Readonly<{ kind: "tcp" }> | Readonly<{ kind: "unix"; socketPath: string }>;

const loopback = "127.0.0.1";
const maxConnections = 32;
const maxHeaderBytes = 8192;
const handshakeTimeoutMs = 5000;
const terminator = "\r\n\r\n";

function unavailable(): SupervisorError {
  return new SupervisorError(
    "PRECONDITION",
    "The protected egress listener is unavailable",
    {
      details: { reason: "isolation_unavailable" },
    },
  );
}

function parseAuthority(header: Buffer): string {
  const [request, ...fields] = header.toString("latin1").split("\r\n");
  const match = /^CONNECT ([!-~]+) HTTP\/1\.1$/.exec(request ?? "");

  if (!match || fields.length > 16) throw unavailable();
  const authority = match[1]!;
  const seen = new Set<string>();

  for (const field of fields) {
    const parsed = /^([a-z-]+):[ \t]*([\x20-\x7e]+)$/i.exec(field);
    const name = parsed?.[1]?.toLowerCase();

    if (
      !name ||
      seen.has(name) ||
      !["host", "user-agent", "proxy-connection"].includes(name) ||
      (name === "host" && parsed?.[2] !== authority)
    )
      throw unavailable();
    seen.add(name);
  }

  if (!seen.has("host")) throw unavailable();

  return authority;
}

async function readAuthority(
  socket: Socket,
  signal: AbortSignal,
): Promise<string> {
  const header = Buffer.alloc(maxHeaderBytes);
  let length = 0;

  while (length < header.length) {
    signal.throwIfAborted();
    if (socket.readableEnded || socket.destroyed) throw unavailable();
    if (!socket.readableLength) await once(socket, "readable", { signal });
    const chunk: Buffer | null = socket.read(
      Math.min(socket.readableLength, header.length - length),
    );

    if (chunk === null) continue;
    chunk.copy(header, length);
    const end = header
      .subarray(0, length + chunk.length)
      .indexOf(terminator, Math.max(0, length - terminator.length + 1));

    if (end >= 0) {
      const consumed = end + terminator.length - length;

      if (consumed < chunk.length) socket.unshift(chunk.subarray(consumed));

      return parseAuthority(header.subarray(0, end));
    }
    length += chunk.length;
  }

  throw unavailable();
}

/** Open an internal TCP listener for exactly one execution. */
export async function openHostEgressListener(
  input: HostEgressListenerInput,
): Promise<HostEgressListener> {
  const listener = await openEgress(input, { kind: "tcp" });

  if (!("port" in listener)) throw unavailable();

  return listener;
}

/** The caller supplies a fresh pathname within its private native session directory. */
export async function openHostUnixEgressListener(
  input: HostEgressListenerInput,
  socketPath: string,
): Promise<HostUnixEgressListener> {
  // Reserve the terminating NUL in sockaddr_un.sun_path before attempting bind.
  const maxPathBytes = process.platform === "linux" ? 107 : 103;
  if (
    !isAbsolute(socketPath) ||
    socketPath.includes("\0") ||
    Buffer.byteLength(socketPath) > maxPathBytes
  )
    throw unavailable();
  const listener = await openEgress(input, { kind: "unix", socketPath });

  if (!("socketPath" in listener)) throw unavailable();

  return listener;
}

async function openEgress(
  input: HostEgressListenerInput,
  endpoint: ListenerAddress,
): Promise<HostEgressListener | HostUnixEgressListener> {
  const owner = structuredClone(input.owner);
  const catalogue = structuredClone(input.catalogue);
  const clients = new Set<Socket>();
  const server = createServer({ pauseOnConnect: true, allowHalfOpen: true });
  let lease: HostEgressLease | undefined;
  let closing: Promise<void> | undefined;
  let refusals = 0;
  let pendingProofs = 0;

  function close(): Promise<void> {
    if (closing) return closing;

    closing = new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (
          error &&
          !("code" in error && error.code === "ERR_SERVER_NOT_RUNNING")
        )
          reject(unavailable());
        else resolve();
      });
    });
    lease?.revoke();
    for (const socket of clients) socket.destroy();

    return closing;
  }

  function retire(): void {
    void close().catch(() => {
      // The caller can observe the redacted failure through close().
    });
  }

  async function provePeer(socket: Socket, signal: AbortSignal): Promise<void> {
    if (pendingProofs >= maxConnections) throw unavailable();
    pendingProofs++;
    try {
      if (
        (await input.provePeer(socket, structuredClone(owner), signal)) !== true
      )
        throw unavailable();
    } finally {
      pendingProofs--;
    }
  }

  async function handle(socket: Socket): Promise<void> {
    const connection = new AbortController();

    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      connection.abort();
      clients.delete(socket);
    });
    clients.add(socket);

    try {
      if (
        !lease ||
        (endpoint.kind === "tcp" &&
          (socket.remoteAddress !== loopback ||
            socket.localAddress !== loopback))
      )
        throw unavailable();
      const signal = AbortSignal.any([
        lease.signal,
        connection.signal,
        AbortSignal.timeout(handshakeTimeoutMs),
      ]);
      const abort = () => socket.destroy();

      signal.addEventListener("abort", abort, { once: true });
      try {
        lease.assertCurrent();
        signal.throwIfAborted();
        await provePeer(socket, signal);
        signal.throwIfAborted();
        lease.assertCurrent();
        const authority = await readAuthority(socket, signal);

        signal.throwIfAborted();
        await lease.connect({
          owner,
          authority,
          client: socket,
          accept() {
            signal.throwIfAborted();
            socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          },
        });
      } finally {
        signal.removeEventListener("abort", abort);
      }
    } catch {
      refusals = Math.min(Number.MAX_SAFE_INTEGER, refusals + 1);
      socket.destroy();
    }
  }

  server.maxConnections = maxConnections;
  server.on("connection", (socket) => {
    void handle(socket);
  });

  try {
    if (endpoint.kind === "tcp") server.listen(0, loopback);
    else server.listen({ path: endpoint.socketPath });
    await once(server, "listening");
    if (endpoint.kind === "unix") await chmod(endpoint.socketPath, 0o600);
    const address = server.address();
    const bound:
      | Pick<HostEgressListener, "port">
      | Pick<HostUnixEgressListener, "socketPath">
      | undefined =
      endpoint.kind === "tcp"
        ? address && typeof address !== "string" && address.address === loopback
          ? { port: address.port }
          : undefined
        : address === endpoint.socketPath
          ? { socketPath: endpoint.socketPath }
          : undefined;

    if (!bound) throw unavailable();

    lease = createHostEgressLease({
      ...input,
      owner,
      catalogue:
        "port" in bound
          ? {
              ...catalogue,
              reservedLocalPorts: [
                ...new Set([...catalogue.reservedLocalPorts, bound.port]),
              ],
            }
          : catalogue,
    });
    lease.signal.addEventListener("abort", retire, { once: true });
    server.on("error", retire);
    lease.assertCurrent();

    return Object.freeze({
      ...bound,
      signal: lease.signal,
      counts: lease.counts,
      refusals: () => refusals,
      close,
    });
  } catch {
    await close();
    throw unavailable();
  }
}
