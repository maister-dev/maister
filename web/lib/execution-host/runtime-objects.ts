import "server-only";

import type { Db } from "./db";
import type {
  ExecutionHostTransport,
  RuntimeObjectContent,
  RuntimeObjectContentStream,
  RuntimeObjectMetadata,
} from "./contracts";
import type { BoundClient } from "./client";
import type { RuntimeObjectKind, RuntimeObjectRetentionClass } from "./types";
import type { ExecutionHost, ExecutionRuntimeObject } from "@/lib/db/schema";

import { randomUUID, createHash } from "node:crypto";

import { and, eq, inArray, sql } from "drizzle-orm";

import {
  MAX_OBJECT_RESPONSE_BYTES,
  objectDigest,
  objectEtag,
  parseObjectContentRange,
} from "../../../runtime/object-integrity";
import { SCRATCH_UPLOAD_PREFIX } from "../../../runtime/passive-media-profile";

import { transportForExecutionHost } from "./default-transport";
import { retryBusyRuntimeObjectRead } from "./runtime-object-content";
import {
  reduceRuntimeObjectEvidence,
  runtimeObjectBindingMatches,
  type RuntimeObjectBinding,
} from "./runtime-object-evidence";
import { isAbandonedScratchAttachment } from "./runtime-object-holds";
import { openVerifiedMultiRangeStream } from "./runtime-object-multi-range";
import {
  openQueuedRuntimeObjectResponse,
  openVerifiedRuntimeObjectResponse,
} from "./runtime-object-response";
import { openSharedMediaContent } from "./shared-media-locations";

import {
  executionCommands,
  executionHosts,
  executionRuntimeObjects,
  mediaPublications,
  runs,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { applicationLifecycle } from "@/lib/server-lifecycle";

export const MAX_RUNTIME_OBJECT_BYTES = 26_214_400;

const RUNTIME_OBJECT_UUID_NAMESPACE = Buffer.from(
  "6ba7b8119dad11d180b400c04fd430c8",
  "hex",
);

export type RuntimeObjectWithRun = {
  object: ExecutionRuntimeObject;
  projectId: string | null;
  companyId: string | null;
  localPackageId: string | null;
  createdByUserId: string | null;
  runKind?: typeof runs.$inferSelect.runKind;
  executionHost: ExecutionHost;
  sharedPrimary?: boolean;
};

export type RuntimeObjectTransportResolver = (
  host: ExecutionHost,
) => Promise<ExecutionHostTransport>;

function integrityError(runId: string, message: string): MaisterError {
  return new MaisterError("CONFLICT", message, {
    details: { reason: "runtime_object_integrity_mismatch", runId },
  });
}

export function assertRuntimeObjectContentHeaders(input: {
  runId: string;
  sizeBytes: bigint;
  range?: { start: number; end?: number };
  contentLength: number | null;
  contentRange: string | null;
}): void {
  const total = Number(input.sizeBytes);

  if (!Number.isSafeInteger(total) || total < 0) {
    throw integrityError(
      input.runId,
      "runtime object catalogue size is invalid",
    );
  }
  if (!input.range) {
    if (input.contentRange !== null || input.contentLength !== total) {
      throw integrityError(
        input.runId,
        "runtime object response length differs from its manager catalogue",
      );
    }

    return;
  }

  const parsed = parseObjectContentRange(input.contentRange);
  const start = parsed?.start ?? NaN;
  const end = parsed?.end ?? NaN;
  const responseTotal = parsed?.total ?? NaN;
  const expectedEnd = input.range.end ?? total - 1;

  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    !Number.isSafeInteger(responseTotal) ||
    start !== input.range.start ||
    end !== expectedEnd ||
    responseTotal !== total ||
    input.contentLength !== end - start + 1
  ) {
    throw integrityError(
      input.runId,
      "runtime object range metadata differs from its manager catalogue",
    );
  }
}

// A bounded reader asks for its whole byte budget, which routinely exceeds the
// object it reads. RFC 7233 reads a last-byte-pos past the end as "to the end",
// but this object contract refuses `end >= total` on BOTH sides of the wire
// (`parseObjectContentRange`, `assertRuntimeObjectContentHeaders`, and the
// host's own range parser), so the window is narrowed against the authoritative
// catalogue before it is asked for. A window that already covers the object is
// read whole — the only readable form of a zero-byte object. A start at or past
// the end stays unsatisfiable and is left for the host to refuse.
function clampRangeToCatalogue(
  range: { start: number; end?: number } | undefined,
  sizeBytes: bigint | null,
): { start: number; end?: number } | undefined {
  const total = sizeBytes === null ? NaN : Number(sizeBytes);

  if (!range || range.end === undefined || !Number.isSafeInteger(total))
    return range;
  if (range.end < range.start) return range;
  if (range.end < total) return range;
  if (range.start === 0) return undefined;

  return range.start >= total ? range : { start: range.start, end: total - 1 };
}

