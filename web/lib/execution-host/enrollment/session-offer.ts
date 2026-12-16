import "server-only";

import type { ExecutionHostHello } from "../../../../runtime/execution-host-hello";
import type { ExecutionHostDescriptor } from "../../../../runtime/execution-host-descriptor";
import type { MachineCredentialScope } from "../../../../runtime/execution-host-enrollment";
import type { Db } from "@/lib/execution-host/db";

import { PROJECT_RUNNER_CHECK_CAPABILITY } from "../../../../runtime/execution-host-runner-check";
import { randomUUID } from "node:crypto";

import { and, eq, gt, isNull } from "drizzle-orm";
import { z } from "zod";

import { LOCAL_SLOT_CLAIMS_CAPABILITY } from "../../../../runtime/execution-host-slot-claims";

import {
  EXECUTION_HOST_SESSION_OFFER_TTL_MS,
  executionHostModes,
  helloOfferDigest,
  SUPPORTED_EXECUTION_HOST_WIRE_VERSIONS,
} from "../../../../runtime/execution-host-hello";
import { executionHostPollReadOperations, isRuntimeEventWatermark } from "../../../../runtime/execution-host-reads";
import { facadeHttpsProbeCapability } from "../../../../runtime/execution-host-facade-probe";
import {
  executionHostPollControlOperations,
  executionHostWssOperations,
  HTTPS_POLL_LEDGER_CAPABILITY,
  PROTECTED_WORKSPACE_INPUTS,
  HTTPS_POLL_EVENTS_CAPABILITY,
} from "../../../../runtime/execution-host-control";
import {
  HTTPS_POLL_OBJECT_READ_CAPABILITY,
  HTTPS_POLL_OBJECT_UPLOAD_CAPABILITY,
  MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY,
} from "../../../../runtime/execution-host-object-transfer";

import { proveMachineCredential } from "./proof";
import { EnrollmentProblem } from "./problem";

import {
  executionHostDelivery,
  executionHostObservations,
  executionHostSessionOffers,
  executionHosts,
} from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { stripStaleCapabilityEvidenceSql } from "../capability-evidence";

const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u);

const summary = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[^\u0000-\u001f\u007f]+$/u);
const environment = z.strictObject({
  os: summary,
  version: summary,
  arch: summary,
  substrate: summary.optional(),
});

const executionHostHello = z.strictObject({
  helloVersion: z.literal(1),
  instanceId: identifier,
  hostKey: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/u),
  bootId: identifier,
  storeId: identifier,
  observationId: identifier,
  supportedWireVersions: z
    .array(z.number().int().min(1).max(65535))
    .min(1)
    .max(16)
    .refine((values) => new Set(values).size === values.length),
  capabilities: z
    .array(summary)
    .max(128)
    .refine((values) => new Set(values).size === values.length),
  ownerSlots: z.number().int().min(0).max(1024),
  outboxContinuity: z.strictObject({
    streamId: z.uuid(),
    nextSequence: z.string().refine(isRuntimeEventWatermark),
    acknowledgedThrough: z.string().refine(isRuntimeEventWatermark).nullable(),
  }).refine(({ nextSequence, acknowledgedThrough }) =>
    acknowledgedThrough === null || BigInt(acknowledgedThrough) < BigInt(nextSequence),
  ).optional(),
  transportFallback: z
    .strictObject({
      reason: z.literal("upgrade_unavailable_observed"),
      observedStatus: z.number().int().min(100).max(599).optional(),
    })
    .optional(),
  supervisor: z
    .strictObject({
      release: summary,
      buildId: summary,
      revision: z.string().min(1).max(64),
    })
    .optional(),
  backend: z.strictObject({ id: summary, version: summary }).optional(),
  daemonEnvironment: environment.optional(),
  executionEnvironment: environment.optional(),
}) satisfies z.ZodType<ExecutionHostHello>;

export const sessionOfferInput = z.strictObject({
  kind: z.literal("offer"),
  mode: z.enum(executionHostModes),
  hello: executionHostHello,
  attemptId: identifier,
  challengeId: identifier,
  signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/u),
});
type Offer = z.infer<typeof sessionOfferInput>;
type StoredOffer = typeof executionHostSessionOffers.$inferSelect;

function offerResponse(offer: StoredOffer) {
  return {
    status: 200,
    body: {
      kind: "offer",
      offerId: offer.id,
      expiresAt: offer.expiresAt,
      negotiatedWireVersion: offer.wireVersion,
      effectiveOperations: offer.effectiveOperations,
      mode: offer.mode,
    },
  };
}

