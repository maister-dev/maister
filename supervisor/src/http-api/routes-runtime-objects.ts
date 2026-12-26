import type { FastifyReply, FastifyRequest } from "fastify";
import type { CommandOutcome } from "../command-receipts";
import type { AppendRuntimeEventInput } from "../host-state";
import type { RuntimeObjectPublicMetadata } from "../runtime-objects";
import type { CommandEnvelope } from "../types";
import type { HttpApiContext } from "./context";
import type { SessionIdParams } from "./types";

import { z } from "zod";

import {
  MAX_OBJECT_RESPONSE_BYTES,
  objectDigest,
  objectEtag,
} from "../../../runtime/object-integrity";
import {
  MAX_SHARED_MEDIA_BYTES,
  s3MediaStore,
  SharedMediaError,
} from "../../../runtime/s3-media-store";
import { safeDownloadHeaders } from "../../../runtime/safe-download";
import { MAX_RUNTIME_OBJECT_BYTES } from "../runtime-objects";
import {
  DeleteRuntimeObjectPayloadSchema,
  ReserveRuntimeObjectPayloadSchema,
  RuntimeObjectUploadHeadersSchema,
  SupervisorError,
} from "../types";

import {
  assertRuntimeObjectDeleteHostKey,
  parseCommandBody,
  runCommand,
  runRestartableUploadCommand,
  runRuntimeObjectDeleteCommand,
} from "./command-runner";
import { parseRuntimeObjectIdParam } from "./context";

function runtimeObjectEvent(
  ctx: HttpApiContext,
  fence: CommandEnvelope["fence"],
  outcome: CommandOutcome,
): AppendRuntimeEventInput | null {
  if (outcome.status >= 400) return null;
  const body = outcome.body as Partial<RuntimeObjectPublicMetadata> | null;

  if (
    !body ||
    typeof body.objectId !== "string" ||
    typeof body.kind !== "string" ||
    typeof body.logicalName !== "string" ||
    typeof body.mimeType !== "string" ||
    typeof body.generation !== "number" ||
    typeof body.retentionClass !== "string" ||
    typeof body.state !== "string" ||
    typeof body.createdAt !== "string"
  ) {
    throw new Error("runtime object command completed without typed metadata");
  }

  return ctx.runtimeEvents.runtimeObjectInput({
    runId: fence.runId,
    assignmentId: fence.assignmentId,
    assignmentEpoch: fence.assignmentEpoch,
    metadata: body as RuntimeObjectPublicMetadata,
  });
}

async function handleReserveRuntimeObject(
  ctx: HttpApiContext,
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const parsed = parseCommandBody(
    req.body,
    "runtime_object.reserve",
    ReserveRuntimeObjectPayloadSchema,
    { route: "POST /runtime-objects" },
  );

  await runCommand(ctx, {
    reply,
    parsed,
    kind: "runtime_object.reserve",
    expectedRunId: parsed.envelope.fence.runId,
    runtimeEvent: (transition) =>
      transition.phase === "accepted"
        ? null
        : runtimeObjectEvent(ctx, parsed.envelope.fence, transition.outcome),
    execute: async () => ({
      status: 201,
      body: await ctx.runtimeObjects.reserve({
        runId: parsed.envelope.fence.runId,
        assignmentId: parsed.envelope.fence.assignmentId,
        assignmentEpoch: parsed.envelope.fence.assignmentEpoch,
        payload: parsed.payload,
      }),
    }),
  });
}

async function handleGetRuntimeObject(
  ctx: HttpApiContext,
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const objectId = parseRuntimeObjectIdParam(req.params);
  const metadata = ctx.runtimeObjects.metadata(objectId);

  if (metadata.sha256) {
    reply.header("ETag", `"${metadata.sha256}"`);
  }
  reply.status(200).send(metadata);
}

