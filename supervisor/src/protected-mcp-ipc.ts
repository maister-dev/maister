import type { Socket } from "node:net";
import type { ProtectedMcpBridgeInput } from "./protected-mcp-bridge";

import { once } from "node:events";
import { createServer } from "node:net";
import { isAbsolute } from "node:path";

import { runProtectedMcpBridge } from "./protected-mcp-bridge";

type ProtectedMcpIpcInput = Omit<ProtectedMcpBridgeInput, "peer"> &
  Readonly<{
    /** Unique endpoint inside a trusted host-owned directory. */
    path: string;
    /** Attest the kernel peer to the same verified scope used by isOwnerCurrent. */
    provePeer: (socket: Socket, signal: AbortSignal) => Promise<boolean>;
  }>;

const maximumPendingProofs = 8;
const proofTimeoutMs = 1000;

/** Accept one independently attested workload peer on a dedicated local endpoint. */
export async function listenProtectedMcpIpc(
  input: ProtectedMcpIpcInput,
): Promise<Readonly<{ finished: Promise<void> }>> {
  const { ownerSignal, facade } = input;
  const deadline = performance.now() + input.leaseMs;
  const attempts = new Set<Socket>();
  const listener = createServer({ pauseOnConnect: true });
  const pending = new AbortController();
  let accepted = false;
  let activeProofs = 0;
  let fail: (error: Error) => void = () => {};
  let finish: () => void = () => {};
  const finished = new Promise<void>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });

  // The listener can retire between bind and the caller observing finished.
  void finished.catch(() => {});

  function remaining(): number {
    return Math.floor(
      Math.min(input.expiresAtMs - Date.now(), deadline - performance.now()),
    );
  }

  function assertCurrent(): void {
    if (ownerSignal.aborted || !input.isOwnerCurrent())
      throw new Error("Protected MCP IPC owner is no longer current");
    if (!(remaining() > 0)) throw new Error("Protected MCP IPC lease expired");
  }

  function closeListener(): void {
    pending.abort();
    listener.close();
    for (const socket of attempts) socket.destroy();
    attempts.clear();
    ownerSignal.removeEventListener("abort", stop);
    clearInterval(watcher);
  }

  async function retireListener(error: Error): Promise<void> {
    if (pending.signal.aborted) return;
    closeListener();
    try {
      await facade.retire();
      fail(error);
    } catch (retirementError) {
      fail(
        new Error("Protected MCP IPC retirement failed", {
          cause: retirementError,
        }),
      );
    }
  }

  function stop(): void {
    void retireListener(new Error("Protected MCP IPC owner stopped"));
  }

  async function processPeer(socket: Socket): Promise<void> {
    const signal = AbortSignal.any([
      pending.signal,
      AbortSignal.timeout(proofTimeoutMs),
    ]);

    let claimed = false;

    activeProofs += 1;

    function rejectPeer(): void {
      attempts.delete(socket);
      socket.destroy();
    }
    signal.addEventListener("abort", rejectPeer, { once: true });
    try {
      assertCurrent();
      if (
        !(await input.provePeer(socket, signal)) ||
        signal.aborted ||
        socket.destroyed ||
        accepted
      )
        return;
      assertCurrent();
      accepted = true;
      claimed = true;
      attempts.delete(socket);
      signal.removeEventListener("abort", rejectPeer);
      closeListener();
      await runProtectedMcpBridge({
        ...input,
        peer: socket,
        leaseMs: remaining(),
      });
      finish();
    } catch (error) {
      if (claimed)
        fail(
          error instanceof Error
            ? error
            : new Error("Protected MCP IPC failed", { cause: error }),
        );
    } finally {
      activeProofs -= 1;
      signal.removeEventListener("abort", rejectPeer);
      rejectPeer();
    }
  }

  listener.on("connection", (socket) => {
    socket.on("error", () => socket.destroy());
    if (pending.signal.aborted || activeProofs >= maximumPendingProofs) {
      socket.destroy();

      return;
    }
    attempts.add(socket);
    void processPeer(socket);
  });
  listener.on("error", (error) => void retireListener(error));
  const watcher = setInterval(() => {
    try {
      assertCurrent();
    } catch (error) {
      void retireListener(
        error instanceof Error
          ? error
          : new Error("Protected MCP IPC owner check failed", { cause: error }),
      );
    }
  }, 100);

  ownerSignal.addEventListener("abort", stop, { once: true });
  try {
    if (!isAbsolute(input.path) || input.path.includes("\0"))
      throw new Error("Invalid protected MCP IPC path");
    assertCurrent();
    const listening = once(listener, "listening", { signal: pending.signal });

    listener.listen(input.path);
    await listening;
    assertCurrent();

    return { finished };
  } catch (error) {
    await retireListener(
      error instanceof Error
        ? error
        : new Error("Protected MCP IPC startup failed", { cause: error }),
    );
    await finished;
    throw error;
  }
}
