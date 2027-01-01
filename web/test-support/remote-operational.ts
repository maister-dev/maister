import type { AgentWorkspace } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";
import type { ExecutionHostTransport } from "@/lib/execution-host/contracts";
import type { Pool } from "pg";
import type { ExecutionHostMode } from "../../runtime/execution-host-hello";
import type { withEnrolledSupervisors } from "./enrolled-supervisor";
import type { DatabaseFaultBarrier, holdDatabaseWrite } from "./fault-barriers";
import type { StartedPostgresTestDb } from "./pg-container";
import type { RealSupervisor, RealSupervisorOptions } from "./real-supervisor";
import type { TaskLaunchFixture } from "./task-launch-admission";

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";

import { poll } from "./durable-workers-ledger";

import {
  parseAgentDefinition,
  type ParsedAgentDefinition,
} from "@/lib/agents/definition";
import { buildOperationalContract } from "@/lib/agents/launch-contract";
import { isMaisterError } from "@/lib/errors";

// The initial fetch wraps cancellation. A body read rejects with the reason directly.
export function isStreamIdle(error: unknown, idle: AbortSignal): boolean {
  if (!idle.aborted) return false;

  return (
    error === idle.reason ||
    (isMaisterError(error) &&
      error.code === "EXECUTOR_UNAVAILABLE" &&
      error.cause === idle.reason)
  );
}

export type RemoteOperationalTransportMode = "direct" | ExecutionHostMode;

export const REMOTE_OPERATIONAL_TRANSPORT_MODES: readonly RemoteOperationalTransportMode[] =
  ["direct", "wss", "httpsPoll"];

export type DeterministicBarrier = {
  readonly caseId: string;
  enter(): Promise<void>;
  awaitReached(timeoutMs?: number): Promise<void>;
  release(): void;
  abort(error: Error): void;
  readonly isReached: boolean;
  readonly isSettled: boolean;
};

/**
 * Deterministic promise barrier for coordinating concurrent test operations
 * (lost ACK windows, host acceptance races, restart windows) without sleep polling.
 */
export function createDeterministicBarrier(
  caseId: string,
): DeterministicBarrier {
  let reached = false;
  let settled = false;
  let resolveReached!: () => void;
  let resolveRelease!: () => void;
  let rejectRelease!: (error: Error) => void;

  const reachedPromise = new Promise<void>((resolve) => {
    resolveReached = resolve;
  });
  const releasePromise = new Promise<void>((resolve, reject) => {
    resolveRelease = resolve;
    rejectRelease = reject;
  });

  // Prevent unhandled rejection when abort() is called before enter() awaits releasePromise.
  releasePromise.catch(() => {});

  return {
    caseId,
    async enter() {
      reached = true;
      resolveReached();
      await releasePromise;
    },
    async awaitReached(timeoutMs = 15_000) {
      if (reached) return;
      let timer: ReturnType<typeof setTimeout> | undefined;

      try {
        await Promise.race([
          reachedPromise,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              reject(
                new Error(
                  `${caseId}: barrier was not reached within ${timeoutMs}ms`,
                ),
              );
            }, timeoutMs);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
    release() {
      if (settled) return;
      settled = true;
      resolveRelease();
    },
    abort(error: Error) {
      if (settled) return;
      settled = true;
      rejectRelease(error);
    },
    get isReached() {
      return reached;
    },
    get isSettled() {
      return settled;
    },
  };
}

export type CanaryTokenSet = {
  readonly secret: string;
  readonly bearerToken: string;
  readonly privateHostPath: string;
  readonly promptCanary: string;
};

/** Generate unique per-case canary values that must never appear in logs, SSE, errors, or projections. */
export function createCanaryTokenSet(caseId: string): CanaryTokenSet {
  const tag = randomBytes(8).toString("hex");

  return {
    secret: `canary-secret-${caseId}-${tag}`,
    bearerToken: `mai_canary_${tag}_${randomBytes(12).toString("hex")}`,
    privateHostPath: `/private/host-secret-root/${caseId}/${tag}/workspace`,
    promptCanary: `CANARY_PROMPT_BODY_${tag}`,
  };
}

/**
 * Verify that no serialized log, error, SSE frame, or DTO surface leaks any canary secret,
 * bearer token, raw host filesystem path, or prompt body.
 */
export function assertNoCanaryLeak(
  canaries: CanaryTokenSet,
  surfaces: Readonly<Record<string, unknown>>,
  caseId: string,
): void {
  const needles: readonly [string, string][] = [
    ["secret", canaries.secret],
    ["bearerToken", canaries.bearerToken],
    ["privateHostPath", canaries.privateHostPath],
    ["promptCanary", canaries.promptCanary],
  ];

  for (const [surfaceName, value] of Object.entries(surfaces)) {
    const serialized =
      typeof value === "string"
        ? value
        : JSON.stringify(value ?? null, (_key, v) =>
            typeof v === "bigint" ? v.toString() : v,
          );

    for (const [kind, needle] of needles) {
      assert.equal(
        serialized.includes(needle),
        false,
        `${caseId}: canary ${kind} leaked into surface "${surfaceName}"`,
      );
    }
  }
}

export type OperationalPackageFixtureOptions = {
  agentId?: string;
  workspace: AgentWorkspace;
  workspaceRef?: "task_target" | "trigger" | string;
  platformMcp?: boolean;
  riskTier?: "read_only" | "standard";
  triggers?: readonly string[];
  extraFrontmatter?: string;
  body?: string;
};

/** Build a minimal real operational_v1 agent package definition & contract for none / repo_read / worktree profiles. */
export function operationalPackageFixture(
  options: OperationalPackageFixtureOptions,
): {
  agentId: string;
  markdown: string;
  parsed: ParsedAgentDefinition;
  contract: ReturnType<typeof buildOperationalContract>;
} {
  const agentId = options.agentId ?? `fixture:remote-op-${options.workspace}`;
  const triggers = options.triggers ?? ["manual"];
  const riskTier =
    options.riskTier ??
    (options.workspace === "worktree" ? "standard" : "read_only");
  const lines = [
    "---",
    `name: Remote Operational ${options.workspace}`,
    `description: Fixture operational agent for workspace ${options.workspace}`,
    "kind: operational",
    "completion: { contract: operational_v1 }",
    `workspace: ${options.workspace}`,
    ...(options.workspaceRef ? [`workspace_ref: ${options.workspaceRef}`] : []),
    "mode: session",
    `triggers: [${triggers.join(", ")}]`,
    `risk_tier: ${riskTier}`,
    `platform_mcp: ${options.platformMcp ? "true" : "false"}`,
    ...(options.extraFrontmatter ? [options.extraFrontmatter.trimEnd()] : []),
    "---",
    options.body ??
      `Execute remote operational fixture for ${options.workspace}.`,
    "",
  ];
  const markdown = lines.join("\n");
  const parsed = parseAgentDefinition(agentId, markdown);
  const contract = buildOperationalContract({
    parsed,
    sourcePath: `/tmp/fixture/maister-agents/${options.workspace}.md`,
    packageName: "fixture",
    packageInstallId: `fixture-install-${options.workspace}`,
    installedPath: "/tmp/fixture",
    manifest: null,
    versionLabel: "v1.6.0",
    resolvedRevision: "a".repeat(40),
    execTrust: "trusted",
  });

  return { agentId, markdown, parsed, contract };
}

export type { DatabaseFaultBarrier };

/** Lazily load the PostgreSQL write barrier so unit tests stay Docker-free. */
export async function holdRemoteOperationalDatabaseWrite(
  input: Parameters<typeof holdDatabaseWrite>[0],
): Promise<DatabaseFaultBarrier> {
  const { holdDatabaseWrite: hold } = await import("./fault-barriers");

  return hold(input);
}

/**
 * Start an isolated multi-supervisor cluster with zero ambient MAISTER_SUPERVISOR_URL.
 * Uses dynamic import so Docker-free unit tests importing fixtures never initialize Testcontainers.
 */
export async function withRemoteOperationalCluster(
  database: StartedPostgresTestDb,
  fixture: TaskLaunchFixture,
  check: Parameters<typeof withEnrolledSupervisors>[2],
  options?: Parameters<typeof withEnrolledSupervisors>[3],
): Promise<void> {
  const { withEnrolledSupervisors: runCluster } =
    await import("./enrolled-supervisor");
  const previousAmbient = process.env.MAISTER_SUPERVISOR_URL;

  delete process.env.MAISTER_SUPERVISOR_URL;
  try {
    await runCluster(database, fixture, check, options);
  } finally {
    if (previousAmbient !== undefined) {
      process.env.MAISTER_SUPERVISOR_URL = previousAmbient;
    }
  }
}

export type RemoteOperationalHostPairOptions = {
  db: Db;
  pool: Pool;
  databaseUrl: string;
  actorId: string;
  mode: RemoteOperationalTransportMode;
  env?: Record<string, string>;
  fixture?: string;
  fixtureArgs?: string[];
  fixtureArgsByAdapter?: RealSupervisorOptions["fixtureArgsByAdapter"];
  fixtureAdapters?: RealSupervisorOptions["fixtureAdapters"];
  legacyWithoutIntegrity?: boolean;
  omitOperations?: readonly string[];
  workspaceRepositories?: Readonly<Record<string, string>>;
  ownerSlots?: number;
  registerLifecycle?: boolean;
  webOrigin?: string;
};

export type RemoteOperationalHostPair = {
  readonly mode: RemoteOperationalTransportMode;
  readonly hostId: string;
  readonly hostKey: string;
  readonly storeId: string;
  bootId: string;
  supervisor: RealSupervisor;
  readonly transport: ExecutionHostTransport;
  /** Number of forwarded commands counted per operation name (outbound modes). */
  readonly forwardedCounts: Map<string, number>;
  /** Drop the next control reply for an operation after supervisor accepts it (simulating lost ACK). */
  dropNextCommandReply(operation: string): void;
  /** Project committed events. Direct mode also owns consumption. */
  drainEvents(runId?: string): Promise<number>;
  /** Await real lease closure, then return the operation that attaches a new generation. */
  disconnectWss?(): Promise<() => Promise<void>>;
  /** Restart the real supervisor process on the exact same SQLite stateDir. */
  restartSupervisor(overrides?: Partial<RealSupervisorOptions>): Promise<RealSupervisor>;
  /** Cleanly shut down gateway, sockets, loops, and supervisor process. */
  close(): Promise<void>;
};

/** Observe failures at launch and join each task before releasing its transport. */
export function ownHostTasks(
  resources: AsyncDisposableStack,
  stop: AbortController,
  ...tasks: Promise<void>[]
): void {
  const outcomes = Promise.allSettled(tasks);

  resources.defer(async () => {
    stop.abort();
    const errors = (await outcomes).flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );

    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, "Remote host tasks failed");
  });
}