// A retried manager operation must address the same host object. The ID binds
// that operation to the exact bytes without leaking a manager-selected path.
export function deterministicRuntimeObjectId(input: {
  runId: string;
  sourceKey: string;
  sha256: string;
}): string {
  const name = [
    "urn:maister:runtime-object",
    `run:${encodeURIComponent(input.runId)}`,
    `source:${encodeURIComponent(input.sourceKey)}`,
    `sha256:${input.sha256}`,
  ].join(":");
  const bytes = Buffer.from(
    createHash("sha1")
      .update(RUNTIME_OBJECT_UUID_NAMESPACE.toString("hex"), "hex")
      .update(name, "utf8")
      .digest()
      .subarray(0, 16),
  );

  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");

  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function deterministicRuntimeOutputObjectId(input: {
  runId: string;
  sourceKey: string;
}): string {
  return deterministicRuntimeObjectId({
    ...input,
    sha256: createHash("sha256")
      .update(`runtime-output-allocation:${input.sourceKey}`, "utf8")
      .digest("hex"),
  });
}

// The manager never chooses a host path. It reserves an opaque object ID through
// the run-bound command ledger, transfers a bounded byte buffer, and lets the
// host's durable runtime event make the manager catalogue authoritative.
export async function publishRuntimeObject(input: {
  client: BoundClient;
  objectId?: string;
  kind: RuntimeObjectKind;
  logicalName: string;
  mimeType: string;
  generation?: number;
  retentionClass: RuntimeObjectRetentionClass;
  expiresAt?: string | null;
  bytes: Uint8Array;
  /** Internal-only opt-in for Scratch upload reservations; never serialized to the wire. */
  allowScratchUploadPrefix?: boolean;
}): Promise<{ objectId: string; metadata: RuntimeObjectMetadata }> {
  if (
    input.logicalName.startsWith(SCRATCH_UPLOAD_PREFIX) &&
    input.allowScratchUploadPrefix !== true
  ) {
    throw new MaisterError(
      "PRECONDITION",
      "runtime object logical name uses a reserved scratch upload prefix",
      { details: { reason: "runtime_object_logical_name_reserved" } },
    );
  }
  if (input.bytes.byteLength > MAX_RUNTIME_OBJECT_BYTES) {
    throw new MaisterError(
      "PRECONDITION",
      `runtime object exceeds the ${MAX_RUNTIME_OBJECT_BYTES}-byte limit`,
      { details: { reason: "runtime_object_integrity_mismatch" } },
    );
  }
  const objectId = input.objectId ?? randomUUID();
  const generation = input.generation ?? 1;
  const sha256 = createHash("sha256").update(input.bytes).digest("hex");
  const reservePayload = {
    objectId,
    kind: input.kind,
    logicalName: input.logicalName,
    mimeType: input.mimeType,
    sizeBytes: input.bytes.byteLength,
    sha256,
    generation,
    retentionClass: input.retentionClass,
    expiresAt: input.expiresAt,
  };
  const reserved = input.allowScratchUploadPrefix
    ? await input.client.reserveRuntimeObject(reservePayload, {
        allowScratchUploadPrefix: true,
      })
    : await input.client.reserveRuntimeObject(reservePayload);

  if (reserved.state === "available") {
    if (
      reserved.generation === generation &&
      reserved.sizeBytes === input.bytes.byteLength &&
      reserved.sha256 === sha256
    ) {
      return { objectId, metadata: reserved };
    }
    throw new MaisterError(
      "CONFLICT",
      "runtime object ID is already sealed with different content",
      { details: { reason: "runtime_object_integrity_mismatch" } },
    );
  }

  const metadata = await input.client.uploadRuntimeObject({
    objectId,
    generation,
    bytes: input.bytes,
    sha256,
  });

  return { objectId, metadata };
}

export function isRuntimeObjectMissingError(error: unknown): boolean {
  return (
    isMaisterError(error) &&
    error.code === "PRECONDITION" &&
    error.details?.reason === "runtime_object_missing"
  );
}

/**
 * Settle an unsealed `deleting` abandoned Scratch attachment whose reserve was
 * never materialized on the host (host rejected delete with `runtime_object_missing`).
 * Caller runs inside the same transaction that terminalizes `runtime_object.delete`.
 */
export async function settleLostReserveDelete(
  tx: Db,
  binding: RuntimeObjectBinding,
  error: unknown,
  now: Date,
): Promise<boolean> {
  if (!isRuntimeObjectMissingError(error)) return false;

  const [object] = await tx
    .select()
    .from(executionRuntimeObjects)
    .where(eq(executionRuntimeObjects.id, binding.objectId))
    .for("update")
    .limit(1);

  if (
    !object ||
    !runtimeObjectBindingMatches(object, binding) ||
    object.state !== "deleting" ||
    object.sealedAt !== null
  ) {
    return false;
  }

  if (!(await isAbandonedScratchAttachment(tx, object.id))) {
    return false;
  }

  const [blockingCommand] = await tx
    .select({ id: executionCommands.id })
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.runId, binding.runId),
        eq(
          executionCommands.executionAssignmentId,
          binding.executionAssignmentId,
        ),
        eq(executionCommands.executionHostId, binding.executionHostId),
        eq(executionCommands.assignmentEpoch, binding.assignmentEpoch),
        eq(executionCommands.targetSessionId, binding.objectId),
        sql`${executionCommands.payload}->'generation' = to_jsonb(${binding.generation}::integer)`,
        inArray(executionCommands.kind, [
          "runtime_object.reserve",
          "runtime_object.upload",
        ]),
        inArray(executionCommands.state, [
          "queued",
          "delivering",
          "accepted",
          "succeeded",
        ]),
      ),
    )
    .limit(1);

  if (blockingCommand) return false;

  await reduceRuntimeObjectEvidence(tx, binding, {
    kind: "state",
    source: "abandoned_scratch_input",
    state: "deleted",
    deletedAt: now,
  });

  return true;
}

