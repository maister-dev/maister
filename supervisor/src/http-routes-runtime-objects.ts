import type { SharedMediaProfile } from "../../runtime/media-storage-profile";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { Logger } from "pino";
import type { CommandReceipts, CommandOutcome } from "./command-receipts";
import type {
  AppendRuntimeEventInput,
  HostRuntimeObjectRow,
  HostState,
} from "./host-state";
import type { CommandRunner, ParsedCommand } from "./http-route-helpers";
import type { RuntimeEventPublisher } from "./runtime-event-publisher";
import type {
  RuntimeObjectPublicMetadata,
  RuntimeObjectRegistry,
} from "./runtime-objects";

import { z } from "zod";

import {
  MAX_OBJECT_RESPONSE_BYTES,
  objectDigest,
  objectEtag,
} from "../../runtime/object-integrity";
import {
  MAX_SHARED_MEDIA_BYTES,
  s3MediaStore,
  SharedMediaError,
} from "../../runtime/s3-media-store";
import { safeDownloadHeaders } from "../../runtime/safe-download";

import { REPLAYED_HEADER } from "./command-receipts";
import { applyFence } from "./execution-fence";
import { parseCommandBody, receiptAdmission } from "./http-route-helpers";
import { MAX_RUNTIME_OBJECT_BYTES } from "./runtime-objects";
import {
  type CommandEnvelope,
  DeleteRuntimeObjectPayloadSchema,
  ReserveRuntimeObjectPayloadSchema,
  RuntimeObjectUploadHeadersSchema,
  SupervisorError,
} from "./types";

