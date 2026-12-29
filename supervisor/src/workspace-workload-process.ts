import type { IsolationRegistration } from "./isolation-store";
import type { ProtectedFlowSetupIdentity } from "./workspace-flow-setup";
import type { WorkspaceWorkloadKind, WorkspaceWorkloadRequest } from "../../runtime/workspace-prepare";

import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

import pino from "pino";

import { nativeEnvironment } from "./workspace-adapter-environment";
import { signalWindowsJob } from "./windows-process-job";
import { inspectProcessGroup } from "./workload-process-group";

import {
  SESSION_PROCESS_GATE_PATH,
  sessionGateEnvironment,
} from "./session-process-ownership";
import { SupervisorError } from "./types";

export type WorkloadProcessResult = Readonly<{
  stdout: Buffer;
  stderr: Buffer;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  processOutcome:
    "exited" | "signalled" | "timedOut" | "cancelled" | "interrupted";
  truncated: boolean;
  retired: boolean;
}>;

export function supportsQualifiedOfflineWorkload(workload: WorkspaceWorkloadKind): boolean {
  return workload === "cli" || workload === "check" || workload === "requirementProbe" || workload === "setup";
}

export type QualifiedWorkspaceCommand = (
  input: Readonly<{
    command: string;
    request: WorkspaceWorkloadRequest;
    cwd: string;
    timeoutMs: number;
    signal: AbortSignal;
    outputRoot?: string;
    flowSetup?: ProtectedFlowSetupIdentity;
    register: (group: number, isolation?: IsolationRegistration) => void;
  }>,
) => Promise<WorkloadProcessResult>;

const log = pino({ name: "workspace-workload-process" });
const OUTPUT_LIMIT = 4 * 1024 * 1024;
const GROUP_RETIREMENT_GRACE_MS = 1_000;
const HOST_ENVIRONMENT =
  /^(?:HOME|USERPROFILE|APPDATA|LOCALAPPDATA|PATHEXT|SYSTEMROOT|SystemRoot|TEMP|TMP|LANG|LC_[A-Z_]+|LOGNAME|PATH|SHELL|TERM|TMPDIR|TZ|USER|NODE_ENV|SSH_AUTH_SOCK|MAISTER_(?:MAX_CONCURRENT_HEAVY_CHECKS|HEAVY_CHECK_DIR|BUILD_PROFILE|BUILD_MAX_WORKERS|TEST_MAX_WORKERS))$/u;

function selectWorkloadEnvironment(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(nativeEnvironment(process.env)).filter(
      (entry): entry is [string, string] =>
        typeof entry[1] === "string" &&
        !entry[1].startsWith("()") &&
        HOST_ENVIRONMENT.test(entry[0]),
    ),
  );
}

/** Child close can precede the kernel retiring other members of the same group. */
export async function workloadGroupRetired(group: number, ownerToken?: string): Promise<boolean> {
  const deadline = performance.now() + GROUP_RETIREMENT_GRACE_MS;
  let remaining = GROUP_RETIREMENT_GRACE_MS;
  while (remaining > 0) {
    if ((await inspectProcessGroup(group, Math.ceil(remaining), ownerToken)).state === "retired")
      return true;
    remaining = deadline - performance.now();
    if (remaining <= 0) break;
    await delay(Math.min(25, Math.ceil(remaining)));
    remaining = deadline - performance.now();
  }

  return (await inspectProcessGroup(group, process.platform === "win32" ? 100 : 0, ownerToken)).state === "retired";
}

