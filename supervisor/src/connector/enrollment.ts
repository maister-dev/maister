import type { InvitationEnrollment } from "./state";
import type { DirectHostConversion } from "../../../runtime/execution-host-conversion";

import {
  createPrivateKey,
  generateKeyPairSync,
  randomUUID,
  sign,
} from "node:crypto";
import { get } from "node:http";
import { setTimeout } from "node:timers/promises";

import pino from "pino";
import { z } from "zod";

import { readDirectHostConversion } from "../../../runtime/execution-host-conversion";
import {
  enrollmentProofBytes,
  parseEnrollmentInvitation,
} from "../../../runtime/execution-host-enrollment";
import { RUNNER_EPOCH_PATH, WORKLOAD_PROFILE_PATH, workloadProfileShape, type WorkloadProfile } from "../workload-profile";

import {
  credentialShape,
  readConnectorState,
  saveConnectorState,
} from "./state";

const log = pino({ name: "connector-enrollment" }, pino.destination(2));
const replyLimit = 16384;
export const challengeShape = z.strictObject({
  instanceId: z.uuid(),
  challengeId: z.uuid(),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
  expiresAt: z.iso.datetime(),
});
const workloadIdentityShape = z.strictObject({
  hostKey: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/u),
  storeId: z.string().min(1).max(128),
  bootId: z.string().min(1).max(128),
  executionEnvironment: z
    .strictObject({
      os: z.string().min(1).max(128),
      version: z.string().min(1).max(128),
      arch: z.string().min(1).max(128),
      substrate: z.string().min(1).max(128).optional(),
    })
    .optional(),
});
const problemShape = z.object({
  reason: z.string().regex(/^[a-z0-9_]{1,128}$/u),
});
const tlsFailures = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_REVOKED",
]);

export class RetryableEnrollmentError extends Error {
  constructor(message: string, readonly retryAfterSeconds?: number) {
    super(message);
  }
}
export class ConnectorTlsError extends Error {}

export function isConnectorCertificateError(error: unknown): boolean {
  const failure = error as NodeJS.ErrnoException | undefined;
  const code =
    failure?.code ??
    (failure?.cause as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && (code.startsWith("ERR_TLS_") || tlsFailures.has(code));
}

export class ConnectorRequestError extends Error {
  constructor(
    readonly status: number,
    readonly reason: string | undefined,
    readonly operation: string,
  ) {
    super(
      reason === "invitation_already_used" && status === 409
        ? "Invitation already used (invitation_already_used). Ask an administrator for a new invitation and restart."
        : `Host credential ${operation} rejected (HTTP ${status}${reason ? `, ${reason}` : ""})`,
    );
  }
}

function replaceableInvitation(error: ConnectorRequestError): boolean {
  return (error.status === 403 && (error.reason === "invitation_cancelled" || error.reason === "invitation_expired")) ||
    (error.status === 409 && error.reason === "invitation_already_used");
}

export function workloadIdentity(): Promise<z.infer<typeof workloadIdentityShape>> {
  return readPrivateWorkloadProof("/_workload/identity", (value) => workloadIdentityShape.parse(value));
}

export function runnerCheckEpoch(): Promise<string> {
  return readPrivateWorkloadProof(RUNNER_EPOCH_PATH, (value) => z.strictObject({ epoch: z.uuid() }).parse(value).epoch);
}

export async function confirmWorkloadQuiescence() {
  try {
    return await readPrivateWorkloadProof(
      "/_workload/quiescence", (value) => workloadIdentityShape.parse(value));
  } catch (error) {
    if (error instanceof WorkloadProofRefusal && error.status === 409) return null;
    throw error;
  }
}

class WorkloadProofRefusal extends Error {
  constructor(path: string, readonly status: number | undefined) {
    super(`The installed workload service refused ${path} (HTTP ${status ?? "unknown"})`);
  }
}

export async function readWorkloadProfile(): Promise<WorkloadProfile | null> {
  try {
    return await readPrivateWorkloadProof(WORKLOAD_PROFILE_PATH, (value) => workloadProfileShape.parse(value));
  } catch (error) {
    if (error instanceof WorkloadProofRefusal && error.status === 404) return null;
    throw error;
  }
}

function readPrivateWorkloadProof<Value>(
  path: "/_workload/identity" | "/_workload/conversion" | "/_workload/quiescence" | typeof WORKLOAD_PROFILE_PATH | typeof RUNNER_EPOCH_PATH,
  parse: (value: unknown) => Value,
): Promise<Value> {
  const socketPath = process.env.MAISTER_WORKLOAD_SOCKET;
  if (!socketPath)
    throw new Error(
      "Set MAISTER_WORKLOAD_SOCKET to the installed private command socket",
    );
  return new Promise((resolve, reject) => {
    const request = get(
      { socketPath, path, agent: false, timeout: 4000 },
      (response) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        response.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > replyLimit) {
            response.destroy(
              new Error("Private workload identity exceeds its byte limit"),
            );
            return;
          }
          chunks.push(chunk);
        });
        response.once("error", reject);
        response.once("end", () => {
          if (response.statusCode !== 200) {
            reject(new WorkloadProofRefusal(path, response.statusCode));
            return;
          }
          try {
            resolve(
              parse(JSON.parse(Buffer.concat(chunks).toString("utf8"))),
            );
          } catch {
            reject(
              new Error(
                "The installed workload service returned an invalid identity",
              ),
            );
          }
        });
      },
    );
    request.once("timeout", () =>
      request.destroy(new Error("The workload identity lookup timed out")),
    );
    request.once("error", reject);
  });
}