/** Keep canonical projection running for exactly one foreground operation. */
export async function withEventPump<T>(
  pair: Pick<RemoteOperationalHostPair, "drainEvents">,
  runId: string,
  operation: () => Promise<T>,
): Promise<T> {
  await using resources = new AsyncDisposableStack();
  const stop = new AbortController();
  const project = async (): Promise<void> => {
    while (!stop.signal.aborted) {
      await pair.drainEvents(runId);
      if (!stop.signal.aborted) await new Promise<void>((resolve) => setTimeout(resolve, 40));
    }
  };
  ownHostTasks(resources, stop, project());

  return await operation();
}

/**
 * Reusable real distributed-pair harness for Slice S1–S4 qualification.
 * Runs a real supervisor process + SQLite state dir over `direct`, `wss`, or `httpsPoll`
 * with full control and runtime-object transfer forwarding (no synthetic receipts).
 */
export async function startRemoteOperationalHostPair(
  options: RemoteOperationalHostPairOptions,
): Promise<RemoteOperationalHostPair> {
  const [
    { createHash, generateKeyPairSync, randomUUID, sign },
    { createServer },
    { Client },
    { WebSocket },
    addrRuntime,
    cmdJsonRuntime,
    controlRuntime,
    enrollRuntime,
    facadeRuntime,
    helloRuntime,
    httpProofRuntime,
    objTransferRuntime,
    objIntegrityRuntime,
    profileRuntime,
    runnerCheckRuntime,
    capRuntime,
    { startRealSupervisor },
    { requireInvitationRedemption },
    { ensureLocalExecutionHost },
    supervisorWire,
    { createLocalDirectTransport },
    { createOutboundExecutionHostTransport },
    { createExecutionHostWssGateway },
    { acceptHttpsFrames, receiveHttpsFrames },
    { downloadHttpsInputRange, uploadHttpsObjectRange },
    { issueInvitation },
    { issueEnrollmentChallenge, redeemInvitation },
    { activateDeliverySession },
    { prepareSessionOffer, sessionOfferInput },
    {
      abortRuntimeEventConsumer,
      consumeRuntimeEventStreamOnce,
    },
    { projectExecutionEvents },
    { canonicalProjectors },
    { readActiveDeliveryLease },
    { executionEvents },
    { eq },
    { EXECUTION_HOST_WSS_PATH, registerApplicationLifecycle },
    { applyOutboundCapabilityRefresh },
    projectTransferRuntime,
    { redeemProjectWindow },
  ] = await Promise.all([
    import("node:crypto"),
    import("node:http"),
    import("pg"),
    import("ws"),
    import("../../runtime/execution-host-address"),
    import("../../runtime/command-json"),
    import("../../runtime/execution-host-control"),
    import("../../runtime/execution-host-enrollment"),
    import("../../runtime/execution-host-facade-probe"),
    import("../../runtime/execution-host-hello"),
    import("../../runtime/execution-host-http-proof"),
    import("../../runtime/execution-host-object-transfer"),
    import("../../runtime/object-integrity"),
    import("../../runtime/execution-host-profile"),
    import("../../runtime/execution-host-runner-check"),
    import("../../runtime/structured-ask-capability"),
    import("./real-supervisor"),
    import("./retained-outbound-host"),
    import("@/lib/execution-host/registrar"),
    import("@/lib/supervisor-client"),
    import("@/lib/execution-host/transports/local-direct"),
    import("@/lib/execution-host/transports/outbound"),
    import("@/lib/execution-host/transports/wss-gateway"),
    import("@/lib/execution-host/transports/https-poll"),
    import("@/lib/execution-host/transports/https-object-data"),
    import("@/lib/execution-host/enrollment/invitations"),
    import("@/lib/execution-host/enrollment/redemption"),
    import("@/lib/execution-host/enrollment/session-lease"),
    import("@/lib/execution-host/enrollment/session-offer"),
    import("@/lib/execution-host/events/consumer"),
    import("@/lib/execution-host/events/projector"),
    import("@/lib/execution-host/events/projection-runtime"),
    import("@/lib/execution-host/enrollment/session-lease"),
    import("@/lib/db/schema"),
    import("drizzle-orm"),
    import("@/lib/server-lifecycle"),
    import("@/lib/execution-host/capability-refresh"),
    import("../../runtime/project-transfer"),
    import("@/lib/execution-host/project-transfers"),
  ]);

  const { db, pool, databaseUrl, actorId, mode } = options;
  const legacy = options.legacyWithoutIntegrity === true;
  const ownerSlots = options.ownerSlots ?? 2;
  const webOrigin = options.webOrigin;

  const supervisorEnv: Record<string, string> = {
    ...(!legacy ? { MAISTER_COMPANY_WORKSPACE_ENABLED: "1" } : {}),
    ...(options.env ?? {}),
    ...(options.workspaceRepositories
      ? { MAISTER_WORKSPACE_REPOSITORIES: JSON.stringify(options.workspaceRepositories) }
      : {}),
  };
  let sup = await startRealSupervisor({
    env: Object.keys(supervisorEnv).length > 0 ? supervisorEnv : undefined,
    fixture: options.fixture,
    fixtureArgs: options.fixtureArgs,
    fixtureArgsByAdapter: options.fixtureArgsByAdapter,
    fixtureAdapters: options.fixtureAdapters,
  });

  async function readIdentity(currentSup: RealSupervisor) {
    const res = await fetch(new URL("/capabilities", currentSup.url), {
      headers: {
        [addrRuntime.CAPABILITY_PROFILE_HEADER]: "2",
        [addrRuntime.WORKSPACE_GIT_RECOVERY_HEADER]: "1",
        ...(legacy ? {} : { [addrRuntime.OPERATIONAL_WORKSPACE_HEADER]: "1" }),
      },
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(res.status, 200, "Failed to read supervisor capabilities");
    const parsed = capRuntime.parseExecutionHostCapabilities(await res.json());
    assert(parsed.ok, "Invalid supervisor capabilities payload");
    const { hostKey, storeId, bootId } = parsed.value;
    assert(hostKey && storeId && bootId, "Incomplete supervisor host identity");
    return { hostKey, storeId, bootId };
  }

  let identity = await readIdentity(sup);
  const forwardedCounts = new Map<string, number>();
  const dropNextOperations = new Set<string>();

  async function drainDirectEvents(
    hostId: string,
    directEventTransport: ExecutionHostTransport,
    targetRunId?: string,
  ): Promise<number> {
    const consumed = await consumeRuntimeEventStreamOnce({
      db,
      executionHostId: hostId,
      transport: {
        // End only an idle read. The consumer must finish its claim, ingest
        // buffered frames and ACK the contiguous watermark even on a slow DB.
        async *streamRuntimeEvents(opts) {
          const idle = new AbortController();
          const signal = opts?.signal
            ? AbortSignal.any([opts.signal, idle.signal])
            : idle.signal;
          let timer = setTimeout(() => idle.abort(), 200);

          try {
            for await (const frame of directEventTransport.streamRuntimeEvents({
              ...opts,
              signal,
            })) {
              clearTimeout(timer);
              yield frame;
              timer = setTimeout(() => idle.abort(), 80);
            }
          } catch (error) {
            if (!isStreamIdle(error, idle.signal)) throw error;
          } finally {
            clearTimeout(timer);
          }
        },
        acknowledgeRuntimeEvents: (wm) =>
          directEventTransport.acknowledgeRuntimeEvents(wm),
      },
      owner: `remote-op-harness:${randomUUID()}`,
      maxEvents: 500,
    });

    return (
      consumed.received + (await projectReceivedEvents(hostId, targetRunId))
    );
  }

  async function projectReceivedEvents(
    hostId: string,
    targetRunId?: string,
  ): Promise<number> {
    let total = 0;
    const runIds = targetRunId
      ? [targetRunId]
      : Array.from(
          new Set(
            (
              await db
                .select({ runId: executionEvents.runId })
                .from(executionEvents)
                .where(eq(executionEvents.executionHostId, hostId))
            ).map((r) => r.runId),
          ),
        );

    for (const rid of runIds) {
      for (const projector of canonicalProjectors) {
        const res = await projectExecutionEvents({
          db,
          runId: rid,
          projector,
          owner: "remote-op-harness",
        });
        total += res.projected;
      }
    }
    return total;
  }

  if (mode === "direct") {
    const baseDirect = createLocalDirectTransport({
      endpoint: { url: sup.url, hostKey: identity.hostKey },
    });
    const transport: ExecutionHostTransport = legacy
      ? {
          ...baseDirect,
          async capabilities() {
            const caps = await baseDirect.capabilities();
            if (!caps) return caps;
            return {
              ...caps,
              workspaceIntegrity: undefined,
            };
          },
        }
      : baseDirect;
    const reg = await ensureLocalExecutionHost({ db, transport });
    assert.equal(reg.status, "registered", `Direct host registration failed: ${reg.status}`);
    const hostId = reg.host.id;

    return {
      mode,
      hostId,
      hostKey: identity.hostKey,
      storeId: identity.storeId,
      get bootId() {
        return identity.bootId;
      },
      set bootId(v: string) {
        identity = { ...identity, bootId: v };
      },
      get supervisor() {
        return sup;
      },
      set supervisor(v: RealSupervisor) {
        sup = v;
      },
      transport,
      forwardedCounts,
      dropNextCommandReply(operation: string) {
        dropNextOperations.add(operation);
      },
      async drainEvents(runId?: string) {
        return drainDirectEvents(hostId, baseDirect, runId);
      },
      async restartSupervisor(overrides) {
        sup = await sup.restart(overrides);
        identity = await readIdentity(sup);
        return sup;
      },
      async close() {
        abortRuntimeEventConsumer(hostId);
        await sup.stop();
      },
    };
  }

  // Outbound enrollment (WSS or HTTPS poll)
  const genKeys = () => {
    const pair = generateKeyPairSync("ed25519");
    return {
      privateKey: pair.privateKey,
      publicKey: pair.publicKey
        .export({ format: "der", type: "spki" })
        .toString("base64url"),
    };
  };

  const {
    body: { invitation, instanceOrigin },
  } = await issueInvitation(db, actorId, {
    label: `RemoteOp ${mode} ${randomUUID().slice(0, 8)}`,
    owner: { kind: "instance" },
    ttlSeconds: 120,
  });
  const token = enrollRuntime.parseEnrollmentInvitation(invitation);
  assert(token, "Failed to parse enrollment invitation");
  const key = genKeys();
  const enrollAttemptId = randomUUID();
  const challenge = await issueEnrollmentChallenge(db, {
    instanceId: token.instanceId,
    attemptId: enrollAttemptId,
    action: "enroll",
  });
  const regPayload = {
    instanceId: token.instanceId,
    attemptId: enrollAttemptId,
    challengeId: challenge.challengeId,
    hostKey: identity.hostKey,
    storeId: identity.storeId,
    publicKey: key.publicKey,
  };
  const { body: scope } = await redeemInvitation(db, {
    ...regPayload,
    invitation,
    signature: sign(
      null,
      enrollRuntime.enrollmentProofBytes({
        ...regPayload,
        instanceOrigin,
        nonce: challenge.nonce,
        invitationDigest: token.digest,
      }),
      key.privateKey,
    ).toString("base64url"),
  });
  await requireInvitationRedemption(pool, scope.hostId);
  const hostId = scope.hostId;

  async function signProof(payloadWitness: string) {
    const authAttempt = randomUUID();
    const ch = await issueEnrollmentChallenge(db, {
      instanceId: token!.instanceId,
      action: "authenticate",
      attemptId: authAttempt,
    });
    const bytes = enrollRuntime.machineCredentialProofBytes(scope, {
      instanceOrigin,
      action: "authenticate",
      nonce: ch.nonce,
      attemptId: authAttempt,
      challengeId: ch.challengeId,
      payloadWitness,
    });
    return {
      attemptId: authAttempt,
      challengeId: ch.challengeId,
      signature: sign(null, bytes, key.privateKey).toString("base64url"),
    };
  }

  const excludedLegacyTokens = new Set<string>([
    ...(legacy
      ? [
          profileRuntime.WORKSPACE_INTEGRITY,
          profileRuntime.WORKSPACE_RETAINED_DIAGNOSTIC,
        ]
      : []),
    ...(options.omitOperations ?? []),
  ]);
  const negotiatedCaps = [
    ...new Set([
      ...controlRuntime.executionHostWssOperations.filter(
        (op) => !excludedLegacyTokens.has(op),
      ),
      ...Object.values(profileRuntime.connectorCapabilities).filter(
        (cap) => !excludedLegacyTokens.has(cap),
      ),
      ...profileRuntime.workloadTokens.filter(
        (token) => !excludedLegacyTokens.has(token),
      ),
      addrRuntime.CAPABILITY_PROFILE_V2,
      runnerCheckRuntime.PROJECT_RUNNER_CHECK_CAPABILITY,
      facadeRuntime.facadeHttpsProbeCapability,
      objTransferRuntime.MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY,
    ].filter((cap) => !excludedLegacyTokens.has(cap))),
  ];

  const hello = {
    helloVersion: 1 as const,
    instanceId: token.instanceId,
    ...identity,
    supportedWireVersions: [1],
    capabilities: negotiatedCaps,
    ownerSlots,
    ...(mode === "httpsPoll"
      ? {
          transportFallback: {
            reason: "upgrade_unavailable_observed" as const,
            observedStatus: 400,
          },
        }
      : {}),
  };
  const channelMode = mode;

  async function offerSession(): Promise<string> {
    const observation = { ...hello, observationId: randomUUID() };
    const offered = await prepareSessionOffer(
      db,
      scope,
      sessionOfferInput.parse({
        kind: "offer",
        mode: channelMode,
        hello: observation,
        ...(await signProof(
          helloRuntime.helloOfferDigest(channelMode, observation),
        )),
      }),
    );

    assert(
      "offerId" in offered.body,
      "Expected offerId from prepareSessionOffer",
    );

    return offered.body.offerId;
  }

  const gateway = createExecutionHostWssGateway(
    db,
    () => new Client({ connectionString: databaseUrl }),
  );
  const outboundTransport = createOutboundExecutionHostTransport(hostId, gateway);
  if (options.registerLifecycle !== false) {
    registerApplicationLifecycle({
      quiesce: () => {},
      drain: async () => {},
      subscribeExecutionHostReceive: gateway.subscribeReceive,
      ensureHttpsEventConsumer: gateway.ensureHttpsEventConsumer,
      reconcileHttpsBindings: gateway.reconcileHttpsBindings,
      outboundExecutionHostTransport: (id: string) =>
        createOutboundExecutionHostTransport(id, gateway),
    });
  }

  const stagedProjectInputs = new Map<string, Buffer>();
  const projectReceipts = new Map<string, Record<string, unknown>>();

  let restarting = false;

  async function forwardJsonControl(
    payload: { operation: string; arguments: readonly unknown[] },
  ): Promise<{ status: number; body: unknown }> {
    const op = payload.operation;
    forwardedCounts.set(op, (forwardedCounts.get(op) ?? 0) + 1);
    const args = payload.arguments as unknown[];
    const headers: Record<string, string> = {
      [addrRuntime.EXECUTION_HOST_KEY_HEADER]: identity.hostKey,
    };
    let path: string;
    let method: string = "GET";
    let bodyStr: string | undefined;

    switch (op) {
      case "health":
        path = "/health";
        break;
      case "capabilities":
        path = "/capabilities";
        headers[addrRuntime.CAPABILITY_PROFILE_HEADER] = "2";
        headers[addrRuntime.WORKSPACE_GIT_RECOVERY_HEADER] = "1";
        if (!legacy) headers[addrRuntime.OPERATIONAL_WORKSPACE_HEADER] = "1";
        break;
      case "diagnostics":
        path = args[0] ? "/diagnostics?refresh=1" : "/diagnostics";
        break;
      case "listSessionsForRun":
        path = `/sessions?runId=${encodeURIComponent(String(args[0]))}`;
        break;
      case "getCommandReceipt":
        path = `/commands/${encodeURIComponent(String(args[0]))}`;
        break;
      case "getWorkspaceCommandReceipt": {
        const [cid, eid] = args as [string, string | undefined];
        path = `/v1/commands/${encodeURIComponent(cid)}${eid ? `?eventId=${encodeURIComponent(eid)}` : ""}`;
        break;
      }
      case "streamRuntimeEvents": {
        if (restarting) return { status: 503, body: { message: "supervisor restarting" } };
        const [{ streamId, afterSequence }] = args as [
          { streamId: string | null; afterSequence: string | null },
        ];
        // The pair is already enrolled. Pin each SSE request to its host key
        // and discover the stream once, not via a readiness probe per page.
        const endpoint = { url: sup.url, hostKey: identity.hostKey };

        return supervisorWire.withPinnedSupervisorEndpoint(
          endpoint,
          async () => {
            let resolvedStreamId = streamId;

            if (!resolvedStreamId) {
              const status = await supervisorWire.checkSupervisorHealth({
                includeStream: true,
              });

              if (status.kind !== "ready" || !status.health.stream) {
                return { status: 503, body: { message: "stream unavailable" } };
              }
              assert.equal(
                status.health.host?.hostKey,
                endpoint.hostKey,
                "Unexpected event host",
              );
              resolvedStreamId = status.health.stream.streamId;
            }
            const events: unknown[] = [];
            const idle = AbortSignal.timeout(120);

            try {
              for await (const event of supervisorWire.streamRuntimeEvents({
                afterSequence: afterSequence ?? undefined,
                signal: idle,
              })) {
                assert.equal(
                  event.hostKey,
                  endpoint.hostKey,
                  "Unexpected event host",
                );
                assert.equal(
                  event.streamId,
                  resolvedStreamId,
                  "Unexpected event stream",
                );
                events.push(event);
                if (events.length >= 200) break;
              }
            } catch (error) {
              if (!isStreamIdle(error, idle)) throw error;
            }

            return {
              status: 200,
              body: { streamId: resolvedStreamId, events },
            };
          },
        );
      }
      case "acknowledgeRuntimeEvents":
        method = "POST";
        path = "/runtime-events/ack";
        bodyStr = JSON.stringify(args[0]);
        break;
      case "reserveRuntimeObject":
        method = "POST";
        path = "/runtime-objects";
        bodyStr = JSON.stringify(args[0]);
        break;
      case "deleteRuntimeObject":
        method = "DELETE";
        path = `/runtime-objects/${encodeURIComponent(String(args[0]))}`;
        bodyStr = JSON.stringify(args[1]);
        break;
      case "retireCommand":
        method = "POST";
        path = `/commands/${encodeURIComponent(String(args[0]))}/retirement`;
        bodyStr = JSON.stringify(args[1]);
        break;
      case "sendWorkspacePreparation":
        method = "POST";
        path = "/v1/workspaces/prepare";
        bodyStr = JSON.stringify(args[0]);
        break;
      case "sendWorkspaceMaterialization":
        method = "POST";
        path = `/v1/workspaces/${encodeURIComponent(String(args[0]))}/materialization`;
        bodyStr = JSON.stringify(args[1]);
        break;
      case "sendWorkspaceIntegrityCommand": {
        const [handle, req] = args as [
          string,
          { payload: { stage: string } },
        ];
        method = "POST";
        path = `/v1/workspaces/${encodeURIComponent(handle)}/integrity/${req.payload.stage}`;
        bodyStr = JSON.stringify(req);
        break;
      }
      case "stopWorkspacePreparation": {
        const [handle, req] = args as [string | null, unknown];
        method = "POST";
        path =
          handle === null
            ? "/v1/workspaces/prepare/stop"
            : `/v1/workspaces/${encodeURIComponent(handle)}/materialization/stop`;
        bodyStr = JSON.stringify(req);
        break;
      }
      case "sendRetainedWorkspaceCommand": {
        const [cmd] = args as [
          { owner: { workspaceHandle: string }; command: { kind: string } },
        ];
        const base = `/v1/workspaces/${encodeURIComponent(cmd.owner.workspaceHandle)}`;
        if (cmd.command.kind === "workspace.release") {
          method = "DELETE";
          path = base;
        } else {
          method = "POST";
          const action =
            cmd.command.kind === "workspace.preserve"
              ? "preserve"
              : cmd.command.kind === "workspace.sync"
                ? "sync"
                : "publication";
          path = `${base}/${action}`;
        }
        bodyStr = JSON.stringify(cmd);
        break;
      }
      case "createSession":
        method = "POST";
        path = "/sessions";
        if (webOrigin) headers[addrRuntime.WORKLOAD_WEB_ORIGIN_HEADER] = webOrigin;
        bodyStr = JSON.stringify(args[0]);
        break;
      case "deleteSession":
        method = "DELETE";
        path = `/sessions/${encodeURIComponent(String(args[0]))}`;
        bodyStr = JSON.stringify(args[1]);
        break;
      case "startPrompt": {
        const [target, envelope] = args as [string, Record<string, unknown>];
        method = "POST";
        path = `/sessions/${encodeURIComponent(target)}/prompts`;
        bodyStr = JSON.stringify({
          requestVersion: 2,
          ...envelope,
          target: { hostSessionId: target },
        });
        break;
      }
      case "cancelPrompt":
      case "checkpointSession":
      case "steer":
      case "deliverInput": {
        const [target, envelope] = args as [string, unknown];
        const action = {
          cancelPrompt: "cancel",
          checkpointSession: "checkpoint",
          steer: "steer",
          deliverInput: "input",
        }[op];
        method = "POST";
        path = `/sessions/${encodeURIComponent(target)}/${action}`;
        bodyStr = JSON.stringify(envelope);
        break;
      }
      case "getWorkspaceStatus": {
        const [handle, generation] = args;
        method = "GET";
        path = `/v1/workspaces/${encodeURIComponent(String(handle))}/status?generation=${Number(generation)}`;
        break;
      }
      case "resolveWorkspaceRevision": {
        const [repositoryId, ref, pinnedCommit] = args;
        method = "POST";
        path = "/v1/repositories/resolve-revision";
        bodyStr = JSON.stringify({ repositoryId, ref, pinnedCommit });
        break;
      }
      case "listWorkspaceSourceRefs": {
        const [repositoryId, cursor] = args;
        method = "GET";
        path =
          `/v1/repositories/${encodeURIComponent(String(repositoryId))}/refs` +
          (cursor ? `?cursor=${encodeURIComponent(String(cursor))}` : "");
        break;
      }
      case "applyProjectBinding":
        method = "POST";
        path = "/_workload/project-bindings";
        bodyStr = JSON.stringify(args[0]);
        break;
      case "applyCompanyBinding":
        method = "POST";
        path = "/_workload/company-bindings";
        bodyStr = JSON.stringify(args[0]);
        break;
      case "probeCompanyFacade": {
        const probeReq = args[0] as { companyId: string };
        method = "POST";
        path = `/_workload/company-facade/${encodeURIComponent(String(probeReq.companyId))}`;
        if (webOrigin) headers[addrRuntime.WORKLOAD_WEB_ORIGIN_HEADER] = webOrigin;
        bodyStr = JSON.stringify(probeReq);
        break;
      }
      case "checkCompanyRunner": {
        const epochRes = await fetch(
          new URL("/_workload/runner-checks/epoch", sup.url),
          {
            headers: {
              [addrRuntime.EXECUTION_HOST_KEY_HEADER]: identity.hostKey,
            },
          },
        );
        if (epochRes.ok) {
          const epochBody = (await epochRes.json()) as { epoch?: string };
          if (epochBody.epoch) {
            headers["x-maister-runner-epoch"] = epochBody.epoch;
          }
        }
        method = "POST";
        path = "/_workload/company-runner-checks";
        bodyStr = JSON.stringify(args[0]);
        break;
      }
      case "checkProjectRunner": {
        const epochRes = await fetch(
          new URL("/_workload/runner-checks/epoch", sup.url),
          {
            headers: {
              [addrRuntime.EXECUTION_HOST_KEY_HEADER]: identity.hostKey,
            },
          },
        );
        if (epochRes.ok) {
          const epochBody = (await epochRes.json()) as { epoch?: string };
          if (epochBody.epoch) {
            headers["x-maister-runner-epoch"] = epochBody.epoch;
          }
        }
        method = "POST";
        path = "/_workload/runner-checks";
        bodyStr = JSON.stringify(args[0]);
        break;
      }
      case "probeProjectFacade":
        method = "POST";
        path = `/_workload/project-facade/${encodeURIComponent(String(args[0]))}`;
        if (webOrigin) headers[addrRuntime.WORKLOAD_WEB_ORIGIN_HEADER] = webOrigin;
        bodyStr = JSON.stringify(args[1] ?? {});
        break;
      case "prepareMcp":
        method = "POST";
        path = "/mcp/prepare";
        bodyStr = JSON.stringify(args[0]);
        break;
      case "probeProjectMcp": {
        const claim = args[0] as {
          operationId: string;
          hostId: string;
          storeId: string;
          requestDigest: string;
          projection: { objectId: string; sha256: string; byteLength: number };
        };
        const existing = projectReceipts.get(claim.operationId);
        if (existing) {
          return { status: 202, body: existing };
        }
        const rawBytes = stagedProjectInputs.get(claim.projection.objectId);
        if (
          !rawBytes ||
          rawBytes.byteLength !== claim.projection.byteLength ||
          createHash("sha256").update(rawBytes).digest("hex") !==
            claim.projection.sha256
        ) {
          const failed = {
            operationId: claim.operationId,
            hostId: claim.hostId,
            storeId: claim.storeId,
            requestDigest: claim.requestDigest,
            phase: "rejected",
            error: {
              status: 409,
              code: "PRECONDITION",
              reason: "mcp_probe_failed",
            },
          };
          projectReceipts.set(claim.operationId, failed);
          return { status: 202, body: failed };
        }
        const probeRes = await fetch(new URL("/mcp-probe", sup.url), {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [addrRuntime.EXECUTION_HOST_KEY_HEADER]: identity.hostKey,
          },
          body: rawBytes.toString("utf8"),
          signal: AbortSignal.timeout(20_000),
        });
        const probeBody = probeRes.ok
          ? ((await probeRes.json()) as { ok?: boolean })
          : { ok: false };
        const receipt =
          probeRes.ok && probeBody.ok === true
            ? {
                operationId: claim.operationId,
                hostId: claim.hostId,
                storeId: claim.storeId,
                requestDigest: claim.requestDigest,
                phase: "completed",
                result: {
                  objectId: claim.operationId,
                  byteLength: 0,
                  sha256: createHash("sha256").digest("hex"),
                },
              }
            : {
                operationId: claim.operationId,
                hostId: claim.hostId,
                storeId: claim.storeId,
                requestDigest: claim.requestDigest,
                phase: "rejected",
                error: {
                  status: 409,
                  code: "PRECONDITION",
                  reason: "mcp_probe_failed",
                },
              };
        projectReceipts.set(claim.operationId, receipt);
        return { status: 202, body: receipt };
      }
      case "getProjectOperationReceipt": {
        const key = args[0] as {
          operationId: string;
          hostId: string;
          storeId: string;
          requestDigest: string;
        };
        const found = projectReceipts.get(key.operationId);
        if (found) return { status: 200, body: found };
        return { status: 404, body: { code: "NOT_FOUND", message: "No receipt" } };
      }
      case "settleProjectOperation": {
        const key = args[0] as { operationId: string };
        const found = projectReceipts.get(key.operationId);
        if (found) return { status: 200, body: found };
        return { status: 404, body: { code: "NOT_FOUND", message: "No receipt" } };
      }
      case "retireProjectOperation": {
        const key = args[0] as {
          operationId: string;
          hostId: string;
          storeId: string;
          requestDigest: string;
        };
        const retired = {
          operationId: key.operationId,
          hostId: key.hostId,
          storeId: key.storeId,
          requestDigest: key.requestDigest,
          phase: "retired",
        };
        projectReceipts.set(key.operationId, retired);
        stagedProjectInputs.delete(key.operationId);
        return { status: 200, body: retired };
      }
      case "applyCompanyBinding":
        method = "POST";
        path = "/_workload/company-bindings";
        bodyStr = JSON.stringify(args[0]);
        break;
      case "probeCompanyFacade":
        method = "POST";
        path = `/_workload/company-facade/${encodeURIComponent(String(args[0]))}`;
        bodyStr = JSON.stringify(args[1] ?? {});
        break;
      case "checkCompanyRunner":
        method = "POST";
        path = "/_workload/company-runner-checks";
        bodyStr = JSON.stringify(args[0]);
        break;
      default:
        throw new Error(`startRemoteOperationalHostPair: unsupported control operation ${op}`);
    }

    if (bodyStr !== undefined) {
      headers["content-type"] = "application/json";
    }
    const res = await fetch(new URL(path, sup.url), {
      method,
      headers,
      body: bodyStr,
      signal: AbortSignal.timeout(20_000),
    });
    const text = res.status === 204 ? "" : await res.text();
    const parsed = text.length === 0 ? null : JSON.parse(text);
    if (op === "listSessionsForRun" && res.status === 200) {
      return {
        status: res.status,
        body: {
          version: res.headers.get("x-maister-session-ownership-version"),
          records: parsed,
        },
      };
    }
    if ((op === "deliverInput" || op === "steer") && res.status === 200) {
      return {
        status: res.status,
        body: {
          ...(parsed && typeof parsed === "object" ? parsed : {}),
          replayed: res.headers.get("x-maister-command-replayed") === "true",
        },
      };
    }
    return { status: res.status, body: parsed };
  }

  async function putWorkloadUpload(
    envelope: {
      command: { id: string; issuedAt: string };
      fence: { assignmentId: string; assignmentEpoch: number };
      payload: { objectId: string; generation: number; sha256: string; sizeBytes: number };
    },
    bytes: Buffer,
  ): Promise<{ status: number; body: unknown }> {
    const res = await fetch(
      new URL(
        `/runtime-objects/${encodeURIComponent(envelope.payload.objectId)}/content`,
        sup.url,
      ),
      {
        method: "PUT",
        headers: {
          [addrRuntime.EXECUTION_HOST_KEY_HEADER]: identity.hostKey,
          "content-type": "application/octet-stream",
          "content-length": String(envelope.payload.sizeBytes),
          "content-digest": objIntegrityRuntime.objectDigest(envelope.payload.sha256),
          "x-maister-command-id": envelope.command.id,
          "x-maister-command-issued-at": envelope.command.issuedAt,
          "x-maister-assignment-id": envelope.fence.assignmentId,
          "x-maister-assignment-epoch": String(envelope.fence.assignmentEpoch),
          "x-maister-object-generation": String(envelope.payload.generation),
          "x-maister-sha256": envelope.payload.sha256,
        },
        body: new Uint8Array(bytes),
        signal: AbortSignal.timeout(20_000),
      },
    );
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }

  async function getWorkloadObject(
    objectId: string,
    range?: { start: number; end: number } | null,
  ) {
    const res = await fetch(
      new URL(`/runtime-objects/${encodeURIComponent(objectId)}/content`, sup.url),
      {
        method: "GET",
        headers: {
          [addrRuntime.EXECUTION_HOST_KEY_HEADER]: identity.hostKey,
          "accept-encoding": "identity",
          ...(range ? { range: `bytes=${range.start}-${range.end}` } : {}),
        },
        signal: AbortSignal.timeout(20_000),
      },
    );
    const bytes = Buffer.from(await res.arrayBuffer());
    const contentLength = objIntegrityRuntime.parseObjectContentLength(
      res.headers.get("content-length"),
    );
    const headers = {
      contentLength: contentLength ?? bytes.byteLength,
      contentRange: res.headers.get("content-range"),
      contentDigest: res.headers.get("content-digest") ?? "",
      reprDigest: res.headers.get("repr-digest") ?? "",
      etag: res.headers.get("etag") ?? "",
    };
    return { status: res.status, headers, bytes };
  }

  async function forwardProjectWindowTransfer(
    ticket: Parameters<typeof projectTransferRuntime.projectTransferAuthorization>[0],
    privateKey: Parameters<typeof projectTransferRuntime.projectTransferAuthorization>[1],
  ): Promise<{ status: number; body: unknown }> {
    const auth = projectTransferRuntime.projectTransferAuthorization(ticket, privateKey);
    const url =
      "https://maister.local" +
      projectTransferRuntime.projectTransferPath(ticket.ticketId);
    const redeemed = await redeemProjectWindow(
      db,
      new Request(url, { headers: { authorization: auth } }),
      ticket.ticketId,
    );
    if (!redeemed.ok) {
      return { status: redeemed.status, body: null };
    }
    const bytes = Buffer.from(await redeemed.arrayBuffer());
    stagedProjectInputs.set(ticket.objectId, bytes);
    return { status: 204, body: null };
  }

  let httpServer: ReturnType<typeof createServer> | undefined;
  let currentSocket: InstanceType<typeof WebSocket> | undefined;
  const httpsAbort = new AbortController();
  let pollLoop: Promise<void> | undefined;
  let transportFailure: Error | undefined;
  const replies = new Set<Promise<void>>();

  function recordTransportFailure(error: unknown): void {
    transportFailure ??= new Error("Remote operational transport failed", {
      cause: error,
    });
  }

  let disconnectWss: RemoteOperationalHostPair["disconnectWss"];

  async function attachWss(wssUrl: string, offerId: string): Promise<void> {
    const deliveryKey = genKeys();
    const pendingOffers = new Map<
      string,
      ReturnType<typeof objTransferRuntime.readObjectTransferOffer>
    >();
    const activeWssMultiWindow = new Map<
      string,
      {
        cmd?: ReturnType<typeof controlRuntime.readWssCommand>;
        envelope?: Parameters<typeof putWorkloadUpload>[0];
        chunksByOffset: Map<number, Buffer>;
        receivedBytes: number;
        finalized: boolean;
      }
    >();
    async function maybeFinalizeWssMultiWindow(correlationId: string) {
      const state = activeWssMultiWindow.get(correlationId);
      if (!state || state.finalized || !state.cmd || !state.envelope) return;
      if (state.receivedBytes !== state.envelope.payload.sizeBytes) return;
      state.finalized = true;
      activeWssMultiWindow.delete(correlationId);
      const assembled = Buffer.alloc(state.envelope.payload.sizeBytes);
      for (const [offset, buf] of state.chunksByOffset) {
        buf.copy(assembled, offset);
      }
      const result = await putWorkloadUpload(state.envelope, assembled);
      if (wssClient.readyState === WebSocket.OPEN) {
        wssClient.send(
          JSON.stringify({
            kind: "reply",
            sessionId: state.cmd.sessionId,
            generation: state.cmd.generation,
            correlationId: state.cmd.correlationId,
            payload: { operation: "uploadRuntimeObject", result },
          }),
        );
      }
    }

    const wssClient = new WebSocket(wssUrl, controlRuntime.EXECUTION_HOST_CONTROL_PROTOCOL, {
      headers: { authorization: `Bearer eho1.${offerId}` },
    });
    currentSocket = wssClient;
    const openPromise = new Promise<void>((resolve, reject) => {
      wssClient.once("open", () => resolve());
      wssClient.once("error", reject);
    });
    wssClient.on("message", (raw) => {
      const reply = (async () => {
        const frame = JSON.parse(raw.toString("utf8"));
        if (frame.kind === "ready") return;
        if (frame.kind === "transfer") {
          const offer = objTransferRuntime.readObjectTransferOffer(frame);
          pendingOffers.set(offer.correlationId, offer);
          return;
        }
        if (frame.kind === "window_offer") {
          const offer = objTransferRuntime.readObjectWindowOffer(frame);
          const dataSocket = new WebSocket(wssUrl, objTransferRuntime.OBJECT_DATA_PROTOCOL, {
            headers: {
              authorization: objTransferRuntime.objectWindowWssAuthorization(
                offer,
                deliveryKey.privateKey,
              ),
            },
          });
          const chunks: Buffer[] = [];
          await new Promise<void>((resolve, reject) => {
            dataSocket.on("message", (chunk) => {
              chunks.push(
                Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as ArrayBuffer),
              );
            });
            dataSocket.once("close", () => resolve());
            dataSocket.once("error", reject);
          });
          const winBuf = Buffer.concat(chunks);
          assert.equal(
            winBuf.byteLength,
            offer.payload.length,
            "WSS multi-window byte count mismatch",
          );
          let state = activeWssMultiWindow.get(offer.correlationId);
          if (!state) {
            state = {
              chunksByOffset: new Map(),
              receivedBytes: 0,
              finalized: false,
            };
            activeWssMultiWindow.set(offer.correlationId, state);
          }
          const offsetNum = Number(offer.payload.offset);
          if (!state.chunksByOffset.has(offsetNum)) {
            state.chunksByOffset.set(offsetNum, winBuf);
            state.receivedBytes += winBuf.byteLength;
          }
          if (wssClient.readyState === WebSocket.OPEN) {
            wssClient.send(
              JSON.stringify({
                kind: "window_ack",
                sessionId: offer.sessionId,
                generation: offer.generation,
                correlationId: offer.correlationId,
                payload: {
                  attemptId: offer.payload.attemptId,
                  transferId: offer.payload.transferId,
                  windowIndex: offer.payload.windowIndex,
                  offset: offer.payload.offset,
                  length: offer.payload.length,
                  windowSha256: offer.payload.windowSha256,
                  status: "accepted" as const,
                },
              }),
            );
          }
          await maybeFinalizeWssMultiWindow(offer.correlationId);
          return;
        }
        const cmd = controlRuntime.readWssCommand(frame);
        const op = cmd.payload.operation;
        if (op === "uploadRuntimeObject") {
          forwardedCounts.set(op, (forwardedCounts.get(op) ?? 0) + 1);
          const offer = pendingOffers.get(cmd.correlationId);
          if (!offer) {
            let state = activeWssMultiWindow.get(cmd.correlationId);
            if (!state) {
              state = {
                chunksByOffset: new Map(),
                receivedBytes: 0,
                finalized: false,
              };
              activeWssMultiWindow.set(cmd.correlationId, state);
            }
            state.cmd = cmd;
            state.envelope = cmd.payload.arguments[0] as Parameters<
              typeof putWorkloadUpload
            >[0];
            await maybeFinalizeWssMultiWindow(cmd.correlationId);
            return;
          }
          pendingOffers.delete(cmd.correlationId);
          const dataSocket = new WebSocket(wssUrl, objTransferRuntime.OBJECT_DATA_PROTOCOL, {
            headers: {
              authorization: objTransferRuntime.objectDataAuthorization(
                offer,
                deliveryKey.privateKey,
              ),
            },
          });
          const chunks: Buffer[] = [];
          await new Promise<void>((resolve, reject) => {
            dataSocket.on("message", (chunk) => {
              chunks.push(
                Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as ArrayBuffer),
              );
            });
            dataSocket.once("close", () => resolve());
            dataSocket.once("error", reject);
          });
          const result = await putWorkloadUpload(
            cmd.payload.arguments[0] as Parameters<typeof putWorkloadUpload>[0],
            Buffer.concat(chunks),
          );
          wssClient.send(
            JSON.stringify({
              kind: "reply",
              sessionId: cmd.sessionId,
              generation: cmd.generation,
              correlationId: cmd.correlationId,
              payload: { operation: op, result },
            }),
          );
          return;
        }
        if (op === "openRuntimeObjectContent") {
          forwardedCounts.set(op, (forwardedCounts.get(op) ?? 0) + 1);
          const offer = pendingOffers.get(cmd.correlationId);
          pendingOffers.delete(cmd.correlationId);
          assert(offer, "Missing WSS openRuntimeObjectContent transfer offer");
          const [objectId, range] = cmd.payload.arguments as [
            string,
            { start: number; end: number } | null | undefined,
          ];
          const obj = await getWorkloadObject(objectId, range);
          const dataSocket = new WebSocket(wssUrl, objTransferRuntime.OBJECT_DATA_PROTOCOL, {
            headers: {
              authorization: objTransferRuntime.objectDataAuthorization(
                offer,
                deliveryKey.privateKey,
              ),
            },
          });
          await once(dataSocket, "open");
          wssClient.send(
            JSON.stringify({
              kind: "reply",
              sessionId: cmd.sessionId,
              generation: cmd.generation,
              correlationId: cmd.correlationId,
              payload: {
                operation: op,
                result: { status: obj.status, body: obj.headers },
              },
            }),
          );
          for (const frameBuf of objTransferRuntime.objectDataFrames(obj.bytes)) {
            await new Promise<void>((resolve, reject) => {
              dataSocket.send(frameBuf, { binary: true }, (err) =>
                err ? reject(err) : resolve(),
              );
            });
          }
          dataSocket.close(1000);
          return;
        }
        if (op === "transferProjectWindow") {
          forwardedCounts.set(op, (forwardedCounts.get(op) ?? 0) + 1);
          const ticket = cmd.payload.arguments[0] as Parameters<
            typeof projectTransferRuntime.projectTransferAuthorization
          >[0];
          const result = await forwardProjectWindowTransfer(
            ticket,
            deliveryKey.privateKey,
          );
          if (wssClient.readyState === WebSocket.OPEN) {
            wssClient.send(
              JSON.stringify({
                kind: "reply",
                sessionId: cmd.sessionId,
                generation: cmd.generation,
                correlationId: cmd.correlationId,
                payload: { operation: op, result },
              }),
            );
          }
          return;
        }

        const result = await forwardJsonControl(cmd.payload);
        if (dropNextOperations.delete(op)) {
          return;
        }
        if (wssClient.readyState === WebSocket.OPEN) {
          wssClient.send(
            JSON.stringify({
              kind: "reply",
              sessionId: cmd.sessionId,
              generation: cmd.generation,
              correlationId: cmd.correlationId,
              payload: { operation: op, result },
            }),
          );
        }
      })().catch(recordTransportFailure);

      replies.add(reply);
      void reply.then(() => replies.delete(reply));
    });
    await openPromise;

    let attachmentId: string | undefined;
    for (let i = 0; i < 50; i += 1) {
      const { rows } = await pool.query<{ attachment_id: string }>(
        "SELECT attachment_id FROM execution_host_session_offers WHERE id = $1 AND attachment_id IS NOT NULL",
        [offerId],
      );
      if (rows.length === 1) {
        attachmentId = rows[0].attachment_id;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert(attachmentId, "WSS attachment was not recorded for offer");
    const activateBody = {
      kind: "activate" as const,
      offerId,
      successorPublicKey: deliveryKey.publicKey,
      attachmentId,
    };
    const activateDigest = createHash("sha256")
      .update(cmdJsonRuntime.canonicalCommandJson(activateBody))
      .digest("hex");
    await activateDeliverySession(db, scope, {
      ...activateBody,
      ...(await signProof(activateDigest)),
    });
  }

  if (mode === "wss") {
    httpServer = createServer();
    httpServer.on("upgrade", (req, socket, head) => {
      void gateway.upgrade(req, socket, head);
    });
    await new Promise<void>((resolve) =>
      httpServer!.listen(0, "127.0.0.1", resolve),
    );
    const addr = httpServer.address();
    assert(addr && typeof addr !== "string", "No WSS listen address");
    const wssUrl = `ws://127.0.0.1:${addr.port}${EXECUTION_HOST_WSS_PATH}`;

    await attachWss(wssUrl, await offerSession());
    disconnectWss = async () => {
      const socket = currentSocket;
      const prior = await readActiveDeliveryLease(db, hostId);

      assert(
        socket && socket.readyState === WebSocket.OPEN && prior,
        "Missing live WSS attachment",
      );
      const closed = once(socket, "close", {
        signal: AbortSignal.timeout(10_000),
      });

      socket.close();
      await closed;
      await poll(
        async () => ((await readActiveDeliveryLease(db, hostId)) ? null : true),
        10_000,
        "WSS delivery retirement for " + hostId,
        25,
      );

      return async () => {
        assert.equal(currentSocket, socket, "WSS connection already replaced");
        await attachWss(wssUrl, await offerSession());
        const next = await refreshCapabilities();

        assert(
          next.generation > prior.generation,
          "WSS generation did not advance",
        );
        assert.notEqual(next.attachmentId, prior.attachmentId);
      };
    };
  } else {
    const offerId = await offerSession();
    // httpsPoll mode
    const deliveryKey = genKeys();
    const activateBody = {
      kind: "activate" as const,
      offerId,
      successorPublicKey: deliveryKey.publicKey,
    };
    const activateDigest = createHash("sha256")
      .update(cmdJsonRuntime.canonicalCommandJson(activateBody))
      .digest("hex");
    const active = await activateDeliverySession(db, scope, {
      ...activateBody,
      ...(await signProof(activateDigest)),
    });
    const deliveryScope = {
      sessionId: active.sessionId,
      generation: active.generation,
    };

    pollLoop = (async () => {
      let prevNonce: string | undefined;
      const activeHttpsMultiWindow = new Map<
        string,
        {
          cmd: ReturnType<typeof controlRuntime.readWssCommand>;
          envelope: Parameters<typeof putWorkloadUpload>[0];
          chunksByOffset: Map<number, Buffer>;
          receivedBytes: number;
        }
      >();
      while (!httpsAbort.signal.aborted) {
        const pollNonce = randomUUID();
        const recvBody = {
          ...deliveryScope,
          pollNonce,
          ...(prevNonce ? { previousPollNonce: prevNonce } : {}),
        };
        const recvAuth = httpProofRuntime.deliveryAuthorization(
          deliveryScope,
          "receive",
          Date.now(),
          recvBody,
          deliveryKey.privateKey,
        );
        let batch: Awaited<ReturnType<typeof receiveHttpsFrames>>;
        try {
          batch = await receiveHttpsFrames(db, recvAuth, recvBody, httpsAbort.signal);
        } catch (error) {
          if (!httpsAbort.signal.aborted) throw error;
          break;
        }
        prevNonce = pollNonce;
        if (!batch || batch.frames.length === 0) continue;

        const offers = new Map<
          string,
          ReturnType<typeof objTransferRuntime.readObjectTransferOffer>
        >();
        const windowOffers: ReturnType<
          typeof objTransferRuntime.readObjectWindowOffer
        >[] = [];
        const commands: ReturnType<typeof controlRuntime.readWssCommand>[] = [];
        for (const frame of batch.frames) {
          if (frame && typeof frame === "object" && "kind" in frame && frame.kind === "transfer") {
            const offer = objTransferRuntime.readObjectTransferOffer(frame);
            offers.set(offer.correlationId, offer);
          } else if (
            frame &&
            typeof frame === "object" &&
            "kind" in frame &&
            frame.kind === "window_offer"
          ) {
            windowOffers.push(objTransferRuntime.readObjectWindowOffer(frame));
          } else {
            commands.push(controlRuntime.readWssCommand(frame));
          }
        }

        const replies: unknown[] = [];
        const deferredFinalReplies: unknown[] = [];
        for (const cmd of commands) {
          const op = cmd.payload.operation;
          if (op === "uploadRuntimeObject") {
            forwardedCounts.set(op, (forwardedCounts.get(op) ?? 0) + 1);
            const offer = offers.get(cmd.correlationId);
            if (!offer) {
              activeHttpsMultiWindow.set(cmd.correlationId, {
                cmd,
                envelope: cmd.payload.arguments[0] as Parameters<
                  typeof putWorkloadUpload
                >[0],
                chunksByOffset: new Map(),
                receivedBytes: 0,
              });
              continue;
            }
            const envArg = cmd.payload.arguments[0] as Parameters<typeof putWorkloadUpload>[0];
            const { generation, sha256, sizeBytes } = envArg.payload;
            const etag = objIntegrityRuntime.objectEtag(generation, sha256);
            const range = sizeBytes ? `bytes=0-${sizeBytes - 1}` : null;
            const dlAuth = objTransferRuntime.objectHttpsDownloadAuthorization(
              offer,
              range,
              etag,
              deliveryKey.privateKey,
            );
            const dlReq = new Request("https://maister.local/transfer", {
              method: "GET",
              headers: {
                authorization: dlAuth,
                "if-match": etag,
                ...(range ? { range } : {}),
              },
            });
            const downloaded = await downloadHttpsInputRange(
              db,
              dlReq,
              offer.payload.transferId,
            );
            const result = await putWorkloadUpload(envArg, downloaded.bytes);
            replies.push({
              kind: "reply",
              sessionId: cmd.sessionId,
              generation: cmd.generation,
              correlationId: cmd.correlationId,
              payload: { operation: op, result },
            });
            continue;
          }
          if (op === "openRuntimeObjectContent") {
            forwardedCounts.set(op, (forwardedCounts.get(op) ?? 0) + 1);
            const offer = offers.get(cmd.correlationId);
            assert(offer, "Missing HTTPS openRuntimeObjectContent transfer offer");
            const [objectId, range] = cmd.payload.arguments as [
              string,
              { start: number; end: number } | null | undefined,
            ];
            const obj = await getWorkloadObject(objectId, range);
            const upAuth = objTransferRuntime.objectHttpsUploadAuthorization(
              offer,
              obj.headers,
              deliveryKey.privateKey,
            );
            const upReq = new Request("https://maister.local/transfer", {
              method: "PUT",
              headers: {
                authorization: upAuth,
                "content-type": "application/octet-stream",
                "content-length": String(obj.headers.contentLength),
                "content-digest": obj.headers.contentDigest,
                "repr-digest": obj.headers.reprDigest,
                etag: obj.headers.etag,
                "if-match": obj.headers.etag,
                ...(obj.headers.contentRange
                  ? { "content-range": obj.headers.contentRange }
                  : {}),
              },
              body: new Uint8Array(obj.bytes),
            });
            await uploadHttpsObjectRange(db, upReq, offer.payload.transferId);
            replies.push({
              kind: "reply",
              sessionId: cmd.sessionId,
              generation: cmd.generation,
              correlationId: cmd.correlationId,
              payload: {
                operation: op,
                result: { status: obj.status, body: obj.headers },
              },
            });
            continue;
          }
          if (op === "transferProjectWindow") {
            forwardedCounts.set(op, (forwardedCounts.get(op) ?? 0) + 1);
            const ticket = cmd.payload.arguments[0] as Parameters<
              typeof projectTransferRuntime.projectTransferAuthorization
            >[0];
            const result = await forwardProjectWindowTransfer(
              ticket,
              deliveryKey.privateKey,
            );
            replies.push({
              kind: "reply",
              sessionId: cmd.sessionId,
              generation: cmd.generation,
              correlationId: cmd.correlationId,
              payload: { operation: op, result },
            });
            continue;
          }

          const result = await forwardJsonControl(cmd.payload);
          if (dropNextOperations.delete(op)) {
            continue;
          }
          replies.push({
            kind: "reply",
            sessionId: cmd.sessionId,
            generation: cmd.generation,
            correlationId: cmd.correlationId,
            payload: { operation: op, result },
          });
        }

        for (const winOffer of windowOffers) {
          const state = activeHttpsMultiWindow.get(winOffer.correlationId);
          assert(state, "Missing HTTPS multi-window upload state for window_offer");
          const offsetNum = Number(winOffer.payload.offset);
          const expected = objTransferRuntime.buildWindowDownloadHeaders({
            offset: offsetNum,
            length: winOffer.payload.length,
            totalLength: state.envelope.payload.sizeBytes,
            generation: state.envelope.payload.generation,
            windowSha256: winOffer.payload.windowSha256,
            objectSha256: state.envelope.payload.sha256,
          });
          const dlAuth = objTransferRuntime.objectWindowDownloadAuthorization(
            winOffer,
            expected.range,
            expected.etag,
            deliveryKey.privateKey,
          );
          const dlReq = new Request("https://maister.local/transfer", {
            method: "GET",
            headers: {
              authorization: dlAuth,
              "if-match": expected.etag,
              ...(expected.range ? { range: expected.range } : {}),
            },
          });
          const downloaded = await downloadHttpsInputRange(
            db,
            dlReq,
            winOffer.payload.transferId,
          );
          if (!state.chunksByOffset.has(offsetNum)) {
            state.chunksByOffset.set(offsetNum, downloaded.bytes);
            state.receivedBytes += downloaded.bytes.byteLength;
          }
          replies.push({
            kind: "window_ack",
            sessionId: deliveryScope.sessionId,
            generation: deliveryScope.generation,
            correlationId: winOffer.correlationId,
            payload: {
              attemptId: winOffer.payload.attemptId,
              transferId: winOffer.payload.transferId,
              windowIndex: winOffer.payload.windowIndex,
              offset: winOffer.payload.offset,
              length: winOffer.payload.length,
              windowSha256: winOffer.payload.windowSha256,
              status: "accepted" as const,
            },
          });
          if (state.receivedBytes === state.envelope.payload.sizeBytes) {
            activeHttpsMultiWindow.delete(winOffer.correlationId);
            const assembled = Buffer.alloc(state.envelope.payload.sizeBytes);
            for (const [off, buf] of state.chunksByOffset) {
              buf.copy(assembled, off);
            }
            const result = await putWorkloadUpload(state.envelope, assembled);
            deferredFinalReplies.push({
              kind: "reply",
              sessionId: state.cmd.sessionId,
              generation: state.cmd.generation,
              correlationId: state.cmd.correlationId,
              payload: { operation: "uploadRuntimeObject", result },
            });
          }
        }

        if (replies.length > 0) {
          const sendBody = { ...deliveryScope, frames: replies };
          const sendAuth = httpProofRuntime.deliveryAuthorization(
            deliveryScope,
            "send",
            Date.now(),
            sendBody,
            deliveryKey.privateKey,
          );
          await acceptHttpsFrames(db, sendAuth, sendBody);
        }
        if (deferredFinalReplies.length > 0) {
          const sendBody = { ...deliveryScope, frames: deferredFinalReplies };
          const sendAuth = httpProofRuntime.deliveryAuthorization(
            deliveryScope,
            "send",
            Date.now(),
            sendBody,
            deliveryKey.privateKey,
          );
          await acceptHttpsFrames(db, sendAuth, sendBody);
        }
      }
    })().catch(recordTransportFailure);
  }

  async function refreshCapabilities() {
    // Run real outbound capability refresh over the active WSS/HTTPS poll channel so
    // execution_hosts.capabilities (workspaceProtocol, operationalWorkspace, capabilityEvidence) is committed.
    const activeLease = await readActiveDeliveryLease(db, hostId);

    assert(activeLease, "Expected active delivery lease after activation");
    const capRead = await gateway.read(hostId, {
      operation: "capabilities",
      arguments: [],
    });

    assert.equal(
      capRead.status,
      200,
      `Failed to read capabilities over ${mode}: status ${capRead.status}`,
    );
    const refreshed = await applyOutboundCapabilityRefresh(
      db,
      activeLease,
      capRead.body,
    );

    assert(
      refreshed.applied,
      `Capability refresh failed over ${mode}: ${refreshed.applied ? "" : refreshed.reason}`,
    );

    return activeLease;
  }

  await refreshCapabilities();

  return {
    mode,
    disconnectWss,
    hostId,
    hostKey: identity.hostKey,
    storeId: identity.storeId,
    get bootId() {
      return identity.bootId;
    },
    set bootId(v: string) {
      identity = { ...identity, bootId: v };
    },
    get supervisor() {
      return sup;
    },
    set supervisor(v: RealSupervisor) {
      sup = v;
    },
    transport: outboundTransport,
    forwardedCounts,
    dropNextCommandReply(operation: string) {
      dropNextOperations.add(operation);
    },
    async drainEvents(runId?: string) {
      if (transportFailure) throw transportFailure;
      // Both outbound transports own their authenticated consumer and ACK
      // lease. A concurrent direct reader can replay from the stream floor.
      return projectReceivedEvents(hostId, runId);
    },
    async restartSupervisor(overrides) {
      // Finish the active SSE read before stopping its physical HTTP server.
      // New reads see the maintenance boundary until the new boot is ready.
      restarting = true;
      try {
        await Promise.all(replies);
        if (transportFailure) throw transportFailure;
        sup = await sup.restart(overrides);
        identity = await readIdentity(sup);
        return sup;
      } finally {
        restarting = false;
      }
    },
    async close() {
      await using shutdown = new AsyncDisposableStack();

      shutdown.defer(() => sup.stop());
      shutdown.defer(() => gateway.shutdown());
      const server = httpServer;

      if (server) {
        shutdown.defer(
          () =>
            new Promise<void>((resolve, reject) =>
              server.close((error) => (error ? reject(error) : resolve())),
            ),
        );
      }
      currentSocket?.close();
      httpsAbort.abort();
      await pollLoop;
      await Promise.all(replies);
      if (transportFailure) throw transportFailure;
    },
  };
}

/** Register an application lifecycle routing outbound host transports across multiple live test pairs (Host B + Host C). */
export async function registerMultiHostOperationalLifecycle(
  pairs: readonly RemoteOperationalHostPair[],
): Promise<void> {
  const { registerApplicationLifecycle } = await import("@/lib/server-lifecycle");
  const byHostId = new Map(pairs.map((p) => [p.hostId, p]));
  registerApplicationLifecycle({
    quiesce: () => {},
    drain: async () => {},
    outboundExecutionHostTransport: (id: string) => {
      const match = byHostId.get(id);
      if (!match) {
        throw new Error(`No test outbound transport registered for host ${id}`);
      }
      return match.transport;
    },
  });
}