async function handlePutRuntimeObjectContent(
  ctx: HttpApiContext,
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const objectId = parseRuntimeObjectIdParam(req.params);
  const rawContentLength = req.headers["content-length"];
  const contentLength =
    typeof rawContentLength === "string" ? Number(rawContentLength) : NaN;

  if (
    Number.isSafeInteger(contentLength) &&
    contentLength > MAX_RUNTIME_OBJECT_BYTES
  ) {
    throw new SupervisorError(
      "PRECONDITION",
      `runtime object upload exceeds ${MAX_RUNTIME_OBJECT_BYTES} bytes`,
      { details: { reason: "runtime_object_too_large" } },
    );
  }
  const headers = RuntimeObjectUploadHeadersSchema.safeParse({
    commandId: req.headers["x-maister-command-id"],
    commandIssuedAt: req.headers["x-maister-command-issued-at"],
    assignmentId: req.headers["x-maister-assignment-id"],
    assignmentEpoch: req.headers["x-maister-assignment-epoch"],
    generation: req.headers["x-maister-object-generation"],
    sizeBytes: req.headers["content-length"],
    sha256: req.headers["x-maister-sha256"],
    contentDigest: req.headers["content-digest"],
  });

  if (!headers.success) {
    throw new SupervisorError(
      "PRECONDITION",
      "runtime object upload headers are invalid",
      {
        details: { reason: "runtime_object_integrity_mismatch" },
      },
    );
  }
  const object = ctx.hostState.getRuntimeObject(objectId);

  if (!object) {
    throw new SupervisorError("PRECONDITION", "runtime object is missing", {
      details: { reason: "runtime_object_missing" },
    });
  }
  const expectedDigest = `sha-256=:${Buffer.from(headers.data.sha256, "hex").toString("base64")}:`;

  if (headers.data.contentDigest !== expectedDigest) {
    throw new SupervisorError(
      "PRECONDITION",
      "Content-Digest does not match x-maister-sha256",
      {
        details: { reason: "runtime_object_integrity_mismatch" },
      },
    );
  }
  const uploadStream = req.body;

  if (
    !uploadStream ||
    typeof uploadStream !== "object" ||
    !(Symbol.asyncIterator in uploadStream)
  ) {
    throw new SupervisorError(
      "PRECONDITION",
      "runtime object upload must be binary",
      {
        details: { reason: "runtime_object_integrity_mismatch" },
      },
    );
  }
  const envelope: CommandEnvelope = {
    command: {
      id: headers.data.commandId,
      kind: "runtime_object.upload",
      issuedAt: headers.data.commandIssuedAt,
    },
    fence: {
      hostKey: ctx.hostState.hostKey,
      assignmentId: headers.data.assignmentId,
      assignmentEpoch: headers.data.assignmentEpoch,
      runId: object.runId,
    },
    payload: {
      objectId,
      generation: headers.data.generation,
      sizeBytes: headers.data.sizeBytes,
      sha256: headers.data.sha256,
    },
  };

  await runRestartableUploadCommand(ctx, {
    reply,
    parsed: { envelope, payload: envelope.payload },
    expectedRunId: object.runId,
    runtimeEvent: (transition) =>
      transition.phase === "accepted"
        ? null
        : runtimeObjectEvent(ctx, envelope.fence, transition.outcome),
    execute: async () => ({
      status: 200,
      body: await ctx.runtimeObjects.upload({
        objectId,
        assignmentId: headers.data.assignmentId,
        assignmentEpoch: headers.data.assignmentEpoch,
        generation: headers.data.generation,
        sizeBytes: headers.data.sizeBytes,
        sha256: headers.data.sha256,
        chunks: uploadStream as AsyncIterable<Uint8Array>,
      }),
    }),
  });
}