// Object and project identity are loaded together from manager-owned state.
// A URL can select only the opaque IDs; it cannot select a host, assignment,
// or any filesystem location.
export async function getRuntimeObjectForRun(input: {
  db: Db;
  runId: string;
  objectId: string;
}): Promise<RuntimeObjectWithRun | null> {
  const rows = await input.db
    .select({
      object: executionRuntimeObjects,
      projectId: runs.projectId,
      companyId: runs.companyId,
      localPackageId: runs.localPackageId,
      createdByUserId: runs.createdByUserId,
      runKind: runs.runKind,
      executionHost: executionHosts,
      sharedPrimary: sql<boolean>`exists (select 1 from ${mediaPublications}
        where ${mediaPublications.reservedObjectId} = ${executionRuntimeObjects.id}
          and ${mediaPublications.objectId} = ${executionRuntimeObjects.id}
          and ${mediaPublications.generation} = ${executionRuntimeObjects.generation}
          and ${mediaPublications.runId} = ${executionRuntimeObjects.runId}
          and ${mediaPublications.state} = 'available'
          and ${mediaPublications.storageProfile} <> 'host-filesystem')`,
    })
    .from(executionRuntimeObjects)
    .innerJoin(runs, eq(runs.id, executionRuntimeObjects.runId))
    .innerJoin(
      executionHosts,
      eq(executionHosts.id, executionRuntimeObjects.executionHostId),
    )
    .where(
      and(
        eq(executionRuntimeObjects.id, input.objectId),
        eq(executionRuntimeObjects.runId, input.runId),
      ),
    )
    .limit(1);

  return rows[0] ?? null;
}

function revoked(cause?: unknown): MaisterError {
  return new MaisterError("UNAUTHORIZED", "The evidence source changed before disclosure", {
    cause, details: { reason: "source_access_revoked" },
  });
}

export function assertSameSource(expected: RuntimeObjectWithRun, current: RuntimeObjectWithRun | null): void {
  const pinned = expected.object;
  const object = current?.object;
  if (!current || !object || expected.projectId !== current.projectId ||
      expected.companyId !== current.companyId || expected.localPackageId !== current.localPackageId ||
      expected.createdByUserId !== current.createdByUserId || expected.runKind !== current.runKind ||
      expected.sharedPrimary !== current.sharedPrimary ||
      expected.executionHost.hostKey !== current.executionHost.hostKey ||
      expected.executionHost.kind !== current.executionHost.kind ||
      pinned.runId !== object.runId || pinned.id !== object.id ||
      pinned.executionHostId !== object.executionHostId || pinned.executionAssignmentId !== object.executionAssignmentId ||
      pinned.assignmentEpoch !== object.assignmentEpoch || pinned.runSessionIncarnationId !== object.runSessionIncarnationId ||
      pinned.generation !== object.generation || pinned.sha256 !== object.sha256 ||
      pinned.sizeBytes !== object.sizeBytes || pinned.kind !== object.kind || pinned.mimeType !== object.mimeType ||
      pinned.retentionClass !== object.retentionClass || pinned.expiresAt?.getTime() !== object.expiresAt?.getTime() ||
      pinned.logicalName !== object.logicalName || pinned.state !== object.state)
    throw revoked();
}

