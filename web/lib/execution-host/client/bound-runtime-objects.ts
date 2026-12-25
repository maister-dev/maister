import type { Db } from "../db";
import type { ReserveRuntimeObjectPayload } from "../contracts";
import type { CommandEnvelope } from "../types";
import type { BoundClient, BoundClientContext, UploadReader } from "./types";

import { createHash } from "node:crypto";

import { and, asc, eq, inArray, sql } from "drizzle-orm";

import { SCRATCH_UPLOAD_PREFIX } from "../../../../runtime/passive-media-profile";
import { casTransition } from "../commands";
import { COMMAND_POLICY } from "@/lib/execution-host/deliverer-policy";
import {
  reduceRuntimeObjectEvidence,
  runtimeObjectBindingMatches,
} from "../runtime-object-evidence";
import {
  assertAbandonedAttachmentUnreferenced,
  assertRuntimeObjectHasNoMediaHold,
  isAbandonedScratchAttachment,
} from "../runtime-object-holds";
import { readRuntimeObjectMetadata } from "../runtime-object-metadata";
import {
  isRuntimeObjectMissingError,
  settleLostReserveDelete,
} from "../runtime-objects";
import { runEventWakeBus } from "../events/run-wake";
import { isMaisterError, MaisterError } from "@/lib/errors";
import {
  executionCommands,
  executionRuntimeObjects,
  runs,
} from "@/lib/db/schema";

function guardUploadSource(
  readWindow: UploadReader,
  hadPriorAttempt: () => boolean,
): UploadReader {
  return async (offset, length) => {
    try {
      return await readWindow(offset, length);
    } catch (error) {
      if (
        isMaisterError(error) &&
        error.details?.reason === "runtime_object_integrity_mismatch"
      )
        throw error;
      const isAssignmentFenced =
        isMaisterError(error) && error.details?.reason === "assignment_fenced";

      // Revocation or abort after window 0 (or on a retry attempt) cannot prove
      // the host fenced its upload writer; hold for receipt reconciliation.
      if (!isAssignmentFenced && offset === 0 && !hadPriorAttempt())
        throw error;
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "Upload source ownership changed",
        {
          cause: error,
          details: {
            reason: "runtime_object_upload_interrupted",
            sourceRevoked: true,
          },
        },
      );
    }
  };
}

export function createBoundRuntimeObjectMethods(
  ctx: BoundClientContext,
): Pick<
  BoundClient,
  "reserveRuntimeObject" | "uploadRuntimeObject" | "deleteRuntimeObject"