export async function readConnectorReply(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("The Web gateway returned an empty reply");
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > replyLimit) {
        await reader.cancel();
        throw new Error("The Web gateway reply exceeds its byte limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
  );
}

export async function post(
  origin: string,
  path:
    | "challenge"
    | "enroll"
    | "enroll/recover"
    | "credentials/rotate"
    | "credentials/unpair"
    | "sessions"
    | "browser/options"
    | "browser/begin"
    | "browser/bind"
    | "browser/status"
    | "browser/complete"
    | "browser/cancel",
  payload: unknown,
  authorization?: string,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(new URL(`/api/execution-host/v1/${path}`, origin), {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(8000),
      headers: {
        "content-type": "application/json",
        ...(authorization ? { authorization } : {}),
      },
      body: JSON.stringify(payload),
    });
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const code = (error.cause as NodeJS.ErrnoException | undefined)?.code;
    if (isConnectorCertificateError(error))
      throw new ConnectorTlsError(
        `Enrollment TLS certificate validation failed for ${origin} (${code})`,
      );
    throw new RetryableEnrollmentError(
      `Enrollment HTTPS ${path} failed for ${origin} (${code ?? error.name})`,
    );
  }

  if (response.status === 429 || response.status >= 500) {
    const retry = response.headers.get("retry-after");
    await response.body?.cancel();
    throw new RetryableEnrollmentError(
      `Enrollment ${path} is temporarily unavailable (HTTP ${response.status})`,
      retry && /^\d{1,6}$/u.test(retry) ? Math.min(60, Math.max(1,Number(retry))) : undefined,
    );
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    throw new Error(
      "Enrollment refused an HTTPS redirect. Verify the canonical MAIster origin.",
    );
  }
  let body: unknown;
  try {
    body = await readConnectorReply(response);
  } catch (error) {
    if (path === "browser/options" && (response.status === 404 || response.status === 405))
      throw new ConnectorRequestError(response.status,"browser_auth_protocol_unsupported",path);
    if (
      error instanceof Error &&
      ["TimeoutError", "AbortError", "TypeError"].includes(error.name)
    )
      throw new RetryableEnrollmentError(
        `Enrollment ${path} response was interrupted`,
      );
    throw new Error(
      `Enrollment ${path} returned an invalid response (HTTP ${response.status})`,
    );
  }
  if (!response.ok) {
    const parsed = problemShape.safeParse(body);
    throw new ConnectorRequestError(
      response.status,
      parsed.success ? parsed.data.reason : undefined,
      path,
    );
  }
  return body;
}