/** Start a shell only after the process-group owner is durably recorded. */
export async function executeWorkspaceWorkloadProcess(
  input: Readonly<{
    cwd: string;
    launch: Readonly<{ binary: string; arguments: string[] }>;
    timeoutMs: number;
    signal: AbortSignal;
    register: (group: number, ownerToken?: string) => void;
    outputFile?: string;
    flowInstallPath?: string;
    answerFiles: Readonly<Record<string, string>>;
  }>,
): Promise<WorkloadProcessResult> {
  if (input.signal.aborted) {
    return {
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      exitCode: null,
      signal: null,
      processOutcome: "cancelled",
      truncated: false,
      retired: true,
    };
  }
  const child = spawn(process.execPath, [SESSION_PROCESS_GATE_PATH], {
    cwd: input.cwd,
    env: {
      ...sessionGateEnvironment(),
      MAISTER_WORKLOAD_EXIT_ON_DISCONNECT: "1",
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    detached: process.platform !== "win32",
  });

  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let collected = 0;
  let timedOut = false;
  let cancelled = false;
  let truncated = false;
  let authorized = false;
  let ownerToken: string | undefined;
  let started = false;
  let signalFailure: unknown;
  let processFailure: unknown;
  let closed = false;
  let killSweep: ReturnType<typeof setInterval> | undefined;

  const stopKillSweep = (): void => {
    if (!killSweep) return;
    clearInterval(killSweep);
    killSweep = undefined;
  };

  const signalGroup = (signal: NodeJS.Signals): boolean => {
    if (child.pid === undefined) return false;
    try {
      if (process.platform === "win32") {
        if (ownerToken) signalWindowsJob(ownerToken);
        else if (child.exitCode === null && child.signalCode === null) child.kill(signal);

        return false;
      }
      process.kill(-child.pid, signal);

      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;

      if (code === "ESRCH") return false;
      log.warn(
        { processGroup: child.pid, signal, code },
        "workload-group-signal-failed",
      );
      // Darwin may return EPERM on the exit-time kill of a dying group.
      // Only the independent post-close observation below can prove retirement.
      if (process.platform !== "darwin" || code !== "EPERM") signalFailure = error;

      return false;
    }
  };
  const terminateGroup = (): void => {
    // A descendant forked right as SIGKILL lands can inherit stdout/stderr and
    // keep `close` blocked after the gate exits. While processes remain in the
    // group and stdio is still open, sweep the group with SIGKILL until ESRCH.
    const stillPresent = signalGroup("SIGKILL");

    if (!stillPresent || closed || killSweep) return;
    let remainingSweeps = Math.ceil(GROUP_RETIREMENT_GRACE_MS / 25);

    killSweep = setInterval(() => {
      remainingSweeps -= 1;
      if (closed || !signalGroup("SIGKILL") || remainingSweeps <= 0)
        stopKillSweep();
    }, 25);
    killSweep.unref();
  };
  const collect = (target: Buffer[], chunk: Buffer): void => {
    const available = Math.max(0, OUTPUT_LIMIT - collected);

    if (available > 0) target.push(chunk.subarray(0, available));
    collected += chunk.byteLength;
    if (collected > OUTPUT_LIMIT && !truncated) {
      truncated = true;
      terminateGroup();
    }
  };
  const cancel = (): void => {
    cancelled = true;
    terminateGroup();
  };
  const deadline = setTimeout(() => {
    timedOut = true;
    terminateGroup();
  }, input.timeoutMs);
  input.signal.addEventListener("abort", cancel, { once: true });
  child.stdout?.on("data", (chunk: Buffer) => collect(stdout, chunk));
  child.stderr?.on("data", (chunk: Buffer) => collect(stderr, chunk));
  child.on("error", (error) => {
    processFailure = error;
  });
  child.on("exit", () => {
    // Bash can finish while grandchildren still hold inherited output pipes.
    terminateGroup();
  });
  child.on("message", (message: unknown) => {
    if (
      authorized &&
      message &&
      typeof message === "object" &&
      "kind" in message &&
      message.kind === "execution_started"
    )
      started = true;
    if (
      authorized ||
      timedOut ||
      cancelled ||
      !message ||
      typeof message !== "object" ||
      !("kind" in message) ||
      message.kind !== "ready" ||
      child.pid === undefined
    )
      return;

    try {
      if (process.platform === "win32") {
        const token = "processOwnerToken" in message ? message.processOwnerToken : undefined;
        if (typeof token !== "string" || !/^[a-f0-9]{32}$/u.test(token))
          throw new SupervisorError("SPAWN", "The Windows workload gate did not prove Job Object ownership");
        ownerToken = token;
      }
      input.register(child.pid, ownerToken);
      authorized = true;
      child.send(
        {
          kind: "execute",
          binary: input.launch.binary,
          arguments: input.launch.arguments,
          environment: {
            ...selectWorkloadEnvironment(),
            ...(input.outputFile
              ? { MAISTER_OUTPUT_FILE: input.outputFile }
              : {}),
            ...(input.flowInstallPath
              ? { MAISTER_FLOW_DIR: input.flowInstallPath }
              : {}),
            ...input.answerFiles,
          },
        },
        (error) => {
          if (!error) return;
          processFailure = error;
          terminateGroup();
        },
      );
    } catch (error) {
      processFailure = error;
      terminateGroup();
    }
  });
  const completion = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve) => {
    child.once("close", (code, signal) => {
      closed = true;
      stopKillSweep();
      resolve({ code, signal });
    });
  });
  if (input.signal.aborted) cancel();
  const { code, signal } = await completion.finally(() => {
    closed = true;
    stopKillSweep();
    input.signal.removeEventListener("abort", cancel);
    clearTimeout(deadline);
  });

  const retired =
    child.pid === undefined ||
    (process.platform === "win32" && !ownerToken && !authorized) ||
    (await workloadGroupRetired(child.pid, ownerToken));
  if (processFailure instanceof SupervisorError && retired)
    throw processFailure;

  return {
    stdout: Buffer.concat(stdout),
    stderr: Buffer.concat(stderr),
    exitCode: timedOut || cancelled || truncated ? null : code,
    signal,
    processOutcome: cancelled
      ? "cancelled"
      : timedOut
        ? "timedOut"
        : processFailure || !started
          ? "interrupted"
          : signal
            ? "signalled"
            : "exited",
    truncated,
    retired: retired && signalFailure === undefined,
  };
}
