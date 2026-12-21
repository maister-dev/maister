import type { MachineCredentialScope } from "../../../runtime/execution-host-enrollment";
import type { KeyObject } from "node:crypto";
import type { ConnectorState } from "./state";
import type { WorkloadProfile } from "../workload-profile";
import type { SupervisorRelease } from "../release-manifest";
import type { OperationProfile } from "../../../runtime/execution-host-profile";
import type {
  ExecutionHostFallback,
  ExecutionHostHello,
  ExecutionHostMode,
} from "../../../runtime/execution-host-hello";

import {
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  randomUUID,
  sign,
} from "node:crypto";
import { Agent } from "node:https";
import { setTimeout as scheduleTimeout } from "node:timers";
import { setTimeout } from "node:timers/promises";

import pino from "pino";
import { WebSocket } from "ws";
import { z } from "zod";

import { canonicalCommandJson } from "../../../runtime/command-json";
import {
  currentSessionAuthorization,
  deliveryHandoverProofBytes,
  executionHostCurrentSessionPath,
} from "../../../runtime/execution-host-http-proof";
import {
  machineCredentialProofBytes,
  machineProofAuthorization,
} from "../../../runtime/execution-host-enrollment";
import {
  EXECUTION_HOST_SESSION_OFFER_TTL_MS,
  executionHostModes,
  helloOfferDigest,
} from "../../../runtime/execution-host-hello";
import {
  EXECUTION_HOST_CONTROL_PROTOCOL,
  effectiveExecutionHostOperations,
} from "../../../runtime/execution-host-control";
import {
  connectorCapabilities,
  EXECUTION_ISOLATION,
  intersectWorkloadProfile,
  MAX_HOST_OPERATIONS,
  validNegotiation,
  workloadTokens,
} from "../../../runtime/execution-host-profile";
import { executionHostPollReadOperations } from "../../../runtime/execution-host-reads";
import { readInstalledSupervisorRelease } from "../release-manifest";
import { ownConnectorGeneration } from "./generation";
import { artifactExecutionProfile, artifactWireVersions } from "../artifact-execution-profile";

import {
  challengeShape,
  ConnectorRequestError,
  ConnectorTlsError,
  isConnectorCertificateError,
  post,
  readConnectorReply,
  readWorkloadProfile,
  retryCredentialExchange,
  RetryableEnrollmentError,
  workloadIdentity,
} from "./enrollment";
import { observeProcessEnvironment } from "./environment";
import { runHttpsControlChannel } from "./poll-channel";
import { bindWorkloadControl, executeWorkloadControl } from "./read-dispatch";
import { createLocalSlotAdmission, reconcileStoppedAdmission } from "./slot-admission";
import {
  connectorDirectory,
  readConnectorFallback,
  readConnectorState,
  saveConnectorFallback,
  saveConnectorLeaseStatus,
} from "./state";

const log = pino({ name: "execution-host-connector" });
const operations = z.array(z.string().min(1).max(128)).max(MAX_HOST_OPERATIONS)
  .refine((names) => new Set(names).size === names.length);
const offerShape = z.strictObject({
  kind: z.literal("offer"),
  mode: z.enum(executionHostModes),
  offerId: z.uuid(),
  expiresAt: z.iso.datetime(),
  negotiatedWireVersion: z.number().int(),
  effectiveOperations: operations,
});
const activeShape = z.strictObject({
  kind: z.literal("active"),
  sessionId: z.uuid(),
  generation: z.string().regex(/^[1-9][0-9]{0,18}$/u),
  activeMode: z.enum(executionHostModes),
  negotiatedWireVersion: z.number().int(),
  effectiveOperations: operations,
  heartbeatInterval: z.number().int().positive(),
  serverTime: z.iso.datetime(),
});

class WssUpgradeUnavailable extends Error {
  constructor(
    readonly status?: number,
    cause?: Error,
  ) {
    super(
      status
        ? `WebSocket Upgrade refused (HTTP ${status})`
        : "WebSocket Upgrade ended without a response",
      { cause },
    );
  }
}

