import type { DarwinOwnedMcp } from "./darwin-owned-mcp";
import type { Socket } from "node:net";
import type { ProtectedMcpAuthority } from "./protected-mcp-authority";
import type { IsolationReservation } from "./isolation-store";
import type { ProtectedSessionHome } from "./protected-session-home";
import type {
  DarwinOwnedCommandExit,
  DarwinOwnedScopeRegistration,
} from "./session-process-transport";
import type { WorkspaceFileRoot } from "./workspace-file-root";
import type {
  IsolationIntent,
  IsolationTarget,
} from "../../runtime/execution-isolation";
import type { ProtectedCodexSessionLaunch } from "./spawn";

import { once } from "node:events";
import { join } from "node:path";

import { canonicalCommandJson } from "../../runtime/command-json";
import {
  isOfflineWorktreeCommandPolicy,
  parseIsolationIntent,
} from "../../runtime/execution-isolation";

import { workspaceIsolationKey } from "./isolation-store";
import {
  assertProtectedCodexSkillView,
  skillViewIntegrityFailure,
} from "./package-skill-home";
import { assertProtectedCapabilityCompanions } from "./protected-capability-companions";
import {
  assertProtectedCodexEnvironmentVariables,
  validateProtectedCodexEnvironment,
} from "./workspace-adapter-environment";
import { verifyWorkspaceFileRoot } from "./workspace-file-root";

export type { DarwinOwnedScopeRegistration } from "./session-process-transport";

export type DarwinVerifiedScopeRetirement = Readonly<{
  scope: DarwinOwnedScopeRegistration;
  terminal:
    | Readonly<{ exitCode: 0 | 137; signal: null }>
    | Readonly<{ exitCode: null; signal: "SIGKILL" }>
    | DarwinOwnedCommandExit;
  authorizationSent: boolean;
}>;

/** A host-owned service tied to the gate's exact registered native job. */
export type DarwinOwnedScopeService = Readonly<{
  bindScope: (
    scope: DarwinOwnedScopeRegistration,
    inspectMonitor: () => Promise<number | null>,
    target: DarwinOwnedScopeOwner["target"],
  ) => Promise<void>;
  revoke: () => void;
  close: () => Promise<void>;
}>;

export type DarwinOwnedScopeLifecycle = Readonly<{
  requestRetirement: () => void;
  /** Only the native starter can prove it never attempted this owner's bootstrap. */
  recordPreflightNoStart?: (owner: DarwinOwnedScopeOwner) => void;
  recordVerifiedRetirement: (retirement: DarwinVerifiedScopeRetirement) => void;
  holdUncertainRetirement: () => void;
}>;

export type DarwinOwnedScopeOwner = Readonly<{
  resume?: Extract<ProtectedSessionHome, { kind: "resume" }>;
  hostSessionId?: string;
  reservation: IsolationReservation;
  target: Pick<IsolationTarget, "hostKey" | "storeId" | "bootId">;
  workspace: WorkspaceFileRoot;
  registerScope: (scope: DarwinOwnedScopeRegistration) => Promise<void>;
  assertCurrent: () => Promise<void>;
  assertReleaseAuthority?: () => void;
  lifecycle?: DarwinOwnedScopeLifecycle;
}>;

export type DarwinOwnedAllowedEgress = Readonly<{
  serviceIds?: readonly string[];
  destinationIds?: readonly string[];
  allowedHttpMcp?: boolean;
}>;

export type DarwinOwnedProtectedEnvironment = Readonly<{
  intent: IsolationIntent;
  launch: ProtectedCodexSessionLaunch;
  mcp?: DarwinOwnedMcp;
  allowedEgress?: DarwinOwnedAllowedEgress;
}>;

export type DarwinOwnedCommandEnvironment = Readonly<{
  commandIntent: IsolationIntent;
  cache: WorkspaceFileRoot;
  cacheSignal: AbortSignal;
  home: WorkspaceFileRoot;
  temp: WorkspaceFileRoot;
  output?: WorkspaceFileRoot;
  setupDirectory?: WorkspaceFileRoot;
}>;

export type DarwinOwnedScopeDeadline = Readonly<{
  signal: AbortSignal;
  observationSignal: AbortSignal;
  expiresAtMs: number;
  remainingMs: () => number;
}>;

