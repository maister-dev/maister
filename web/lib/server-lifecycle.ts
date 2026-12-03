import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { RuntimeObjectContentStream } from "@/lib/execution-host/contracts";
import type {
  ExecutionHostRead,
  ExecutionHostReadResult,
} from "../../runtime/execution-host-reads";

export const EXECUTION_HOST_WSS_PATH = "/api/execution-host/v1/channel";

export type ApplicationLifecycle = Readonly<{
  quiesce: () => void;
  drain: () => Promise<void>;
  upgradeExecutionHost?: (
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ) => Promise<void>;
  readExecutionHost?: (
    hostId: string,
    request: ExecutionHostRead,
  ) => Promise<ExecutionHostReadResult>;
  openExecutionHostObject?: (
    hostId: string,
    objectId: string,
    opts: { range?: { start: number; end?: number }; signal?: AbortSignal },
  ) => Promise<RuntimeObjectContentStream>;
  cancelExecutionHostPrompt?: (
    hostId: string,
    commandId: string,
  ) => Promise<{ cancelled: boolean }>;
  deleteExecutionHostSession?: (
    hostId: string,
    commandId: string,
  ) => Promise<{ outcome: "terminated" | "gone" }>;
  createExecutionHostSession?: (
    hostId: string,
    commandId: string,
  ) => Promise<{
    sessionId: string;
    pid: number;
    acpSessionId: string;
    steeringSupported?: boolean;
  }>;
  startExecutionHostPrompt?: (
    hostId: string,
    commandId: string,
  ) => Promise<{ state: "accepted"; commandId: string }>;
  deliverExecutionHostInput?: (
    hostId: string,
    commandId: string,
  ) => Promise<{ ok: true; replayed: boolean }>;
  prepareExecutionHostWorkspace?: (
    hostId: string,
    commandId: string,
  ) => Promise<void>;
  subscribeExecutionHostReceive?: (
    gatewayId: string,
    wake: () => void,
  ) => () => void;
}>;

// Next bundles instrumentation separately from the production server entrypoint.
// The shared process key retains callbacks bound to the actual runtime modules.
const KEY = Symbol.for("maister.application-lifecycle.v1");

type LifecycleGlobal = typeof globalThis & { [KEY]?: ApplicationLifecycle };
const READY_KEY = Symbol.for("maister.application-ready.v1");

type ReadyGlobal = typeof globalThis & {
  [READY_KEY]?: {
    resolve: (lifecycle: ApplicationLifecycle) => void;
    reject: (error: unknown) => void;
  };
};
const STOPPING_KEY = Symbol.for("maister.application-stopping.v1");

type StoppingGlobal = typeof globalThis & { [STOPPING_KEY]?: boolean };

export function quiesceApplication(): void {
  (globalThis as StoppingGlobal)[STOPPING_KEY] = true;
  applicationLifecycle()?.quiesce();
}

export function isApplicationStopping(): boolean {
  return (globalThis as StoppingGlobal)[STOPPING_KEY] === true;
}

export function registerApplicationLifecycle(
  lifecycle: ApplicationLifecycle,
): void {
  (globalThis as LifecycleGlobal)[KEY] = lifecycle;
  (globalThis as ReadyGlobal)[READY_KEY]?.resolve(lifecycle);
}

export function failApplicationStartup(error: unknown): void {
  (globalThis as ReadyGlobal)[READY_KEY]?.reject(error);
}

/** Next custom-server prepare starts instrumentation without awaiting its
 * completion. Admission waits for the actual application activation event. */
export function waitForApplicationLifecycle(
  timeoutMs: number,
): Promise<ApplicationLifecycle> {
  const current = applicationLifecycle();

  if (current) return Promise.resolve(current);
  let timer: ReturnType<typeof setTimeout>;

  return new Promise<ApplicationLifecycle>((resolve, reject) => {
    (globalThis as ReadyGlobal)[READY_KEY] = { resolve, reject };
    timer = setTimeout(
      () => reject(new Error("application instrumentation startup timed out")),
      timeoutMs,
    );
  }).finally(() => {
    clearTimeout(timer);
    delete (globalThis as ReadyGlobal)[READY_KEY];
  });
}

export function applicationLifecycle(): ApplicationLifecycle | undefined {
  return (globalThis as LifecycleGlobal)[KEY];
}