const proxyRefusals = new Set([
  200, 400, 403, 404, 405, 426, 501, 502, 503, 504,
]);
const pollHoldDownMs = 5 * 60_000;
const probeSeparationMs = 30_000;
const maxProbeBackoffMs = 60 * 60_000;
const upgradeFailure = z.object({
  reason: z.string().regex(/^[a-z0-9_]{1,128}$/u),
});

function isCredentialRefusal(error: unknown): error is ConnectorRequestError {
  return error instanceof ConnectorRequestError && (error.status === 401 || error.status === 403);
}

export class ConnectorTerminalError extends Error {
  constructor(readonly reason: string) {
    super(`Connector requires operator action (${reason})`);
  }
}

function isTerminalChannelError(error: unknown): boolean {
  return (
    error instanceof ConnectorTlsError ||
    (error instanceof ConnectorRequestError && (
      error.status === 400 ||
      error.status === 426 ||
      error.reason === "workload_store_conflict"
    ))
  );
}

async function signedSessionRequest(
  origin: string,
  scope: MachineCredentialScope,
  signingKey: string,
  body: Readonly<Record<string, unknown>>,
  payloadWitness: string,
  attemptId: string = randomUUID(),
): Promise<unknown> {
  const action = "authenticate";
  const key = createPrivateKey({
    key: Buffer.from(signingKey, "base64url"),
    format: "der",
    type: "pkcs8",
  });
  return retryCredentialExchange(scope.instanceId, async () => {
    const proof = challengeShape.safeParse(
      await post(origin, "challenge", {
        instanceId: scope.instanceId,
        attemptId,
        action,
      }),
    );
    if (!proof.success || proof.data.instanceId !== scope.instanceId)
      throw new Error(
        "Session challenge did not match the configured instance",
      );
    const { challengeId, nonce } = proof.data;
    const signature = sign(
      null,
      machineCredentialProofBytes(scope, {
        instanceOrigin: origin,
        action,
        challengeId,
        nonce,
        attemptId,
        payloadWitness,
      }),
      key,
    ).toString("base64url");
    return post(
      origin,
      "sessions",
      {
        ...body,
        attemptId,
        challengeId,
        signature,
      },
      machineProofAuthorization(scope),
    );
  });
}

type SocketCandidate = Awaited<ReturnType<typeof preferredSocket>>;
type ActiveSession = z.infer<typeof activeShape>;
type DeliverySession = Readonly<{
  active: ActiveSession;
  privateKey: KeyObject;
  credentialGeneration: string;
}>;