export async function retryCredentialExchange<T>(
  instanceId: string,
  request: () => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await request();
    } catch (error) {
      if (!(error instanceof RetryableEnrollmentError) || attempt >= 2)
        throw error;
      log.warn(
        { attempt, instanceId, error: error.message },
        "retrying host credential exchange with the same key",
      );
      await setTimeout(250);
    }
  }
}

type CredentialExchange = Readonly<{ kind: "redeem"; invitation: string }> | Readonly<{ kind: "recover" }>;

async function exchangeKey(enrollment: InvitationEnrollment, request: CredentialExchange) {
  const { origin, instanceId, attemptId, hostKey, storeId, publicKey, invitationDigest } = enrollment;
  const action = request.kind === "redeem" ? "enroll" : "recoverEnrollment";
  const challenge = challengeShape.safeParse(
    await post(origin, "challenge", { instanceId, attemptId, action }),
  );
  if (!challenge.success || challenge.data.instanceId !== instanceId)
    throw new Error("Enrollment challenge does not match the configured MAIster instance");
  const { challengeId, nonce } = challenge.data;
  const privateKey = createPrivateKey({
    key: Buffer.from(enrollment.privateKey, "base64url"),
    format: "der",
    type: "pkcs8",
  });
  const proof = { instanceId, challengeId, attemptId, hostKey, storeId, publicKey };
  const signature = sign(null, enrollmentProofBytes({
    ...proof, action, instanceOrigin: origin, nonce, invitationDigest,
  }), privateKey).toString("base64url");
  const receipt = credentialShape.safeParse(request.kind === "redeem"
    ? await post(origin, "enroll", { ...proof, signature, invitation: request.invitation })
    : await post(origin, "enroll/recover", { ...proof, signature, invitationDigest }));
  if (!receipt.success || receipt.data.instanceId !== instanceId)
    throw new Error("Enrollment reply does not contain a credential for the configured instance");
  return receipt.data;
}

export async function prepareConnectorStart(directory: string, origin: string): Promise<"enrolled" | "pending" | "browser-pending" | "unenrolled"> {
  const state = await readConnectorState(directory);
  if (state.unpaired)
    throw new Error("This store has been unpaired. Ask your administrator to review the host identity.");
  const workload = await workloadIdentity();
  const enrollment = state.enrollment;
  if (!enrollment) {
    if (state.pendingConversion?.origin && state.pendingConversion.origin !== origin)
      throw new Error("The prepared conversion belongs to a different MAIster origin");
    return "unenrolled";
  }
  if (enrollment.origin !== origin || enrollment.hostKey !== workload.hostKey || enrollment.storeId !== workload.storeId)
    throw new Error("The saved enrollment belongs to a different origin or workload store");
  if (enrollment.credential) return "enrolled";
  if ("kind" in enrollment) return "browser-pending";
  try {
    const credential = await retryCredentialExchange(enrollment.instanceId, () =>
      exchangeKey(enrollment, { kind: "recover" }));
    await saveConnectorState(directory, {
      ...state, pendingConversion: undefined, enrollment: { ...enrollment, credential },
    });
    log.info({ hostId: credential.hostId }, "recovered saved host enrollment");
    return "enrolled";
  } catch (error) {
    if (!(error instanceof ConnectorRequestError)) throw error;
    if ((error.operation === "enroll/recover" && error.status === 409 && error.reason === "enrollment_pending_redemption") ||
        (error.operation === "challenge" && error.status === 400 && error.reason === "invalid_challenge_request"))
      return "pending";
    if (error.operation === "enroll/recover" && replaceableInvitation(error)) {
      await saveConnectorState(directory, { ...state, enrollment: undefined });
      log.info({ instanceId: enrollment.instanceId, reason: error.reason }, "cleared rejected enrollment attempt");
      return "unenrolled";
    }
    throw error;
  }
}

export function generateEnrollmentKey(): Readonly<{ publicKey: string; privateKey: string }> {
  const keys = generateKeyPairSync("ed25519");
  return {
    publicKey: keys.publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
    privateKey: keys.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url"),
  };
}