export function createDarwinOwnedScopeDeadline(
  timeoutMs: number,
  signal: AbortSignal,
  intent?: IsolationIntent,
): DarwinOwnedScopeDeadline {
  const wallStart = Date.now();
  const monotonicStart = performance.now();
  const duration = intent
    ? Math.min(
        timeoutMs,
        intent.policy.limits.timeoutMs,
        Date.parse(intent.expiresAt) - wallStart,
      )
    : timeoutMs;
  const expiresAtMs = wallStart + duration;
  const monotonicExpiresAt = monotonicStart + duration;

  function remainingMs(): number {
    const remaining = Math.floor(
      Math.min(
        expiresAtMs - Date.now(),
        monotonicExpiresAt - performance.now(),
      ),
    );

    if (!Number.isSafeInteger(remaining) || remaining < 1)
      throw new Error("Darwin scope deadline expired before authorization");

    return remaining;
  }

  const observationSignal = AbortSignal.timeout(remainingMs());

  return {
    expiresAtMs,
    remainingMs,
    observationSignal,
    signal: AbortSignal.any([signal, observationSignal]),
  };
}

export function assertDarwinOwnedProtectedEnvironment(
  owner: DarwinOwnedScopeOwner,
  value: DarwinOwnedProtectedEnvironment,
): void {
  const { reservation, target } = owner;
  const intent = parseIsolationIntent(value.intent);
  const { launch } = value;
  const admitted = reservation.owner;
  const claimed = intent.owner;
  const { network, serviceIds, destinationIds } = intent.policy;
  const allowedEgress = value.allowedEgress;
  const egressValid =
    network === "none"
      ? serviceIds.length === 0 &&
        destinationIds.length === 0 &&
        !allowedEgress?.allowedHttpMcp
      : network === "allowlist" &&
        allowedEgress !== undefined &&
        (serviceIds.length > 0 || destinationIds.length > 0) &&
        serviceIds.every((id) =>
          (allowedEgress.serviceIds ?? []).includes(id),
        ) &&
        destinationIds.every((id) =>
          (allowedEgress.destinationIds ?? []).includes(id),
        );
  const validScopedMcpWorkspace =
    intent.policy.workspace === "worktree" ||
    (intent.policy.workspace === "none" &&
      launch.request.agentKind === "operational" &&
      launch.request.stepId === "agent" &&
      launch.request.readOnlySession === true);

  if (Date.parse(intent.expiresAt) <= Date.now())
    throw new Error("Darwin protected intent deadline expired");

  if (
    admitted.kind !== "acp_session" ||
    !("commandId" in admitted) ||
    claimed.kind !== "acp_session" ||
    typeof owner.assertReleaseAuthority !== "function" ||
    claimed.commandId !== admitted.commandId ||
    claimed.runId !== admitted.runId ||
    claimed.assignmentId !== admitted.assignmentId ||
    claimed.assignmentEpoch !== admitted.epoch ||
    (admitted.slot !== undefined && claimed.slot !== admitted.slot) ||
    claimed.slot !== (launch.request.sessionName ?? "default") ||
    intent.target.hostKey !== target.hostKey ||
    intent.target.storeId !== target.storeId ||
    intent.target.bootId !== target.bootId ||
    intent.target.workspace?.id !== reservation.workspace?.handle ||
    intent.target.workspace?.generation !== reservation.workspace?.generation ||
    intent.target.capabilityDigest !== reservation.capabilityDigest ||
    intent.policyDigest !== reservation.policyDigest ||
    intent.authorityDigest !== reservation.authorityDigest ||
    !egressValid ||
    [
      intent.policy.toolIds,
      intent.policy.readOnlyRootIds,
      intent.policy.writableRootIds,
      intent.policy.hardLimits,
    ].some((grants) => grants.length > 0) ||
    (launch.scopedMcp
      ? !validScopedMcpWorkspace ||
        intent.policy.mcpIds.length !== 1 ||
        intent.policy.mcpIds[0] !== "maister"
      : intent.policy.mcpIds.length !== 0) ||
    launch.request.mcpServers?.length ||
    launch.request.executor.agent !== "codex" ||
    launch.request.executionWorkspaceId !== reservation.workspace?.handle ||
    (owner.resume
      ? launch.request.resumeSessionId !== owner.resume.acpSessionId ||
        launch.home !== owner.resume.prepared ||
        launch.home.owner.originCommandId === admitted.commandId
      : launch.request.resumeSessionId !== undefined ||
        launch.home.owner.originCommandId !== admitted.commandId) ||
    (!launch.companions && launch.childEnv !== launch.home.environment) ||
    !Object.isFrozen(launch.childEnv)
  )
    throw new Error(
      "Protected Darwin environment does not match its accepted session",
    );

  assertProtectedCapabilityCompanions(launch.request, launch.companions);
  assertProtectedCodexEnvironmentVariables(
    launch.home,
    launch.childEnv,
    launch.companions,
  );
  encodeAuthorization(value.launch.childEnv);
}