export async function prepareSessionOffer(
  db: Db,
  scope: MachineCredentialScope,
  input: Offer,
) {
  const helloDigest = helloOfferDigest(input.mode, input.hello);

  return db.transaction(async (tx) => {
    const { host, credential, now } = await proveMachineCredential(tx, scope, {
      action: "authenticate",
      attemptId: input.attemptId,
      challengeId: input.challengeId,
      signature: input.signature,
      payloadWitness: helloDigest,
    });

    if (credential.state !== "active")
      throw new EnrollmentProblem(
        403,
        "credential_not_active",
        "Complete credential rotation before connecting",
      );
    const { hello, mode } = input;

    if ((mode === "httpsPoll") !== Boolean(hello.transportFallback))
      throw new EnrollmentProblem(
        400,
        "invalid_transport_observation",
        "HTTPS polling requires an observed WebSocket Upgrade refusal",
      );
    if (hello.instanceId !== scope.instanceId)
      throw new EnrollmentProblem(
        403,
        "instance_mismatch",
        "The hello belongs to another instance",
      );
    if (hello.hostKey !== host.hostKey || hello.storeId !== host.storeId)
      throw new EnrollmentProblem(
        409,
        "workload_store_conflict",
        "The supervisor must reconnect with its enrolled host and store identity",
      );

    const wireVersion = SUPPORTED_EXECUTION_HOST_WIRE_VERSIONS.findLast(
      (version) => hello.supportedWireVersions.includes(version),
    );
    const [live] = await tx
      .select({ sessionId: executionHostDelivery.sessionId })
      .from(executionHostDelivery)
      .where(
        and(
          eq(executionHostDelivery.hostId, scope.hostId),
          isNull(executionHostDelivery.closedAt),
          gt(executionHostDelivery.expiresAt, now),
        ),
      );

    if (!live) {
      const descriptor: ExecutionHostDescriptor = {
        source: "enrolled",
        supportedWireVersions: hello.supportedWireVersions,
        capabilities: hello.capabilities,
        supervisor: hello.supervisor,
        backend: hello.backend,
        daemonEnvironment: hello.daemonEnvironment,
        executionEnvironment: hello.executionEnvironment,
        transportFallback: hello.transportFallback,
        ...(wireVersion === undefined
          ? { incompatibility: "incompatible_wire_version" }
          : {}),
      };
      const observation = {
        observationId: hello.observationId,
        observedAt: now,
        bootId: hello.bootId,
        descriptor,
        ownerSlots: hello.ownerSlots,
      };

      await tx
        .insert(executionHostObservations)
        .values({ hostId: scope.hostId, ...observation })
        .onConflictDoUpdate({
          target: executionHostObservations.hostId,
          set: observation,
        });
    }
    if (wireVersion === undefined) {
      if (!live) {
        await declareStageDHostRegistryWriter(tx);
        await tx
          .update(executionHosts)
          .set({
            capabilities: stripStaleCapabilityEvidenceSql(),
            updatedAt: now,
          })
          .where(eq(executionHosts.id, scope.hostId));
      }

      return {
        status: 426,
        body: {
          reason: "incompatible_wire_version",
          message:
            "The supervisor and Web have no common execution-host wire version",
          supportedWireVersions: SUPPORTED_EXECUTION_HOST_WIRE_VERSIONS,
        },
      };
    }

    const [prior] = await tx
      .select()
      .from(executionHostSessionOffers)
      .where(
        and(
          eq(executionHostSessionOffers.hostId, scope.hostId),
          eq(executionHostSessionOffers.mode, mode),
        ),
      );

    if (
      prior &&
      prior.attemptId === input.attemptId &&
      prior.credentialGeneration === credential.generation &&
      prior.expiresAt > now
    ) {
      if (prior.helloDigest !== helloDigest)
        throw new EnrollmentProblem(
          409,
          "session_offer_conflict",
          "The same attempt already offered different capabilities",
        );

      return offerResponse(prior);
    }
    const modeOperations =
      mode === "wss"
        ? executionHostWssOperations
        : hello.capabilities.includes(HTTPS_POLL_LEDGER_CAPABILITY)
          ? [
              ...executionHostPollControlOperations,
              ...(hello.capabilities.includes(HTTPS_POLL_EVENTS_CAPABILITY)
                ? (["streamRuntimeEvents", "acknowledgeRuntimeEvents"] as const)
                : []),
              ...(hello.capabilities.includes(HTTPS_POLL_OBJECT_READ_CAPABILITY)
                ? (["openRuntimeObjectContent"] as const)
                : []),
              ...(hello.capabilities.includes(
                HTTPS_POLL_OBJECT_UPLOAD_CAPABILITY,
              )
                ? (["uploadRuntimeObject"] as const)
                : []),
            ]
          : executionHostPollReadOperations;
    const offer = {
      id: randomUUID(),
      credentialGeneration: credential.generation,
      attemptId: input.attemptId,
      hello,
      helloDigest,
      wireVersion,
      effectiveOperations: [...modeOperations, LOCAL_SLOT_CLAIMS_CAPABILITY, PROTECTED_WORKSPACE_INPUTS,
        ...(modeOperations.some((operation) => operation === "uploadRuntimeObject") ? [MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY] : []),
        ...(modeOperations.some((operation) => operation === "checkProjectRunner") ? [PROJECT_RUNNER_CHECK_CAPABILITY] : []),
        ...(modeOperations.some((operation) => operation === "probeProjectFacade") ? [facadeHttpsProbeCapability] : [])]
        .filter((operation) => hello.capabilities.includes(operation) &&
          (operation !== "checkProjectRunner" || hello.capabilities.includes(PROJECT_RUNNER_CHECK_CAPABILITY))),
      attachmentId: null,
      gatewayId: null,
      expiresAt: new Date(now.getTime() + EXECUTION_HOST_SESSION_OFFER_TTL_MS),
    };
    const [stored] = await tx
      .insert(executionHostSessionOffers)
      .values({ hostId: scope.hostId, mode, ...offer })
      .onConflictDoUpdate({
        target: [
          executionHostSessionOffers.hostId,
          executionHostSessionOffers.mode,
        ],
        set: offer,
      })
      .returning();

    if (!stored)
      throw new Error(
        "Postgres did not return the prepared execution host offer",
      );

    return offerResponse(stored);
  });
}