async function recoverActivation(
  origin: string,
  scope: MachineCredentialScope,
  attemptId: string,
  serverTimeMs: number,
  key: KeyObject,
): Promise<unknown> {
  const response = await fetch(
    new URL(executionHostCurrentSessionPath, origin),
    {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(5_000),
      headers: {
        authorization: currentSessionAuthorization(
          { instanceId: scope.instanceId, hostId: scope.hostId, attemptId },
          serverTimeMs,
          key,
        ),
      },
    },
  ).catch((error: unknown) => {
    if (isConnectorCertificateError(error))
      throw new ConnectorTlsError(
        `Current delivery session lookup failed TLS validation for ${origin}`,
      );
    throw error;
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new ConnectorRequestError(
      response.status,
      "delivery_session_not_current",
      "sessions/current",
    );
  }
  return readConnectorReply(response);
}

async function activateConnectorSession(
  input: Readonly<{
    origin: string;
    scope: MachineCredentialScope;
    credentialKey: string;
    hostKey: string;
    mode: ExecutionHostMode;
    offer: z.infer<typeof offerShape>;
    connection?: SocketCandidate;
    previous?: DeliverySession;
    directory: string;
    advertisedSlots: number;
  }>,
): Promise<DeliverySession> {
  const {
    origin,
    scope,
    credentialKey,
    hostKey,
    mode,
    offer: { offerId },
    connection,
    previous,
  } = input;
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const successorPublicKey = publicKey
    .export({ type: "spki", format: "der" })
    .toString("base64url");
  const base = {
    offerId,
    successorPublicKey,
    ...(connection ? { attachmentId: connection.attachmentId } : {}),
  };
  const activation =
    previous?.credentialGeneration === scope.credentialGeneration
      ? {
          kind: "handover",
          ...base,
          expectedGeneration: previous.active.generation,
          previousProof: sign(
            null,
            deliveryHandoverProofBytes({
              ...base,
              instanceId: scope.instanceId,
              hostId: scope.hostId,
              current: previous.active,
            }),
            previous.privateKey,
          ).toString("base64url"),
        }
      : { kind: "activate", ...base };
  const attemptId = randomUUID();
  const offerClock =
    Date.parse(input.offer.expiresAt) -
    EXECUTION_HOST_SESSION_OFFER_TTL_MS -
    performance.now();
  const ready = signedSessionRequest(
    origin,
    scope,
    credentialKey,
    activation,
    createHash("sha256").update(canonicalCommandJson(activation)).digest("hex"),
    attemptId,
  )
    .catch(async (error: unknown) => {
      if (!(error instanceof RetryableEnrollmentError)) throw error;
      log.warn(
        { hostId: scope.hostId, attemptId },
        "recovering an unconfirmed delivery activation",
      );
      return recoverActivation(
        origin,
        scope,
        attemptId,
        offerClock + performance.now(),
        privateKey,
      );
    })
    .then((value) => {
      const active = activeShape.parse(value);
      if (active.activeMode !== mode || !validNegotiation(input.offer, active))
        throw new ConnectorRequestError(409, "session_profile_mismatch", "activation");
      log.info({
        hostId: scope.hostId, generation: active.generation, mode,
        wireVersion: active.negotiatedWireVersion, operationCount: active.effectiveOperations.length,
        variants: workloadTokens.filter((token) => active.effectiveOperations.includes(token)),
      }, "execution host profile activated");
      return active;
    });
  if (connection) {
    const admission = ready.then((active) => createLocalSlotAdmission({
      active, privateKey, directory: input.directory, advertisedSlots: input.advertisedSlots,
      hostId: scope.hostId, origin,
    }));
    void admission.catch(() => undefined);
    bindWorkloadControl(
      connection.socket,
      ready,
      hostKey,
      { origin, privateKey },
      async (command, signal) => (await admission)(command, signal),
    );
  }
  const active = await ready;
  log.info(
    {
      hostId: scope.hostId,
      sessionId: active.sessionId,
      generation: active.generation,
      mode,
    },
    "execution host connected",
  );
  return {
    active,
    privateKey,
    credentialGeneration: scope.credentialGeneration,
  };
}

async function connectSocket(
  origin: string,
  offerId: string,
  signal: AbortSignal,
) {
  const url = new URL("/api/execution-host/v1/channel", origin);
  url.protocol = "wss:";
  signal.throwIfAborted();
  const agent = new Agent({ proxyEnv: process.env });
  const socket = new WebSocket(url, EXECUTION_HOST_CONTROL_PROTOCOL, {
    agent,
    headers: { authorization: `Bearer eho1.${offerId}` },
    handshakeTimeout: 4500,
    perMessageDeflate: false,
    maxPayload: 1024 * 1024,
    followRedirects: false,
  });
  const closed = new Promise<void>((resolve) =>
    socket.once("close", () => resolve()),
  );
  const onAbort = (): void => socket.terminate();
  signal.addEventListener("abort", onAbort, { once: true });
  void closed.then(() => {
    signal.removeEventListener("abort", onAbort);
    agent.destroy();
  });
  socket.on("error", (error) =>
    log.warn({ errorType: error.name }, "execution host socket failed"),
  );
  try {
    const attachmentId = await new Promise<string>((resolve, reject) => {
      let attached: string | undefined;
      socket.once("upgrade", (response) => {
        const header = response.headers["x-maister-attachment-id"];
        if (typeof header === "string" && z.uuid().safeParse(header).success)
          attached = header;
      });
      socket.once("open", () =>
        attached
          ? resolve(attached)
          : reject(new Error("Gateway provided no WSS attachment identifier")),
      );
      socket.once("error", reject);
      socket.once("close", () =>
        reject(new Error("Gateway closed the WSS attachment during upgrade")),
      );
      socket.once("unexpected-response", (request, response) => {
        const status = response.statusCode ?? 0;
        const classify = (text: string): void => {
          let reason: string | undefined;
          try {
            const parsed = upgradeFailure.safeParse(JSON.parse(text));
            if (parsed.success) reason = parsed.data.reason;
          } catch {
            // Intercepting proxies can return plain text or HTML.
          }
          if (proxyRefusals.has(status) && !reason)
            reject(new WssUpgradeUnavailable(status));
          else reject(new ConnectorRequestError(status, reason, "upgrade"));
          request.destroy();
        };
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          text += chunk;
          if (Buffer.byteLength(text) > 4096) {
            classify("");
            response.destroy();
          }
        });
        response.once("end", () => classify(text));
        response.once("error", reject);
        response.setTimeout(750, () => {
          classify("");
          response.destroy();
        });
      });
    });
    return { socket, closed, attachmentId };
  } catch (error) {
    socket.terminate();
    if (isConnectorCertificateError(error))
      throw new ConnectorTlsError(
        `WebSocket TLS certificate validation failed for ${origin}`,
      );
    if (!signal.aborted && error instanceof Error) {
      const failure: NodeJS.ErrnoException = error;
      if (
        failure.code === "ECONNRESET" || failure.code === "EPIPE" ||
          error.message === "Opening handshake has timed out" ||
          error.message === "Gateway closed the WSS attachment during upgrade"
      )
        throw new WssUpgradeUnavailable(undefined, error);
    }
    throw error;
  }
}