/** Exact host-issued authority for a separate native façade owner. */
export type DarwinOwnedFacadeEnvironment = Readonly<{
  facadeAuthority: ProtectedMcpAuthority;
}>;

function assertDarwinOwnedFacadeIdentity(
  owner: DarwinOwnedScopeOwner,
  { facadeAuthority }: DarwinOwnedFacadeEnvironment,
): void {
  const { executionId: parentExecutionId, ...parent } =
    facadeAuthority.reservation;
  const { executionId: childExecutionId, ...child } = owner.reservation;
  const { target } = facadeAuthority.intent;

  if (
    childExecutionId === parentExecutionId ||
    owner.resume ||
    owner.hostSessionId !== facadeAuthority.hostSessionId ||
    typeof owner.assertReleaseAuthority !== "function" ||
    canonicalCommandJson(child) !== canonicalCommandJson(parent) ||
    owner.target.hostKey !== target.hostKey ||
    owner.target.storeId !== target.storeId ||
    owner.target.bootId !== target.bootId
  )
    throw new Error(
      "Protected façade environment does not match its separate native owner",
    );
}

function assertCurrentFacadeGrant({
  facadeAuthority,
}: DarwinOwnedFacadeEnvironment): void {
  if (!facadeAuthority.isOwnerCurrent())
    throw new Error("Protected façade no longer has its parent's authority");
}

const maxEnvironmentBytes = 8192;
const maxEnvironmentEntries = 64;

function encodeAuthorization(
  environment: Readonly<Record<string, string>> | undefined,
): Buffer {
  const entries = Object.entries(environment ?? {});

  if (entries.length > maxEnvironmentEntries)
    throw new Error("Protected Darwin environment exceeds its entry bound");
  const buffers: Buffer[] = [];
  let size = 0;

  for (const [name, value] of entries) {
    if (
      !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name) ||
      typeof value !== "string" ||
      value.includes("\0")
    )
      throw new Error("Protected Darwin environment has an invalid entry");
    const entry = `${name}=${value}\0`;

    size += Buffer.byteLength(entry);
    if (size > maxEnvironmentBytes)
      throw new Error("Protected Darwin environment exceeds its byte bound");
    const bytes = Buffer.from(entry);

    if (bytes.toString("utf8") !== entry)
      throw new Error("Protected Darwin environment is not lossless UTF-8");
    buffers.push(bytes);
  }
  const header = Buffer.alloc(5);

  header[0] = 65;
  header.writeUInt32BE(size, 1);

  return Buffer.concat([header, ...buffers], header.length + size);
}

function assertDarwinScopeOwnerKind(
  owner: DarwinOwnedScopeOwner,
  kind: "acp_session" | "workspace_command",
  driver: IsolationReservation["driver"] = "darwin_seatbelt",
): void {
  const { reservation, workspace } = owner;

  if (
    reservation.driver !== driver ||
    reservation.owner.kind !== kind ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(
      reservation.executionId,
    ) ||
    !reservation.workspace ||
    !reservation.physical ||
    reservation.workspace.generation !== reservation.physical.generation ||
    reservation.physical.key !== workspaceIsolationKey(workspace.realPath)
  ) {
    throw new Error("Invalid Darwin scope owner or physical generation");
  }
}

export function assertDarwinOwnedScopeOwner(
  owner: DarwinOwnedScopeOwner,
): void {
  assertOwnedSessionScope(owner, "darwin_seatbelt");
}

export function assertOwnedSessionScope(
  owner: DarwinOwnedScopeOwner,
  driver: IsolationReservation["driver"],
): void {
  assertDarwinScopeOwnerKind(owner, "acp_session", driver);
}