function readConversionProof(publicKey: string): Promise<DirectHostConversion> {
  return readPrivateWorkloadProof("/_workload/conversion", (value): DirectHostConversion => {
    const proof = value !== null && typeof value === "object"
      ? readDirectHostConversion({ ...value, publicKey })
      : null;
    if (!proof) throw new Error("The installed workload returned an invalid conversion frontier");
    return proof;
  });
}

/** Seed a protected invitation key on the existing store after the direct listener stops. */
export async function prepareConnectorConversion(directory: string, origin: string): Promise<DirectHostConversion> {
  const state = await readConnectorState(directory);
  if (state.unpaired || state.enrollment)
    throw new Error("This connector already has an enrollment identity");
  const existing = state.pendingConversion;
  if (existing && existing.origin !== origin)
    throw new Error("The conversion key already belongs to a different MAIster origin");
  const key = existing ? { publicKey: existing.witness.publicKey, privateKey: existing.privateKey } : generateEnrollmentKey();
  const witness = await readConversionProof(key.publicKey);
  await saveConnectorState(directory, { ...state, pendingConversion: { origin, witness, privateKey: key.privateKey } });
  return witness;
}

export async function enrollConnector(
  directory: string,
  origin: string,
  invitation: string,
  slots: number,
) {
  const token = parseEnrollmentInvitation(invitation);
  if (!token)
    throw new Error("Expected a versioned MAIster invitation on stdin");
  const { hostKey, storeId } = await workloadIdentity();
  const state = await readConnectorState(directory);
  if (state.unpaired)
    throw new Error(
      "This store has been unpaired. Use an administrator-approved recovery workflow.",
    );
  let enrollment = state.enrollment;
  if (enrollment && "kind" in enrollment)
    throw new Error("This connector already has a browser authorization. Resume it before enrolling by invitation.");
  if (enrollment) {
    if (
      enrollment.origin !== origin ||
      enrollment.instanceId !== token.instanceId ||
      enrollment.invitationDigest !== token.digest ||
      enrollment.hostKey !== hostKey ||
      enrollment.storeId !== storeId
    )
      throw new Error(
        "The connector already has an enrollment for a different origin, invitation or workload store",
      );
    if (enrollment.credential) return enrollment.credential;
  } else {
    const conversion = state.pendingConversion;
    if (conversion) {
      const current = await readConversionProof(conversion.witness.publicKey);
      if (conversion.origin !== origin || Object.entries(conversion.witness)
        .some(([field, expected]) => current[field as keyof DirectHostConversion] !== expected))
        throw new Error("The workload store or event frontier changed. Prepare a new conversion and invitation.");
    }
    const key = conversion
      ? { publicKey: conversion.witness.publicKey, privateKey: conversion.privateKey }
      : generateEnrollmentKey();
    enrollment = {
      origin,
      instanceId: token.instanceId,
      invitationDigest: token.digest,
      attemptId: randomUUID(),
      hostKey,
      storeId,
      ...key,
    };
    await saveConnectorState(directory, { ...state, slots, enrollment });
  }

  const pending = enrollment;
  let exchanges = 0;
  let credential: Awaited<ReturnType<typeof exchangeKey>>;
  try {
    credential = await retryCredentialExchange(token.instanceId, () => {
      exchanges++;
      return exchangeKey(pending, { kind: "redeem", invitation });
    });
  } catch (error) {
    if (
      error instanceof ConnectorRequestError &&
      ((error.operation === "enroll" && replaceableInvitation(error)) ||
        // A prior exchange could have committed before a response was lost.
        (error.status === 403 && !state.enrollment && exchanges === 1 &&
          ((error.operation === "challenge" && error.reason === "instance_mismatch") ||
            (error.operation === "enroll" && error.reason === "invitation_invalid"))))
    ) {
      await saveConnectorState(directory, { ...state, slots, enrollment: undefined });
      log.info({ instanceId: token.instanceId, reason: error.reason }, "cleared rejected enrollment attempt");
    }
    throw error;
  }
  await saveConnectorState(directory, {
    ...state,
    pendingConversion: undefined,
    slots,
    enrollment: { ...pending, credential },
  });
  return credential;
}