async function preferredSocket(
  origin: string,
  offerId: string,
  signal: AbortSignal,
) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await connectSocket(origin, offerId, signal);
    } catch (error) {
      if (
        !(error instanceof WssUpgradeUnavailable) ||
        attempt >= 3 ||
        signal.aborted
      )
        throw error;
      log.warn(
        { attempt, httpStatus: error.status },
        "retrying WebSocket Upgrade",
      );
      await setTimeout(150 + Math.random() * 200, undefined, { signal });
    }
  }
}

async function waitForWssClosure(
  connection: SocketCandidate,
  delivery: DeliverySession,
  observe: (delivery: DeliverySession) => Promise<void>,
): Promise<void> {
  const { socket, closed } = connection;
  const { generation, heartbeatInterval, sessionId } = delivery.active;
  let timeout: NodeJS.Timeout | undefined;
  let writing = Promise.resolve();
  let observationFailure: unknown;
  const renewDeadline = (): void => {
    clearTimeout(timeout);
    writing = writing.then(() => observe(delivery)).catch((error: unknown) => {
      observationFailure = error;
      socket.terminate();
    });
    timeout = scheduleTimeout(() => {
      log.warn(
        { sessionId, generation, heartbeatInterval },
        "WebSocket heartbeat expired; reconnecting",
      );
      socket.terminate();
    }, heartbeatInterval * 2 + 250).unref();
  };
  socket.on("ping", renewDeadline);
  renewDeadline();
  try {
    await closed;
  } finally {
    clearTimeout(timeout);
    socket.off("ping", renewDeadline);
    await writing;
  }
  if (observationFailure) throw observationFailure;
}

type ReplacementDelivery = Readonly<{
  delivery: DeliverySession;
  connection: SocketCandidate;
}>;