async function handleGetRuntimeObjectContent(
  ctx: HttpApiContext,
  req: FastifyRequest,
  reply: FastifyReply,
) {
  const objectId = parseRuntimeObjectIdParam(req.params);
  const abort = new AbortController();
  const cancel = (): void => abort.abort();

  reply.raw.once("close", cancel);
  try {
    const content = await ctx.runtimeObjects.read(
      objectId,
      req.headers.range,
      abort.signal,
    );
    const { range } = content;

    reply
      .headers(
        safeDownloadHeaders({
          fileName: content.metadata.logicalName,
          mediaClass: "opaque",
        }),
      )
      .header("Accept-Ranges", "bytes")
      .header("Content-Length", String(range.length))
      .header(
        "ETag",
        objectEtag(content.metadata.generation, content.metadata.sha256!),
      )
      .header("Content-Digest", objectDigest(content.sha256))
      .header("Repr-Digest", objectDigest(content.metadata.sha256!));
    if (range.partial)
      reply.header(
        "Content-Range",
        `bytes ${range.start}-${range.end}/${content.metadata.sizeBytes}`,
      );
    if (abort.signal.aborted) content.stream.destroy();

    return reply.status(range.partial ? 206 : 200).send(content.stream);
  } finally {
    reply.raw.removeListener("close", cancel);
  }
}

async function handleListRuntimeObjectStorageProfiles(
  ctx: HttpApiContext,
  reply: FastifyReply,
) {
  const profiles = await Promise.all(
    [...ctx.sharedMediaProfiles.values()]
      .filter((profile) => profile.credentials.supervisorWrite)
      .map(async (profile) => {
        try {
          const store = s3MediaStore(profile, "supervisorWrite", process.env);

          try {
            await store.check();

            return { id: profile.id, state: "ready" };
          } finally {
            store.close();
          }
        } catch (error) {
          return {
            id: profile.id,
            state: "unavailable",
            reason:
              error instanceof SharedMediaError
                ? error.reason
                : "shared_media_unavailable",
          };
        }
      }),
  );

  return reply.send({ defaultProfile: "host-filesystem", profiles });
}