export function assertDarwinOwnedCommandEnvironment(
  owner: DarwinOwnedScopeOwner,
  environment: DarwinOwnedCommandEnvironment,
): void {
  assertDarwinScopeOwnerKind(owner, "workspace_command");
  const { reservation, target } = owner;
  const intent = parseIsolationIntent(environment.commandIntent);
  const command = reservation.owner;
  const policy = intent.policy;

  if (
    command.kind !== "workspace_command" ||
    intent.owner.kind !== "workspace_command" ||
    intent.owner.commandId !== command.commandId ||
    intent.owner.runId !== command.runId ||
    intent.owner.assignmentId !== command.assignmentId ||
    intent.owner.assignmentEpoch !== command.epoch ||
    intent.target.hostKey !== target.hostKey ||
    intent.target.storeId !== target.storeId ||
    intent.target.bootId !== target.bootId ||
    intent.target.workspace?.id !== reservation.workspace?.handle ||
    intent.target.workspace?.generation !== reservation.workspace?.generation ||
    reservation.capabilityDigest !== intent.target.capabilityDigest ||
    reservation.policyDigest !== intent.policyDigest ||
    reservation.authorityDigest !== intent.authorityDigest ||
    !isOfflineWorktreeCommandPolicy(policy) ||
    (environment.setupDirectory !== undefined &&
      (environment.output !== undefined ||
        environment.setupDirectory.realPath === owner.workspace.realPath)) ||
    owner.hostSessionId !== undefined ||
    owner.resume !== undefined ||
    !owner.lifecycle ||
    !owner.assertReleaseAuthority
  )
    throw new Error(
      "Darwin workspace command falls outside the qualified offline profile",
    );
}

function readRegistration(
  frame: Buffer,
  reservation: IsolationReservation,
): DarwinOwnedScopeRegistration {
  const match =
    /^R ([1-9][0-9]{0,9}) ([1-9][0-9]{0,9}) ([1-9][0-9]{0,19})\n$/u.exec(
      frame.toString("latin1"),
    );

  if (!match) throw new Error("Invalid Darwin native scope registration");
  const [, monitorText, workerText, scopeKey] = match;
  const monitorPid = Number(monitorText);
  const workerPid = Number(workerText);

  if (
    monitorPid < 2 ||
    workerPid < 2 ||
    monitorPid > 2147483647 ||
    workerPid > 2147483647 ||
    monitorPid === workerPid ||
    BigInt(scopeKey) <= 1n ||
    BigInt(scopeKey) > 18446744073709551615n
  ) {
    throw new Error("Invalid Darwin native scope identity");
  }

  return {
    reservation,
    registration: {
      executionId: reservation.executionId,
      capabilityDigest: reservation.capabilityDigest,
      policyDigest: reservation.policyDigest,
      requestDigest: reservation.requestDigest,
      witness: { driver: "darwin_seatbelt", scopeKey, monitorPid },
    },
    workerPid,
  };
}

async function readControl(
  socket: Socket,
  signal: AbortSignal,
  limit: number,
): Promise<Buffer> {
  signal.throwIfAborted();
  const chunk: unknown = socket.read();

  if (Buffer.isBuffer(chunk)) {
    if (chunk.length > limit)
      throw new Error("Darwin native control frame exceeds its bound");

    return chunk;
  }
  if (chunk !== null || socket.readableEnded || socket.destroyed)
    throw new Error("Darwin native control lease closed");
  await once(socket, "readable", { signal });

  return readControl(socket, signal, limit);
}

async function readRegistrationFrame(
  socket: Socket,
  signal: AbortSignal,
): Promise<Buffer> {
  const buffers: Buffer[] = [];
  let remaining = 64;

  while (remaining > 0) {
    const chunk = await readControl(socket, signal, remaining);

    buffers.push(chunk);
    remaining -= chunk.length;
    if (chunk.includes(10)) return Buffer.concat(buffers);
  }
  throw new Error("Darwin native scope registration exceeds its bound");
}