async function pollWithUpgradeProbes(
  input: Readonly<{
    active: DeliverySession;
    origin: string;
    scope: MachineCredentialScope;
    credentialKey: string;
    hostKey: string;
    earliestProbeAt: number;
    prepareWss: () => Promise<z.infer<typeof offerShape>>;
    directory: string;
    advertisedSlots: number;
    recordProbeDelay: (probeAfter: number) => Promise<void>;
    observe: (delivery: DeliverySession) => Promise<void>;
    signal: AbortSignal;
  }>,
): Promise<ReplacementDelivery | undefined> {
  const { active: prior, signal, origin, hostKey, prepareWss } = input;
  const pollingStop = new AbortController();
  const probeStop = new AbortController();
  const probeSignal = AbortSignal.any([signal, probeStop.signal]);
  let activating = false;
  let replacementChosen = false;

  const poll = runHttpsControlChannel({
    origin,
    hostKey,
    scope: {
      sessionId: prior.active.sessionId,
      generation: prior.active.generation,
    },
    privateKey: prior.privateKey,
    serverTime: prior.active.serverTime,
    heartbeatInterval: prior.active.heartbeatInterval,
    observe: () => input.observe(prior),
    effectiveOperations: prior.active.effectiveOperations,
    signal: AbortSignal.any([signal, pollingStop.signal]),
    admitLocalSlot: createLocalSlotAdmission({
      active: prior.active, privateKey: prior.privateKey, directory: input.directory,
      advertisedSlots: input.advertisedSlots, hostId: input.scope.hostId, origin,
    }),
  }).then(
    () => ({ kind: "poll" as const, error: undefined }),
    (error: unknown) => ({ kind: "poll" as const, error }),
  );

  const probe = (async (): Promise<ReplacementDelivery | undefined> => {
    let nextProbeAt = Math.max(
      Date.now() + pollHoldDownMs,
      input.earliestProbeAt,
    );
    let failures = 0;
    let consecutiveSuccesses = 0;
    while (!probeSignal.aborted) {
      await setTimeout(Math.max(0, nextProbeAt - Date.now()), undefined, {
        signal: probeSignal,
        ref: false,
      });
      let connection: SocketCandidate | undefined;
      try {
        const offer = await prepareWss();
        connection = await preferredSocket(origin, offer.offerId, probeSignal);
        if (++consecutiveSuccesses >= 2) {
          activating = true;
          const delivery = await activateConnectorSession({
            ...input,
            mode: "wss",
            offer,
            previous: prior,
            connection,
          });
          const replacement = { delivery, connection };
          connection = undefined;
          return replacement;
        }
        nextProbeAt = Date.now() + probeSeparationMs;
      } catch (error) {
        if (probeSignal.aborted) return;
        if (isTerminalChannelError(error) || isCredentialRefusal(error)) throw error;
        activating = false;
        consecutiveSuccesses = 0;
        failures = Math.min(failures + 1, 8);
        const delay = Math.min(
          maxProbeBackoffMs,
          pollHoldDownMs * 2 ** failures,
        );
        nextProbeAt =
          Date.now() + Math.round(delay * (0.9 + Math.random() * 0.1));
        log.warn(
          {
            hostId: input.scope.hostId,
            errorType: error instanceof Error ? error.name : "unknown",
            nextProbeAt,
          },
          "WebSocket probe failed while HTTPS polling remained active",
        );
      } finally {
        connection?.socket.terminate();
      }
      await input.recordProbeDelay(nextProbeAt);
    }
  })().then(
    (replacement) => ({
      kind: "probe" as const,
      replacement,
      error: undefined,
    }),
    (error: unknown) => ({
      kind: "probe" as const,
      replacement: undefined,
      error,
    }),
  );

  try {
    let outcome = await Promise.race([poll, probe]);
    if (
      outcome.kind === "poll" &&
      activating &&
      outcome.error instanceof ConnectorRequestError &&
      outcome.error.reason === "stale_delivery_generation"
    )
      outcome = await probe;
    if (outcome.error && !signal.aborted) throw outcome.error;
    if (outcome.kind === "probe") {
      replacementChosen = Boolean(outcome.replacement);
      return outcome.replacement;
    }
  } finally {
    pollingStop.abort();
    if (!replacementChosen) probeStop.abort();
    await poll;
    const abandoned = await probe;
    if (!replacementChosen && abandoned.replacement)
      abandoned.replacement.connection.socket.terminate();
  }
}