type ObjectRead = {
  expected?: RuntimeObjectWithRun;
  authorizeWindow?: () => Promise<void>;
  db: Db;
  runId: string;
  objectId: string;
  range?: { start: number; end?: number };
  signal?: AbortSignal;
  transportForHost?: RuntimeObjectTransportResolver;
};

export async function readRuntimeObjectContent(input: ObjectRead): Promise<{
  object: ExecutionRuntimeObject;
  content: RuntimeObjectContent;
}> {
  return readVerifiedRuntimeObject(await openRuntimeObjectContent(input));
}

export async function readQueuedRuntimeObjectContent(input: ObjectRead): Promise<{
  object: ExecutionRuntimeObject;
  content: RuntimeObjectContent;
}> {
  return readVerifiedRuntimeObject(await openCatalogueObject(input, openQueuedRuntimeObjectResponse));
}

async function readVerifiedRuntimeObject(opened: CatalogueRead): Promise<{
  object: ExecutionRuntimeObject;
  content: RuntimeObjectContent;
}> {
  const bytes = new Uint8Array(await new Response(opened.content.body).arrayBuffer());
  await opened.recheck();

  return {
    object: opened.object,
    content: {
      bytes,
      contentRange: opened.content.contentRange,
      contentDigest: opened.content.contentDigest,
      reprDigest: opened.content.reprDigest,
      etag: opened.content.etag,
    },
  };
}

type CatalogueRead = {
  object: ExecutionRuntimeObject;
  content: RuntimeObjectContentStream;
  recheck: () => Promise<void>;
};

export async function openRuntimeObjectContent(input: ObjectRead): Promise<CatalogueRead> {
  return openCatalogueObject(input, openVerifiedRuntimeObjectResponse);
}