export function registerRuntimeObjectRoutes(deps: {
  app: FastifyInstance;
  hostState: HostState;
  receipts: CommandReceipts;
  runtimeObjects: RuntimeObjectRegistry;
  runtimeEvents: RuntimeEventPublisher;
  sharedMediaProfiles: ReadonlyMap<string, SharedMediaProfile>;
  runner: CommandRunner;
  fenceLog: Logger;
}): void {
  const {
    app,
    hostState,
    receipts,
    runtimeObjects,
    runtimeEvents,
    sharedMediaProfiles,
    runner,
    fenceLog,
  } = deps;
  const { requirePriorEpochRetirement, runCommand } = runner;

  async function runRestartableUploadCommand(args: {
    reply: FastifyReply;
    parsed: ParsedCommand<unknown>;
    expectedRunId: string;
    runtimeEvent: (transition: {
      phase: "accepted" | "completed" | "rejected";
      outcome: CommandOutcome;
    }) => AppendRuntimeEventInput | null;
    execute: () => Promise<CommandOutcome>;
  }): Promise<void> {
    const objectId =
      args.parsed.envelope.payload &&
      typeof args.parsed.envelope.payload === "object" &&
      "objectId" in args.parsed.envelope.payload
        ? String(args.parsed.envelope.payload.objectId)
        : undefined;

    if (!receipts.isTerminalReplay(args.parsed.envelope, objectId)) {
      applyFence({
        state: hostState,
        fence: args.parsed.envelope.fence,
        expectedRunId: args.expectedRunId,
        logger: fenceLog,
      });
      await requirePriorEpochRetirement(args.parsed.envelope);
    }
    const outcome = await receipts.executeRestartableUpload({
      admission: receiptAdmission("runtime_object.upload", {}),
      envelope: args.parsed.envelope,
      hostSessionId: objectId,
      persistReceipt: (transition) => {
        const event = args.runtimeEvent(transition);

        if (event)
          hostState.putReceiptWithRuntimeEvent(
            transition.row,
            event,
            transition.admission,
          );
        else hostState.putReceipt(transition.row, transition.admission);
      },
      run: async () => {
        return args.execute();
      },
    });

    if (outcome.replayed) args.reply.header(REPLAYED_HEADER, "true");
    args.reply.status(outcome.status).send(outcome.body);
  }

  function assertRuntimeObjectDeleteFence(
    object: HostRuntimeObjectRow,
    envelope: CommandEnvelope,
  ): void {
    const fence = envelope.fence;

    if (fence.hostKey !== hostState.hostKey) {
      throw new SupervisorError(
        "PRECONDITION",
        "runtime object deletion names a different execution host",
        { details: { reason: "host_mismatch", runId: fence.runId } },
      );
    }
    if (fence.runId !== object.runId) {
      throw new SupervisorError(
        "PRECONDITION",
        "runtime object deletion names a different run",
        { details: { reason: "run_mismatch", runId: fence.runId } },
      );
    }
    if (
      fence.assignmentId !== object.assignmentId ||
      fence.assignmentEpoch !== object.assignmentEpoch
    ) {
      throw new SupervisorError(
        "FENCED",
        "runtime object deletion does not match the object's immutable assignment",
        { details: { reason: "assignment_fenced", runId: fence.runId } },
      );
    }
  }

  async function runRuntimeObjectDeleteCommand(args: {
    reply: FastifyReply;
    parsed: ParsedCommand<unknown>;
    objectId: string;
    object: HostRuntimeObjectRow | null;
    runtimeEvent: (transition: {
      phase: "accepted" | "completed" | "rejected";
      outcome: CommandOutcome;
    }) => AppendRuntimeEventInput | null;
    execute: () => Promise<CommandOutcome>;
  }): Promise<void> {
    if (args.object) {
      assertRuntimeObjectDeleteFence(args.object, args.parsed.envelope);
    } else if (args.parsed.envelope.fence.hostKey !== hostState.hostKey) {
      throw new SupervisorError(
        "PRECONDITION",
        "runtime object deletion names a different execution host",
        {
          details: {
            reason: "host_mismatch",
            runId: args.parsed.envelope.fence.runId,
          },
        },
      );
    }
    const outcome = await receipts.execute({
      admission: receiptAdmission("runtime_object.delete", {}),
      envelope: args.parsed.envelope,
      hostSessionId: args.object?.id ?? args.objectId,
      persistReceipt: (transition) => {
        const event = args.runtimeEvent(transition);

        if (event)
          hostState.putReceiptWithRuntimeEvent(
            transition.row,
            event,
            transition.admission,
          );
        else hostState.putReceipt(transition.row, transition.admission);
      },
      run: args.execute,
    });

    if (outcome.replayed) args.reply.header(REPLAYED_HEADER, "true");
    if (outcome.status === 204) {
      args.reply.status(204).send();

      return;
    }
    args.reply.status(outcome.status).send(outcome.body);
  }

  function runtimeObjectEvent(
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
      throw new Error(
        "runtime object command completed without typed metadata",
      );
    }

    return runtimeEvents.runtimeObjectInput({
      runId: fence.runId,
      assignmentId: fence.assignmentId,
      assignmentEpoch: fence.assignmentEpoch,
      metadata: body as RuntimeObjectPublicMetadata,
    });
  }

  app.post("/runtime-objects", async (req, reply) => {
    const parsed = parseCommandBody(
      req.body,
      "runtime_object.reserve",
      ReserveRuntimeObjectPayloadSchema,
      { route: "POST /runtime-objects" },
    );

    await runCommand({
      reply,
      parsed,
      kind: "runtime_object.reserve",
      expectedRunId: parsed.envelope.fence.runId,
      runtimeEvent: (transition) =>
        transition.phase === "accepted"
          ? null
          : runtimeObjectEvent(parsed.envelope.fence, transition.outcome),
      execute: async () => ({
        status: 201,
        body: await runtimeObjects.reserve({
          runId: parsed.envelope.fence.runId,
          assignmentId: parsed.envelope.fence.assignmentId,
          assignmentEpoch: parsed.envelope.fence.assignmentEpoch,
          payload: parsed.payload,
        }),
      }),
    });
  });

  app.get("/runtime-objects/:id", async (req, reply) => {
    const parsed = z
      .string()
      .guid()
      .safeParse((req.params as { id?: unknown }).id);

    if (!parsed.success) {
      throw new SupervisorError(
        "PRECONDITION",
        "runtime object id is invalid",
        {
          details: { reason: "runtime_object_missing" },
        },
      );
    }
    const metadata = runtimeObjects.metadata(parsed.data);

    if (metadata.sha256) {
      reply.header("ETag", `\"${metadata.sha256}\"`);
    }
    reply.status(200).send(metadata);
  });

  app.put("/runtime-objects/:id/content", async (req, reply) => {
    const objectId = z
      .string()
      .guid()
      .safeParse((req.params as { id?: unknown }).id);

    if (!objectId.success) {
      throw new SupervisorError(
        "PRECONDITION",
        "runtime object id is invalid",
        {
          details: { reason: "runtime_object_missing" },
        },
      );
    }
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
    const object = hostState.getRuntimeObject(objectId.data);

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
        hostKey: hostState.hostKey,
        assignmentId: headers.data.assignmentId,
        assignmentEpoch: headers.data.assignmentEpoch,
        runId: object.runId,
      },
      payload: {
        objectId: objectId.data,
        generation: headers.data.generation,
        sizeBytes: headers.data.sizeBytes,
        sha256: headers.data.sha256,
      },
    };

    await runRestartableUploadCommand({
      reply,
      parsed: { envelope, payload: envelope.payload },
      expectedRunId: object.runId,
      runtimeEvent: (transition) =>
        transition.phase === "accepted"
          ? null
          : runtimeObjectEvent(envelope.fence, transition.outcome),
      execute: async () => ({
        status: 200,
        body: await runtimeObjects.upload({
          objectId: objectId.data,
          assignmentId: headers.data.assignmentId,
          assignmentEpoch: headers.data.assignmentEpoch,
          generation: headers.data.generation,
          sizeBytes: headers.data.sizeBytes,
          sha256: headers.data.sha256,
          chunks: uploadStream as AsyncIterable<Uint8Array>,
        }),
      }),
    });
  });

  app.get("/runtime-objects/:id/content", async (req, reply) => {
    const objectId = z
      .string()
      .guid()
      .safeParse((req.params as { id?: unknown }).id);

    if (!objectId.success) {
      throw new SupervisorError(
        "PRECONDITION",
        "runtime object id is invalid",
        {
          details: { reason: "runtime_object_missing" },
        },
      );
    }
    const abort = new AbortController();
    const cancel = (): void => abort.abort();

    reply.raw.once("close", cancel);
    try {
      const content = await runtimeObjects.read(
        objectId.data,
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
  });

  app.get("/runtime-object-storage-profiles", async (_req, reply) => {
    const profiles = await Promise.all(
      [...sharedMediaProfiles.values()]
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
  });

  app.post(
    "/runtime-objects/:id/shared-publication",
    { bodyLimit: 4096 },
    async (req, reply) => {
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

      if (
        !selection.success ||
        selection.data.objectId !== (req.params as { id?: unknown }).id
      )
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
      const object = hostState.getRuntimeObject(objectId);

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
      const profile = sharedMediaProfiles.get(profileId);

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
          const source = await runtimeObjects.read(
            objectId,
            range,
            controller.signal,
          );

          for await (const chunk of source.stream)
            chunks.push(Buffer.from(chunk));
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
    },
  );

  app.delete("/runtime-objects/:id", async (req, reply) => {
    const objectId = z
      .string()
      .guid()
      .safeParse((req.params as { id?: unknown }).id);

    if (!objectId.success) {
      throw new SupervisorError(
        "PRECONDITION",
        "runtime object id is invalid",
        {
          details: { reason: "runtime_object_missing" },
        },
      );
    }
    const parsed = parseCommandBody(
      req.body,
      "runtime_object.delete",
      DeleteRuntimeObjectPayloadSchema,
      { route: "DELETE /runtime-objects/:id" },
    );

    if (parsed.envelope.fence.hostKey !== hostState.hostKey) {
      throw new SupervisorError(
        "PRECONDITION",
        "runtime object deletion names a different execution host",
        {
          details: {
            reason: "host_mismatch",
            runId: parsed.envelope.fence.runId,
          },
        },
      );
    }
    const object = hostState.getRuntimeObject(objectId.data);

    await runRuntimeObjectDeleteCommand({
      reply,
      parsed,
      objectId: objectId.data,
      object,
      runtimeEvent: (transition) =>
        transition.phase === "accepted"
          ? null
          : runtimeObjectEvent(parsed.envelope.fence, transition.outcome),
      execute: async () => {
        if (!object) {
          throw new SupervisorError(
            "PRECONDITION",
            "runtime object is missing",
            {
              details: { reason: "runtime_object_missing" },
            },
          );
        }

        return {
          status: 204,
          body: await runtimeObjects.remove({
            objectId: objectId.data,
            assignmentId: parsed.envelope.fence.assignmentId,
            assignmentEpoch: parsed.envelope.fence.assignmentEpoch,
            generation: parsed.payload.generation,
          }),
        };
      },
    });
  });
}