async function waitForConnectorConfigChange(
  directory: string,
  previous: ConnectorState,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    while (!signal.aborted) {
      const current = await readConnectorState(directory);
      if (current.slots !== previous.slots || current.paused !== previous.paused ||
          current.unpaired || current.enrollment?.credential?.credentialId !== previous.enrollment?.credential?.credentialId)
        return true;
      await setTimeout(1000, undefined, { signal, ref: false });
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  }
  return false;
}

export function pairedWorkloadProfile(
  profile: WorkloadProfile,
  release: SupervisorRelease | null,
): OperationProfile | null {
  const common = intersectWorkloadProfile(artifactExecutionProfile, profile);
  if (!common || !common.operations.includes(EXECUTION_ISOLATION)) return common;
  const workload = profile.supervisor;
  if (release && workload && workload.buildId === release.buildId &&
      workload.revision === release.revision && workload.release === release.release)
    return common;
  // The hello identifies the connector build. Other methods support mixed releases.
  return { ...common, operations: common.operations.filter(name => name !== EXECUTION_ISOLATION) };
}

export async function runConnectorChannel(): Promise<void> {
  const directory = await connectorDirectory();
  const stop = new AbortController();
  const onSignal = (): void => stop.abort();
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  const packageRelease = readInstalledSupervisorRelease();
  const daemonEnvironment = await observeProcessEnvironment();
  const connectorBootId = randomUUID();
  const releaseGeneration = ownConnectorGeneration(directory, connectorBootId);
  let failures = 0;
  let previousDelivery: DeliverySession | undefined;
  try {
    while (!stop.signal.aborted) {
      const state = await readConnectorState(directory);
      if (state.unpaired) return;
      const enrollment = state.enrollment;
      const scope = enrollment?.credential;
      if (!enrollment || !scope)
        throw new Error(
          "Enroll the connector before starting the outbound service",
        );
      const witness = { connectorBootId, pid: process.pid, credentialId: scope.credentialId, hostId: scope.hostId };
      const markConnecting = () => saveConnectorLeaseStatus(directory, {
        ...witness, connection: "connecting", checkedAt: Date.now(),
      });
      let fallback = await readConnectorFallback(directory, scope);
      await markConnecting();
      try {
        const workload = await workloadIdentity();
        const observe = async ({ active, privateKey }: DeliverySession): Promise<void> => {
          const checkedAt = Date.now();
          await saveConnectorLeaseStatus(directory, {
            ...witness, bootId: workload.bootId, storeId: workload.storeId, checkedAt,
            connection: "connected", mode: active.activeMode, sessionId: active.sessionId,
            generation: active.generation, expiresAt: checkedAt + Math.min(60_000, active.heartbeatInterval * 2),
          });
          if (state.paused) await reconcileStoppedAdmission({
            active, privateKey, directory, hostId: scope.hostId, origin: enrollment.origin, advertisedSlots: 0,
            settleProject: (settlement) =>
              executeWorkloadControl(
                { operation: "settleProjectOperation", arguments: [settlement] },
                stop.signal,
                enrollment.hostKey,
                enrollment.origin,
                undefined,
                undefined,
                active.effectiveOperations,
              ).catch(() => ({ status: 503, body: null })),
          }, stop.signal).catch((error: unknown) => {
            if (!stop.signal.aborted)
              log.warn({ hostId: scope.hostId, errorType: error instanceof Error ? error.name : "unknown" },
                "paused connector could not reconcile retained local slots");
          });
        };
        if (
          workload.storeId !== enrollment.storeId ||
          workload.hostKey !== enrollment.hostKey
        )
          throw new ConnectorRequestError(
            409,
            "workload_store_conflict",
            "startup",
          );
        const profile = await readWorkloadProfile();
        if (profile && (
          profile.hostKey !== workload.hostKey ||
          profile.storeId !== workload.storeId ||
          profile.bootId !== workload.bootId
        ))
          throw new ConnectorRequestError(409, "workload_store_conflict", "workload profile");
        const common = profile
          ? pairedWorkloadProfile(profile, packageRelease)
          : { supportedWireVersions: artifactWireVersions, operations: executionHostPollReadOperations };
        if (!common) {
          log.warn({ hostId: scope.hostId, versions: profile?.supportedWireVersions },
            "workload has no compatible execution host wire version");
          throw new ConnectorRequestError(426, "workload_profile_incompatible", "workload profile");
        }
        const supportedWireVersions = common.supportedWireVersions;
        const capabilities = profile
          ? [...common.operations, ...Object.values(connectorCapabilities)]
          : common.operations;
        if (capabilities.length > MAX_HOST_OPERATIONS)
          throw new ConnectorRequestError(409, "workload_profile_too_large", "workload profile");
        if (profile?.supervisor && profile.supervisor.buildId !== packageRelease?.buildId)
          log.info({ workloadBuildId: profile.supervisor.buildId, connectorBuildId: packageRelease?.buildId },
            "workload and connector builds negotiated a common wire version");
        const hello: ExecutionHostHello = {
          helloVersion: 1,
          instanceId: scope.instanceId,
          hostKey: workload.hostKey,
          storeId: workload.storeId,
          bootId: workload.bootId,
          observationId: randomUUID(),
          supportedWireVersions,
          capabilities,
          ownerSlots: state.paused ? 0 : state.slots,
          daemonEnvironment,
          ...(workload.executionEnvironment
            ? { executionEnvironment: workload.executionEnvironment }
            : {}),
          ...(packageRelease
            ? {
                supervisor: {
                  release: packageRelease.release,
                  buildId: packageRelease.buildId,
                  revision: packageRelease.revision,
                },
              }
            : {}),
          ...(profile ? { backend: profile.backend } : {}),
          ...(profile?.outboxContinuity ? { outboxContinuity: profile.outboxContinuity } : {}),
        };
        const prepare = async (
          mode: ExecutionHostMode,
          candidate: ExecutionHostHello,
        ) => {
          const offer = offerShape.parse(
            await signedSessionRequest(
              enrollment.origin,
              scope,
              enrollment.privateKey,
              { kind: "offer", mode, hello: candidate },
              helloOfferDigest(mode, candidate),
            ),
          );
          if (offer.mode !== mode ||
              !candidate.supportedWireVersions.includes(offer.negotiatedWireVersion) ||
              !validNegotiation({
                negotiatedWireVersion: offer.negotiatedWireVersion,
                effectiveOperations: effectiveExecutionHostOperations(mode, candidate.capabilities),
              }, offer))
            throw new ConnectorRequestError(409, "session_profile_mismatch", "offer");
          return offer;
        };
        let mode: ExecutionHostMode =
          fallback && Date.now() < fallback.probeAfter ? "httpsPoll" : "wss";
        let offer = await prepare(
          mode,
          mode === "httpsPoll" && fallback
            ? { ...hello, transportFallback: fallback.observation }
            : hello,
        );
        let connection: Awaited<ReturnType<typeof preferredSocket>> | undefined;
        if (mode === "wss") {
          try {
            connection = await preferredSocket(
              enrollment.origin,
              offer.offerId,
              stop.signal,
            );
          } catch (error) {
            if (!(error instanceof WssUpgradeUnavailable)) throw error;
            mode = "httpsPoll";
            const observation: ExecutionHostFallback = {
              reason: "upgrade_unavailable_observed",
              ...(error.status === undefined
                ? {}
                : { observedStatus: error.status }),
            };
            fallback = {
              observation,
              probeAfter: Date.now() + pollHoldDownMs,
            };
            offer = await prepare(mode, {
              ...hello,
              transportFallback: observation,
            });
            await saveConnectorFallback(directory, scope, fallback);
          }
        }
        try {
          const activationContext = {
            origin: enrollment.origin,
            scope,
            credentialKey: enrollment.privateKey,
            hostKey: workload.hostKey,
            directory,
            advertisedSlots: state.paused ? 0 : state.slots,
          };
          const delivery = await activateConnectorSession({
            ...activationContext,
            mode,
            offer,
            connection,
            previous: previousDelivery,
          });
          previousDelivery = delivery;
          failures = 0;
          const stopWatching = new AbortController();
          const sessionSignal = AbortSignal.any([stop.signal, stopWatching.signal]);
          const terminateOnRefresh = (): void => connection?.socket.terminate();
          sessionSignal.addEventListener("abort", terminateOnRefresh, { once: true });
          const localState = waitForConnectorConfigChange(directory, state, sessionSignal).then(
            (changed) => {
              if (changed) stopWatching.abort();
              return { changed } as const;
            },
            (error: unknown) => {
              stopWatching.abort();
              return { error } as const;
            },
          );
          try {
            if (connection) {
              if (fallback)
                await saveConnectorFallback(directory, scope, undefined);
              await waitForWssClosure(connection, delivery, observe);
            } else {
              const replacement = await pollWithUpgradeProbes({
                ...activationContext,
                active: delivery,
                observe,
                earliestProbeAt: fallback?.probeAfter ?? Date.now(),
                signal: sessionSignal,
                prepareWss: () =>
                  prepare("wss", { ...hello, observationId: randomUUID() }),
                recordProbeDelay: async (probeAfter) => {
                  if (!fallback)
                    throw new Error(
                      "The polling session has no persisted fallback observation",
                    );
                  fallback = { ...fallback, probeAfter };
                  await saveConnectorFallback(directory, scope, fallback);
                },
              });
              if (replacement) {
                connection = replacement.connection;
                previousDelivery = replacement.delivery;
                if (sessionSignal.aborted) connection.socket.terminate();
                await saveConnectorFallback(directory, scope, undefined);
                await waitForWssClosure(connection, replacement.delivery, observe);
              }
            }
          } finally {
            stopWatching.abort();
            sessionSignal.removeEventListener("abort", terminateOnRefresh);
          }
          const localOutcome = await localState;
          if ("error" in localOutcome) throw localOutcome.error;
          if (localOutcome.changed) {
            log.info({ hostId: scope.hostId }, "local configuration changed; renewing delivery authority");
            continue;
          }
        } finally {
          connection?.socket.terminate();
          await markConnecting();
        }
      } catch (error) {
        if (stop.signal.aborted) return;
        if (
          error instanceof ConnectorRequestError &&
          error.reason === "stale_delivery_generation"
        )
          previousDelivery = undefined;
        if (isTerminalChannelError(error) || (!state.rotation && isCredentialRefusal(error))) {
          const reason = error instanceof ConnectorTlsError ? "tls_certificate_refused"
            : error instanceof ConnectorRequestError ? error.reason ?? "web_connection_refused" : "web_connection_refused";
          log.error(
            {
              hostId: scope.hostId,
              reason,
              ...(error instanceof ConnectorRequestError
                ? {
                    status: error.status,
                    operation: error.operation,
                    errorReason: error.reason,
                  }
                : { errorType: error instanceof Error ? error.name : "unknown" }),
            },
            "connector channel refused; operator action required",
          );
          await saveConnectorLeaseStatus(directory, {
            ...witness, connection: "refused", checkedAt: Date.now(), reason,
          });
          throw new ConnectorTerminalError(reason);
        }
        log.warn(
          {
            hostId: scope.hostId,
            failure: error instanceof Error ? error.message : "unknown",
          },
          "retrying outbound connection",
        );
      }
      failures = Math.min(failures + 1, 7);
      const delay = Math.min(60_000, 1000 * 2 ** (failures - 1));
      try {
        await setTimeout(delay / 2 + (Math.random() * delay) / 2, undefined, {
          signal: stop.signal,
        });
      } catch (error) {
        if (!stop.signal.aborted) throw error;
      }
    }
  } finally {
    process.removeListener("SIGTERM", onSignal);
    process.removeListener("SIGINT", onSignal);
    await releaseGeneration();
  }
}