async function openCatalogueObject(
  input: ObjectRead,
  verify: typeof openVerifiedRuntimeObjectResponse,
): Promise<CatalogueRead> {
  const loaded = await getRuntimeObjectForRun(input);

  if (input.expected) assertSameSource(input.expected, loaded);
  if (!loaded) {
    throw new MaisterError(
      "PRECONDITION",
      "runtime object was not found for this run",
      {
        details: { reason: "runtime_object_missing", runId: input.runId },
      },
    );
  }
  const state = loaded.object.state;
  const usableSharedPrimary = loaded.sharedPrimary && (state === "missing" || state === "corrupt");
  if (!loaded.object.sha256 || (state !== "available" && !usableSharedPrimary)) {
    // OBJ-07: a tombstone, verified corruption and missing bytes are distinct
    // typed outcomes decided from the catalogue, without consulting the host.
    const reason =
      state === "deleted" || state === "deleting"
        ? "runtime_object_deleted"
        : state === "corrupt"
          ? "runtime_object_integrity_mismatch"
          : "runtime_object_missing";

    throw new MaisterError(
      "PRECONDITION",
      `runtime object content is not available (${state})`,
      { details: { reason, runId: input.runId } },
    );
  }
  const range = clampRangeToCatalogue(input.range, loaded.object.sizeBytes);
  const { sha256, generation, sizeBytes } = loaded.object;
  const { executionHost } = loaded;
  const outbound = executionHost.kind === "outbound";
  if (sizeBytes === null)
    throw integrityError(
      input.runId,
      "available runtime object has no manager catalogue size",
    );

  const total = Number(sizeBytes);
  const reqStart = range?.start ?? 0;
  const reqEnd = range ? (range.end ?? total - 1) : total - 1;
  const reqLength = total === 0 && !range ? 0 : reqEnd - reqStart + 1;

  if (reqLength < 0 || (range && reqEnd < reqStart)) {
    throw new MaisterError("PRECONDITION", "Runtime object range is invalid", {
      details: { reason: "runtime_object_range_invalid", runId: input.runId },
    });
  }

  const recheck = async (): Promise<void> => {
    try {
      await input.authorizeWindow?.();
    } catch (error) {
      if (error instanceof MaisterError && (error.code === "UNAUTHORIZED" ||
          error.details?.reason === "resource_unavailable" || error.details?.reason === "run_unavailable" ||
          error.details?.reason === "runtime_object_not_found"))
        throw revoked(error);
      throw error;
    }
    assertSameSource(loaded, await getRuntimeObjectForRun(input));
  };

  const release = async (content: RuntimeObjectContentStream): Promise<CatalogueRead> => {
    try {
      await recheck();
      return { object: loaded.object, content, recheck };
    } catch (error) {
      await content.body.cancel();
      throw error;
    }
  };

  const openSingleWindow = async (
    windowRange: { start: number; end?: number } | undefined,
  ): Promise<RuntimeObjectContentStream> => {
    const verifyContent = () =>
      verify(
        async () => {
          await recheck();
          async function openHostContent(): Promise<RuntimeObjectContentStream> {
            const options = { range: windowRange, signal: input.signal };
            if (input.transportForHost) {
              const transport = await input.transportForHost(executionHost);
              return transport.openRuntimeObjectContent(input.objectId, options);
            }
            if (executionHost.kind === "outbound") {
              const open = applicationLifecycle()?.openExecutionHostObject;
              if (!open)
                throw new MaisterError(
                  "EXECUTOR_UNAVAILABLE",
                  "The execution host object gateway is unavailable",
                  {
                    details: { reason: "host_channel_unavailable" },
                  },
                );
              return open(executionHost.id, input.objectId, options);
            }
            return transportForExecutionHost(executionHost).openRuntimeObjectContent(
              input.objectId,
              options,
            );
          }
          const content = await openHostContent();

          try {
            if (
              content.reprDigest !== objectDigest(sha256) ||
              content.etag !== objectEtag(generation, sha256)
            )
              throw integrityError(
                input.runId,
                "runtime object representation differs from its manager catalogue",
              );
            assertRuntimeObjectContentHeaders({
              runId: input.runId,
              sizeBytes,
              range: windowRange,
              contentLength: content.contentLength,
              contentRange: content.contentRange,
            });
          } catch (error) {
            await content.body.cancel();
            throw error;
          }
          return content;
        },
        {
          range: windowRange,
          signal: input.signal,
        },
      );
    return outbound && !input.transportForHost && !loaded.sharedPrimary
      ? await retryBusyRuntimeObjectRead(
          verifyContent,
          { objectId: input.objectId, runId: input.runId },
          input.signal,
        )
      : await verifyContent();
  };


  try {
    if (loaded.sharedPrimary) {
      await recheck();
      // Single-pass verified S3 stream (no 4x25 MiB amplification).
      const queued = verify === openQueuedRuntimeObjectResponse;
      const openShared = async (): Promise<RuntimeObjectContentStream> => {
        const opened = await openSharedMediaContent(
          input.db,
          loaded.object,
          range,
          input.signal,
          { queued },
        );

        try {
          if (
            opened.reprDigest !== objectDigest(sha256) ||
            opened.etag !== objectEtag(generation, sha256)
          )
            throw integrityError(
              input.runId,
              "runtime object representation differs from its manager catalogue",
            );
          assertRuntimeObjectContentHeaders({
            runId: input.runId,
            sizeBytes,
            range,
            contentLength: opened.contentLength,
            contentRange: opened.contentRange,
          });
        } catch (error) {
          await opened.body.cancel().catch(() => undefined);
          throw error;
        }

        return opened;
      };
      const content =
        reqLength <= MAX_OBJECT_RESPONSE_BYTES
          ? await verify(openShared, { range, signal: input.signal })
          : await openShared();

      return await release(content);
    }
    if (reqLength > MAX_OBJECT_RESPONSE_BYTES) {
      // Assemble >8 MiB whole/range reads across sequential verified <=8 MiB windows.
      const assembled = await openVerifiedMultiRangeStream({
        runId: input.runId,
        totalSize: total,
        generation,
        sha256,
        requestedRange: range,
        openWindow: (winRange) => openSingleWindow(winRange),
        recheckAfter: recheck,
        signal: input.signal,
      });
      return { object: loaded.object, content: assembled, recheck };
    }

    return await release(await openSingleWindow(range));
  } catch (error) {
    if (
      error instanceof MaisterError &&
      error.details?.reason === "runtime_object_integrity_mismatch"
    ) {
      throw integrityError(
        input.runId,
        "runtime object response bytes failed integrity verification",
      );
    }
    throw error;
  }
}