/** Release a native worker only after the caller has durably registered its exact scope. */
export async function authorizeDarwinOwnedScope(
  control: Socket,
  owner: DarwinOwnedScopeOwner,
  recheckExecutable: () => Promise<unknown>,
  deadline: DarwinOwnedScopeDeadline,
  environment?:
    | DarwinOwnedProtectedEnvironment
    | DarwinOwnedFacadeEnvironment
    | DarwinOwnedCommandEnvironment,
  observeRegistration?: (scope: DarwinOwnedScopeRegistration) => Promise<void>,
): Promise<DarwinOwnedScopeRegistration> {
  const command =
    environment && "commandIntent" in environment ? environment : undefined;

  if (command) assertDarwinOwnedCommandEnvironment(owner, command);
  else assertDarwinOwnedScopeOwner(owner);
  const facade =
    environment && "facadeAuthority" in environment ? environment : undefined;
  const workload =
    environment && "launch" in environment ? environment : undefined;

  if (workload) assertDarwinOwnedProtectedEnvironment(owner, workload);
  if (facade) assertDarwinOwnedFacadeIdentity(owner, facade);
  const launchEnvironment = command
    ? {
        HOME: command.home.realPath,
        TMPDIR: command.temp.realPath,
        XDG_CACHE_HOME: command.cache.realPath,
        PATH: "/usr/bin:/bin",
        ...(command.output
          ? { MAISTER_OUTPUT_FILE: join(command.output.realPath, "output.json") }
          : {}),
      }
    : workload?.launch.childEnv;

  const lost = new AbortController();
  const close = () =>
    lost.abort(
      new Error(
        "Darwin native control lease closed before authorization finished",
      ),
    );

  control.once("close", close);
  control.once("end", close);
  const signal = AbortSignal.any([deadline.signal, lost.signal]);
  let rejectCancelled: (reason: unknown) => void = () => {};
  const cancelled = new Promise<never>((_resolve, reject) => {
    rejectCancelled = reject;
  });

  void cancelled.catch(() => {});
  const abort = () => {
    control.destroy();
    rejectCancelled(signal.reason);
  };

  try {
    if (control.destroyed || control.readableEnded) close();
    // After bootstrap, Stop still needs the authenticated monitor's identity
    // to retire a closed gate. Only observation may outlive cancellation.
    const observation = observeRegistration
      ? AbortSignal.any([deadline.observationSignal, lost.signal])
      : signal;
    const scope = readRegistration(
      await readRegistrationFrame(control, observation),
      owner.reservation,
    );

    await observeRegistration?.(scope);
    signal.throwIfAborted();
    // Stop revokes the parent grant immediately. A closed child gate still
    // needs its authenticated registration frame to prove it never ran.
    if (facade) assertCurrentFacadeGrant(facade);
    const authorization = encodeAuthorization(
      facade
        ? { ...facade.facadeAuthority.facade.env, NODE_ENV: "production" }
        : launchEnvironment,
    );

    signal.addEventListener("abort", abort, { once: true });
    await Promise.race([owner.registerScope(scope), cancelled]);
    signal.throwIfAborted();
    await Promise.race([recheckExecutable(), cancelled]);
    await Promise.race([verifyWorkspaceFileRoot(owner.workspace), cancelled]);
    if (workload) {
      await Promise.race([
        validateProtectedCodexEnvironment(
          workload.launch.home,
          workload.launch.childEnv,
          workload.launch.companions,
        ),
        cancelled,
      ]);
    }
    if (command)
      await Promise.race([
        Promise.all(
          [
            command.home,
            command.temp,
            command.cache,
            ...(command.output ? [command.output] : []),
            ...(command.setupDirectory ? [command.setupDirectory] : []),
          ].map((root) => verifyWorkspaceFileRoot(root)),
        ),
        cancelled,
      ]);
    await Promise.race([owner.assertCurrent(), cancelled]);
    if (workload) {
      const { launch } = workload;
      const configRoot = launch.home.directories.find(
        (root) => root.path === launch.childEnv.CODEX_HOME,
      );

      if (!configRoot) throw skillViewIntegrityFailure();
      await Promise.race([
        assertProtectedCodexSkillView(
          configRoot,
          launch.projectedPackageSkills ??
            launch.request.addressedPackageSkills ??
            [],
        ),
        cancelled,
      ]);
    }
    // The filesystem checks can yield. Read the durable authority once more
    // on the same thread immediately before releasing the registered worker.
    owner.assertReleaseAuthority?.();
    if (workload) assertDarwinOwnedProtectedEnvironment(owner, workload);
    if (facade) {
      assertDarwinOwnedFacadeIdentity(owner, facade);
      assertCurrentFacadeGrant(facade);
    }
    if (command) assertDarwinOwnedCommandEnvironment(owner, command);
    deadline.remainingMs();
    command?.cacheSignal.throwIfAborted();
    signal.throwIfAborted();
    if (control.destroyed || control.readableEnded || !control.writable)
      throw new Error("Darwin native control lease is no longer writable");
    control.write(authorization);
    const applied = await readControl(control, signal, 1);

    if (applied.length !== 1 || applied[0] !== 67)
      throw new Error("Invalid Darwin application witness");

    return scope;
  } catch (error) {
    control.destroy();
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
    control.off("close", close);
    control.off("end", close);
  }
}