> {
  const { db, host, transport, logger, deps } = ctx;

  return {
    async reserveRuntimeObject(payload, options) {
      const current = ctx.getCurrent();
      const usesScratchUploadPrefix = payload.logicalName.startsWith(
        SCRATCH_UPLOAD_PREFIX,
      );

      if (
        usesScratchUploadPrefix &&
        options?.allowScratchUploadPrefix !== true
      ) {
        throw new MaisterError(
          "PRECONDITION",
          "runtime object logical name uses a reserved scratch upload prefix",
          { details: { reason: "runtime_object_logical_name_reserved" } },
        );
      }
      const expiresAt = payload.expiresAt ? new Date(payload.expiresAt) : null;

      if (
        !Number.isSafeInteger(payload.sizeBytes) ||
        payload.sizeBytes < 0 ||
        !Number.isSafeInteger(payload.generation) ||
        payload.generation < 1 ||
        !/^[a-f0-9]{64}$/.test(payload.sha256) ||
        (expiresAt !== null && !Number.isFinite(expiresAt.getTime()))
      )
        throw new MaisterError(
          "PRECONDITION",
          "runtime object declaration is invalid",
        );
      const issued = await db.transaction(async (tx) => {
        await options?.assertCommit?.(tx);
        if (usesScratchUploadPrefix) {
          const [run] = await tx
            .select({ runKind: runs.runKind })
            .from(runs)
            .where(eq(runs.id, current.runId))
            .limit(1);

          if (run?.runKind !== "scratch") {
            throw new MaisterError(
              "PRECONDITION",
              "runtime object logical name uses a reserved scratch upload prefix",
              { details: { reason: "runtime_object_logical_name_reserved" } },
            );
          }
        }
        await tx
          .insert(executionRuntimeObjects)
          .values({
            id: payload.objectId,
            runId: current.runId,
            executionHostId: host.id,
            executionAssignmentId: current.id,
            assignmentEpoch: current.epoch,
            kind: payload.kind,
            logicalName: payload.logicalName,
            mimeType: payload.mimeType,
            declaredSizeBytes: BigInt(payload.sizeBytes),
            declaredSha256: payload.sha256,
            generation: payload.generation,
            retentionClass: payload.retentionClass,
            state: "pending",
            expiresAt,
          })
          // As in content projection, both id and (run_id, id, generation)
          // arbitrate concurrent inserts before we validate the locked row.
          .onConflictDoNothing();
        const rows = await tx
          .select()
          .from(executionRuntimeObjects)
          .where(eq(executionRuntimeObjects.id, payload.objectId))
          .for("update")
          .limit(1);
        const existing = rows[0];

        if (existing) {
          const sameIntent =
            runtimeObjectBindingMatches(
              existing,
              ctx.objectBinding(payload.objectId, payload.generation),
            ) &&
            existing.declaredSizeBytes === BigInt(payload.sizeBytes) &&
            existing.declaredSha256 === payload.sha256 &&
            existing.kind === payload.kind &&
            existing.logicalName === payload.logicalName &&
            existing.mimeType === payload.mimeType &&
            existing.generation === payload.generation &&
            existing.retentionClass === payload.retentionClass &&
            existing.expiresAt?.getTime() === expiresAt?.getTime() &&
            (existing.state === "pending" ||
              (existing.state === "available" &&
                existing.sizeBytes === BigInt(payload.sizeBytes) &&
                existing.sha256 === payload.sha256));

          if (!sameIntent) {
            logger.warn(
              {
                ...ctx.objectBinding(payload.objectId, payload.generation),
                evidenceSource: "reserve",
                conflictReason: "declaration_or_identity_conflict",
              },
              "runtime-object-intent-refused",
            );
            throw new MaisterError(
              "CONFLICT",
              "runtime object ID is already bound to different metadata",
              { details: { reason: "command_invariant_conflict" } },
            );
          }
        } else {
          throw new MaisterError(
            "CONFLICT",
            "runtime object intent disappeared during reservation",
          );
        }

        await options?.onIntent?.(tx);

        return ctx.issue(
          tx,
          "runtime_object.reserve",
          payload,
          payload.objectId,
        );
      });

      const metadata = await ctx.deliver(
        issued,
        (env) =>
          transport.reserveRuntimeObject(
            env as CommandEnvelope<ReserveRuntimeObjectPayload>,
            ctx.timeoutFor("runtime_object.reserve"),
          ),
        {
          targetSessionId: payload.objectId,
          onAck: async (tx, ackMetadata) => {
            if (ackMetadata.state === "available")
              await reduceRuntimeObjectEvidence(
                tx,
                ctx.objectBinding(payload.objectId, payload.generation),
                {
                  kind: "seal",
                  source: "ack",
                  metadata: ackMetadata,
                },
              );
          },
        },
      );

      runEventWakeBus.wake(current.runId);

      return metadata;
    },
    async uploadRuntimeObject(input, options) {
      const current = ctx.getCurrent();
      const kind = "runtime_object.upload";
      const resolvedSizeBytes =
        input.bytes !== undefined ? input.bytes.byteLength : input.sizeBytes;

      if (
        resolvedSizeBytes === undefined ||
        !Number.isSafeInteger(resolvedSizeBytes) ||
        resolvedSizeBytes < 0 ||
        (input.bytes === undefined && input.readWindow === undefined)
      ) {
        throw new MaisterError(
          "PRECONDITION",
          "Runtime upload requires bytes or a lazy window reader with exact size",
          { details: { reason: "runtime_object_integrity_mismatch" } },
        );
      }
      const payload = {
        objectId: input.objectId,
        generation: input.generation,
        sizeBytes: resolvedSizeBytes,
        sha256: input.sha256,
      };
      const binding = ctx.objectBinding(input.objectId, input.generation);

      if (
        input.bytes !== undefined &&
        createHash("sha256").update(input.bytes).digest("hex") !== input.sha256
      )
        throw new MaisterError(
          "PRECONDITION",
          "Runtime upload bytes differ from the declared digest",
          {
            details: { reason: "runtime_object_integrity_mismatch" },
          },
        );
      const original = await db.transaction(async (tx) => {
        await options?.assertCommit?.(tx);
        const [object] = await tx
          .select()
          .from(executionRuntimeObjects)
          .where(eq(executionRuntimeObjects.id, input.objectId))
          .for("no key update");

        if (
          !object ||
          !runtimeObjectBindingMatches(object, binding) ||
          object.declaredSizeBytes !== BigInt(payload.sizeBytes) ||
          object.declaredSha256 !== payload.sha256 ||
          (object.state !== "pending" && object.state !== "available")
        )
          throw new MaisterError(
            "CONFLICT",
            "Runtime object upload differs from its retained declaration",
            {
              details: {
                reason: "runtime_object_integrity_mismatch",
                objectId: input.objectId,
              },
            },
          );
        const [existing] = await tx
          .select()
          .from(executionCommands)
          .where(
            and(
              eq(executionCommands.executionAssignmentId, current.id),
              eq(executionCommands.executionHostId, host.id),
              eq(executionCommands.assignmentEpoch, current.epoch),
              eq(executionCommands.kind, kind),
              eq(executionCommands.targetSessionId, input.objectId),
              sql`${executionCommands.payload}->'generation' = to_jsonb(${input.generation}::integer)`,
              inArray(executionCommands.state, [
                "queued",
                "delivering",
                "accepted",
                "succeeded",
              ]),
            ),
          )
          .orderBy(
            sql`${executionCommands.state} = 'succeeded' DESC`,
            asc(executionCommands.createdAt),
            asc(executionCommands.id),
          )
          .limit(1);

        if (!existing)
          return (await ctx.issue(tx, kind, payload, input.objectId)).row;
        if (
          existing.payload.sizeBytes !== payload.sizeBytes ||
          existing.payload.sha256 !== payload.sha256
        )
          throw new MaisterError(
            "CONFLICT",
            "Runtime object upload differs from its original command",
            {
              details: {
                reason: "runtime_object_integrity_mismatch",
                commandId: existing.id,
              },
            },
          );
        if (
          existing.state === "delivering" &&
          existing.transportState === "reconciliation_required" &&
          (!existing.nextAttemptAt ||
            existing.nextAttemptAt.getTime() <= Date.now())
        ) {
          const rearmed = await casTransition(
            tx,
            existing.id,
            ["delivering"],
            existing.attempts,
            {
              state: "queued",
              deliveringSince: null,
              nextAttemptAt: null,
              maxAttempts: Math.max(
                existing.maxAttempts,
                existing.attempts + 1,
              ),
            },
          );

          return rearmed.row ?? existing;
        }

        return existing;
      });

      let priorUploadAttempts = original.attempts;
      const metadata = await ctx.deliverRetained({
        kind,
        original,
        payload,
        send: async (env) => {
          const isRetry = priorUploadAttempts > 0;

          priorUploadAttempts += 1;
          const readWindow =
            input.readWindow &&
            guardUploadSource(input.readWindow, () => isRetry);
          const directBytes =
            input.bytes !== undefined
              ? input.bytes
              : host.kind !== "outbound" && readWindow
                ? await readWindow(0, resolvedSizeBytes)
                : undefined;

          if (
            directBytes !== undefined &&
            input.bytes === undefined &&
            (directBytes.byteLength !== resolvedSizeBytes ||
              createHash("sha256").update(directBytes).digest("hex") !==
                input.sha256)
          ) {
            throw new MaisterError(
              "PRECONDITION",
              "Runtime upload bytes differ from the declared digest",
              { details: { reason: "runtime_object_integrity_mismatch" } },
            );
          }

          return transport.uploadRuntimeObject({
            objectId: input.objectId,
            envelope: {
              command: env.command,
              fence: env.fence,
              payload: {
                generation: input.generation,
                sizeBytes: resolvedSizeBytes,
                sha256: input.sha256,
              },
            },
            ...(directBytes !== undefined ? { bytes: directBytes } : {}),
            ...(readWindow ? { readWindow } : {}),
            timeoutMs: COMMAND_POLICY[kind].timeoutMs,
          });
        },
        readResult: readRuntimeObjectMetadata,
        pendingReason: "delivery_deferred",
        onAck: async (tx, ackMetadata) => {
          await reduceRuntimeObjectEvidence(tx, binding, {
            kind: "seal",
            source: "ack",
            metadata: ackMetadata,
          });
        },
      });

      runEventWakeBus.wake(current.runId);

      return metadata;
    },
    async deleteRuntimeObject(input, opts) {
      const current = ctx.getCurrent();
      const binding = ctx.objectBinding(input.objectId, input.generation);
      const issued = await db.transaction(async (tx) => {
        const rows = await tx
          .select()
          .from(executionRuntimeObjects)
          .where(eq(executionRuntimeObjects.id, input.objectId))
          .for("update")
          .limit(1);
        const object = rows[0];

        if (
          !object ||
          object.runId !== current.runId ||
          object.executionHostId !== host.id ||
          object.executionAssignmentId !== current.id ||
          object.assignmentEpoch !== current.epoch ||
          object.generation !== input.generation
        ) {
          throw new MaisterError(
            "CONFLICT",
            "runtime object deletion does not match its immutable assignment binding",
            { details: { reason: "assignment_fenced" } },
          );
        }
        const abandoned =
          (object.state === "pending" ||
            object.state === "available" ||
            object.state === "deleting") &&
          object.kind === "attachment" &&
          (await isAbandonedScratchAttachment(tx, object.id));

        if (
          !abandoned &&
          object.state !== "available" &&
          object.state !== "deleting" &&
          object.state !== "deleted"
        ) {
          throw new MaisterError(
            "PRECONDITION",
            `runtime object ${input.objectId} cannot be deleted from state ${object.state}`,
            { details: { reason: "runtime_object_missing" } },
          );
        }
        if (abandoned) await assertAbandonedAttachmentUnreferenced(tx, object);
        if (abandoned || object.state === "available")
          await assertRuntimeObjectHasNoMediaHold(tx as Db, object);
        await opts?.guard?.(tx as Db, object);
        await reduceRuntimeObjectEvidence(tx, binding, {
          kind: "state",
          source: abandoned ? "abandoned_scratch_input" : "delete_intent",
          state: "deleting",
          deletedAt: null,
        });

        return ctx.issue(
          tx,
          "runtime_object.delete",
          { generation: input.generation },
          input.objectId,
        );
      });

      let settled = false;

      try {
        return await ctx.deliver(
          issued,
          (env) =>
            transport.deleteRuntimeObject(
              input.objectId,
              env as CommandEnvelope<{ generation: number }>,
              ctx.timeoutFor("runtime_object.delete"),
            ),
          {
            targetSessionId: input.objectId,
            onAck: async (tx) => {
              await reduceRuntimeObjectEvidence(tx, binding, {
                kind: "state",
                source: "delete_ack",
                state: "deleted",
                deletedAt: deps.now?.() ?? new Date(),
              });
            },
            onReject: async (tx, error) => {
              settled = false;
              settled = await settleLostReserveDelete(
                tx,
                binding,
                error,
                deps.now?.() ?? new Date(),
              );
            },
          },
        );
      } catch (error) {
        if (settled && isRuntimeObjectMissingError(error)) return;
        throw error;
      }
    },
  };
}
