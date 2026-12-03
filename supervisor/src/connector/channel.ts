import type { MachineCredentialScope } from "../../../runtime/execution-host-enrollment";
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
import { setTimeout } from "node:timers/promises";

import pino from "pino";
import { WebSocket } from "ws";
import { z } from "zod";

import { canonicalCommandJson } from "../../../runtime/command-json";
import {
  machineCredentialProofBytes,
  machineProofAuthorization,
} from "../../../runtime/execution-host-enrollment";
import {
  executionHostModes,
  helloOfferDigest,
  SUPPORTED_EXECUTION_HOST_WIRE_VERSIONS,
} from "../../../runtime/execution-host-hello";
import {
  executionHostWssOperations,
  HTTPS_POLL_LEDGER_CAPABILITY,
  HTTPS_POLL_EVENTS_CAPABILITY,
} from "../../../runtime/execution-host-control";
import {
  HTTPS_POLL_OBJECT_READ_CAPABILITY,
  HTTPS_POLL_OBJECT_UPLOAD_CAPABILITY,
} from "../../../runtime/execution-host-object-transfer";
import { readInstalledSupervisorRelease } from "../release-manifest";

import {
  challengeShape,
  ConnectorRequestError,
  ConnectorTlsError,
  isConnectorCertificateError,
  post,
  retryCredentialExchange,
  workloadIdentity,
} from "./enrollment";
import { observeProcessEnvironment } from "./environment";
import { runHttpsControlChannel } from "./poll-channel";
import { bindWorkloadControl } from "./read-dispatch";
import { connectorDirectory, readConnectorState } from "./state";

const log = pino({ name: "execution-host-connector" });
const controlProtocol = "maister.execution-host.v1";
const offerShape = z.strictObject({
  kind: z.literal("offer"),
  mode: z.enum(executionHostModes),
  offerId: z.uuid(),
  expiresAt: z.iso.datetime(),
  negotiatedWireVersion: z.number().int(),
  effectiveOperations: z.array(z.string()).max(128),
});
const activeShape = z.strictObject({
  kind: z.literal("active"),
  sessionId: z.uuid(),
  generation: z.string().regex(/^[1-9][0-9]{0,18}$/u),
  activeMode: z.enum(executionHostModes),
  negotiatedWireVersion: z.number().int(),
  effectiveOperations: z.array(z.string()).max(128),
  heartbeatInterval: z.number().int().positive(),
  serverTime: z.iso.datetime(),
});

class WssUpgradeUnavailable extends Error {
  constructor(readonly status?: number) {
    super(
      status
        ? `WebSocket Upgrade refused (HTTP ${status})`
        : "WebSocket Upgrade timed out",
    );
  }
}

const proxyRefusals = new Set([200, 400, 403, 404, 405, 426, 501]);
const authoritativeRefusals = new Set([
  "credential_revoked",
  "host_owner_inactive",
  "instance_mismatch",
  "incompatible_wire_version",
  "duplicate_host_connection",
  "duplicate_socket_attachment",
]);
const pollHoldDownMs = 5 * 60_000;
const upgradeFailure = z.object({
  reason: z.string().regex(/^[a-z0-9_]{1,128}$/u),
});

async function signedSessionRequest(
  origin: string,
  scope: MachineCredentialScope,
  signingKey: string,
  body: Readonly<Record<string, unknown>>,
  payloadWitness: string,
): Promise<unknown> {
  const attemptId = randomUUID();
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

async function connectSocket(
  origin: string,
  offerId: string,
  signal: AbortSignal,
) {
  const url = new URL("/api/execution-host/v1/channel", origin);
  url.protocol = "wss:";
  signal.throwIfAborted();
  const agent = new Agent({ proxyEnv: process.env });
  const socket = new WebSocket(url, controlProtocol, {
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
          if (
            proxyRefusals.has(status) &&
            (!reason || !authoritativeRefusals.has(reason))
          )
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
    if (
      error instanceof Error &&
      error.message === "Opening handshake has timed out"
    )
      throw new WssUpgradeUnavailable();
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

export async function runConnectorChannel(): Promise<void> {
  const directory = await connectorDirectory();
  const stop = new AbortController();
  const onSignal = (): void => stop.abort();
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  const packageRelease = readInstalledSupervisorRelease();
  const daemonEnvironment = await observeProcessEnvironment();
  let failures = 0;
  let fallback:
    { observation: ExecutionHostFallback; probeAfter: number } | undefined;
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
      try {
        const workload = await workloadIdentity();
        if (
          workload.storeId !== enrollment.storeId ||
          workload.hostKey !== enrollment.hostKey
        )
          throw new ConnectorRequestError(
            409,
            "workload_store_conflict",
            "startup",
          );
        const hello: ExecutionHostHello = {
          helloVersion: 1,
          instanceId: scope.instanceId,
          hostKey: workload.hostKey,
          storeId: workload.storeId,
          bootId: workload.bootId,
          observationId: randomUUID(),
          supportedWireVersions: SUPPORTED_EXECUTION_HOST_WIRE_VERSIONS,
          capabilities: [
            ...executionHostWssOperations,
            HTTPS_POLL_LEDGER_CAPABILITY,
            HTTPS_POLL_EVENTS_CAPABILITY,
            HTTPS_POLL_OBJECT_READ_CAPABILITY,
            HTTPS_POLL_OBJECT_UPLOAD_CAPABILITY,
          ],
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
                backend: packageRelease.backend,
              }
            : {}),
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
          if (offer.mode !== mode)
            throw new Error("Session offer changed its transport");
          return offer;
        };
        let mode: ExecutionHostMode =
          fallback && performance.now() < fallback.probeAfter
            ? "httpsPoll"
            : "wss";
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
            fallback = undefined;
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
              probeAfter: performance.now() + pollHoldDownMs,
            };
            offer = await prepare(mode, {
              ...hello,
              transportFallback: observation,
            });
          }
        }
        try {
          const { publicKey, privateKey } = generateKeyPairSync("ed25519");
          const activation = {
            kind: "activate",
            offerId: offer.offerId,
            ...(connection ? { attachmentId: connection.attachmentId } : {}),
            successorPublicKey: publicKey
              .export({ type: "spki", format: "der" })
              .toString("base64url"),
          };
          const ready = signedSessionRequest(
            enrollment.origin,
            scope,
            enrollment.privateKey,
            activation,
            createHash("sha256")
              .update(canonicalCommandJson(activation))
              .digest("hex"),
          ).then((value) => {
            const active = activeShape.parse(value);
            if (active.activeMode !== mode)
              throw new Error("Session activation changed its transport");
            return active;
          });
          if (connection)
            bindWorkloadControl(connection.socket, ready, workload.hostKey, {
              origin: enrollment.origin,
              privateKey,
            });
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
          failures = 0;
          if (connection) await connection.closed;
          else
            await runHttpsControlChannel({
              origin: enrollment.origin,
              hostKey: workload.hostKey,
              scope: {
                sessionId: active.sessionId,
                generation: active.generation,
              },
              privateKey,
              serverTime: active.serverTime,
              heartbeatInterval: active.heartbeatInterval,
              effectiveOperations: active.effectiveOperations,
              signal: stop.signal,
            });
        } finally {
          connection?.socket.terminate();
        }
      } catch (error) {
        if (stop.signal.aborted) return;
        if (error instanceof ConnectorTlsError) throw error;
        if (
          error instanceof ConnectorRequestError &&
          (error.status === 426 ||
            error.status === 400 ||
            (error.status === 403 && !state.rotation) ||
            error.reason === "workload_store_conflict")
        )
          throw error;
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
  }
}