async function handleSharedPublication(
  ctx: HttpApiContext,
  req: FastifyRequest<SessionIdParams>,
  reply: FastifyReply,
) {
  const selection = z
    .strictObject({
      objectId: z.guid(),
      runId: z.string().min(1).max(128),
      assignmentId: z.string().min(1).max(128),
      assignmentEpoch: z.number().int().min(1),
      generation: z.number().int().min(1),
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
      sizeBytes: z.number().int().min(0).max(MAX_SHARED_MEDIA_BYTES),
      profileId: z.string().regex(/^[a-z][a-z0-9-]{0,47}$/),
      fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .safeParse(req.body);

  if (!selection.success || selection.data.objectId !== req.params.id)
    throw new SupervisorError(
      "PRECONDITION",
      "Shared publication selector is invalid",
    );
  const {
    objectId,
    runId,
    assignmentId,
    assignmentEpoch,
    profileId,
    fingerprint,
    sha256,
    sizeBytes,
    generation,
  } = selection.data;
  const seal = { objectId, generation, sha256, sizeBytes };
  const object = ctx.hostState.getRuntimeObject(objectId);

  if (
    object?.state !== "available" ||
    object.runId !== runId ||
    object.assignmentId !== assignmentId ||
    object.assignmentEpoch !== assignmentEpoch ||
    object.generation !== generation ||
    object.sizeBytes !== sizeBytes ||
    object.sha256 !== sha256
  )
    throw new SupervisorError(
      "PRECONDITION",
      "The shared publication's source generation is unavailable",
    );
  const profile = ctx.sharedMediaProfiles.get(profileId);

  if (!profile || profile.fingerprint !== fingerprint)
    throw new SupervisorError(
      "PRECONDITION",
      "Shared publication profile does not match the selected host",
    );
  const controller = new AbortController();
  const cancel = (): void => controller.abort();

  reply.raw.once("close", cancel);
  try {
    const chunks: Buffer[] = [];

    for (
      let start = 0;
      start < Math.max(1, sizeBytes);
      start += MAX_OBJECT_RESPONSE_BYTES
    ) {
      const range =
        sizeBytes > MAX_OBJECT_RESPONSE_BYTES
          ? `bytes=${start}-${Math.min(start + MAX_OBJECT_RESPONSE_BYTES, sizeBytes) - 1}`
          : undefined;
      const source = await ctx.runtimeObjects.read(
        objectId,
        range,
        controller.signal,
      );

      for await (const chunk of source.stream) chunks.push(Buffer.from(chunk));
    }
    const store = s3MediaStore(profile, "supervisorWrite", process.env);

    try {
      const receipt = await store.publish(
        seal,
        Buffer.concat(chunks),
        controller.signal,
      );

      req.log.info(
        { objectId, generation, profileId, sizeBytes },
        "shared-media-generation-written",
      );

      return reply.status(200).send(receipt);
    } finally {
      store.close();
    }
  } catch (error) {
    const reason =
      error instanceof SharedMediaError
        ? error.reason
        : "shared_media_unavailable";

    req.log.warn(
      { objectId, generation, profileId, reason },
      "shared-media-generation-write-failed",
    );
    throw new SupervisorError(
      "PRECONDITION",
      "Shared publication could not be verified",
      {
        details: {
          reason:
            reason === "shared_media_integrity"
              ? "runtime_object_integrity_mismatch"
              : "runtime_storage_unavailable",
        },
      },
    );
  } finally {
    reply.raw.removeListener("close", cancel);
  }
}

async function handleDeleteRuntimeObject(
  ctx: HttpApiContext,
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const objectId = parseRuntimeObjectIdParam(req.params);
  const parsed = parseCommandBody(
    req.body,
    "runtime_object.delete",
    DeleteRuntimeObjectPayloadSchema,
    { route: "DELETE /runtime-objects/:id" },
  );

  assertRuntimeObjectDeleteHostKey(ctx.hostState, parsed.envelope);
  const object = ctx.hostState.getRuntimeObject(objectId);

  await runRuntimeObjectDeleteCommand(ctx, {
    reply,
    parsed,
    objectId,
    object,
    runtimeEvent: (transition) =>
      transition.phase === "accepted"
        ? null
        : runtimeObjectEvent(ctx, parsed.envelope.fence, transition.outcome),
    execute: async () => {
      if (!object) {
        throw new SupervisorError("PRECONDITION", "runtime object is missing", {
          details: { reason: "runtime_object_missing" },
        });
      }

      return {
        status: 204,
        body: await ctx.runtimeObjects.remove({
          objectId,
          assignmentId: parsed.envelope.fence.assignmentId,
          assignmentEpoch: parsed.envelope.fence.assignmentEpoch,
          generation: parsed.payload.generation,
        }),
      };
    },
  });
}

export function registerRuntimeObjectRoutes(ctx: HttpApiContext): void {
  const { app } = ctx;

  app.post("/runtime-objects", (req, reply) =>
    handleReserveRuntimeObject(ctx, req, reply),
  );
  app.get("/runtime-objects/:id", (req, reply) =>
    handleGetRuntimeObject(ctx, req, reply),
  );
  app.put("/runtime-objects/:id/content", (req, reply) =>
    handlePutRuntimeObjectContent(ctx, req, reply),
  );
  app.get("/runtime-objects/:id/content", (req, reply) =>
    handleGetRuntimeObjectContent(ctx, req, reply),
  );
  app.get("/runtime-object-storage-profiles", (_req, reply) =>
    handleListRuntimeObjectStorageProfiles(ctx, reply),
  );
  app.post<SessionIdParams>(
    "/runtime-objects/:id/shared-publication",
    { bodyLimit: 4096 },
    (req, reply) => handleSharedPublication(ctx, req, reply),
  );
  app.delete("/runtime-objects/:id", (req, reply) =>
    handleDeleteRuntimeObject(ctx, req, reply),
  );
}
