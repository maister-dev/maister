import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import type {
  RepositoryRead,
  RepositoryRange,
  RepositoryPins,
  RepositoryPage,
} from "../../runtime/repository-read";
import type { ModelProbe } from "../../runtime/project-runner-probe";
import type { TransferWindow } from "../../runtime/project-transfer";
import type { HostState } from "./host-state";

import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, readdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  readRepositoryRequest,
  repositoryResource,
  repositoryReadOperations,
  repositoryRequestDigest,
} from "../../runtime/repository-read";
import { workspaceEvidenceDigest } from "../../runtime/workspace-prepare";

import { privateDirectory } from "./prepare-owned-workspace";
import {
  RepositoryReadFailure,
  approvedSource,
  denied,
  inspectRepository,
  limit,
} from "./repository-read";

type Held = Readonly<{
  scope: RepositoryRead | ModelProbe;
  path: string;
  pins: RepositoryPins;
  expires: number;
  next: number;
  range?: RepositoryRange;
}>;
const ttl = 300_000;
const sha256 = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex");

async function slice(held: Held, offset: number, length: number) {
  const file = await open(
    held.path,
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
  );

  try {
    const stat = await file.stat();

    if (
      !stat.isFile() ||
      stat.size !== held.pins.byteLength ||
      length > stat.size - offset
    )
      denied();
    const bytes = Buffer.alloc(length);
    let read = 0;

    while (read < length) {
      const { bytesRead } = await file.read(
        bytes,
        read,
        length - read,
        offset + read,
      );

      if (!bytesRead) denied();
      read += bytesRead;
    }

    return bytes;
  } finally {
    await file.close();
  }
}

export function registerRepositoryReads(
  app: FastifyInstance,
  state: HostState,
  onRequest: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>,
) {
  const held = new Map<string, Held>();
  const root = async () => {
    if (!state.stateDirReal) denied();

    return privateDirectory(state.stateDirReal, "repository-read-results");
  };

  let purging = Promise.resolve();
  async function evictEntry(id: string, file: Held): Promise<boolean> {
    try {
      await unlink(file.path);
      held.delete(id);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        held.delete(id);
        return true;
      }
      app.log.warn(
        { objectId: id, code: (error as NodeJS.ErrnoException).code },
        "Repository read spool unlink failed",
      );
      return false;
    }
  }
  function purge(now: number): Promise<void> {
    purging = purging.then(async () => {
      for (const [id, file] of [...held.entries()]) {
        if (file.expires <= now) {
          await evictEntry(id, file);
        }
      }
    });
    return purging;
  }
  let timer: NodeJS.Timeout | undefined;

  app.addHook("onReady", async () => {
    if (!state.stateDirReal) return;
    // Read snapshots belong only to this workload lifetime. A restart requires a fresh pin.
    const directory = await root();

    for (const name of await readdir(directory)) {
      if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(name))
        await unlink(join(directory, name));
    }
    timer = setInterval(() => {
      void purge(Date.now()).catch((error: unknown) =>
        app.log.error(
          { errorType: error instanceof Error ? error.name : "unknown" },
          "Repository read cleanup failed",
        ),
      );
    }, 30000);
    timer.unref();
  });
  app.addHook("onClose", async () => {
    clearInterval(timer);
    await purge(Infinity);
  });

  async function hold(
    request: Held["scope"],
    pins: RepositoryPins,
    bytes: Buffer,
  ): Promise<Held> {
    const { objectId } = pins;
    const path = join(await root(), objectId);

    await purge(Date.now());
    const overCapacity = () =>
      held.size >= 256 ||
      [...held.values()].reduce(
        (n, v) => n + v.pins.byteLength,
        pins.byteLength,
      ) >
        256 * 1024 * 1024;
    if (overCapacity()) {
      for (const [id, entry] of [...held.entries()]) {
        if (entry.next >= entry.pins.byteLength) {
          await evictEntry(id, entry);
          if (!overCapacity()) break;
        }
      }
    }
    if (overCapacity()) limit();
    const file = {
      scope: request,
      path,
      pins,
      expires: Date.now() + ttl,
      next: 0,
    };
    held.set(objectId, file);
    try {
      await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
    } catch (error) {
      held.delete(objectId);
      throw error;
    }
    return file;
  }
  async function stageModels(request: ModelProbe, bytes: Buffer) {
    if (!bytes.length || bytes.length > 1024 * 1024) limit();
    const objectId = randomUUID();
    const digest = sha256(bytes);
    await hold(
      request,
      {
        objectId,
        generation: 1,
        byteLength: bytes.length,
        representation: digest,
        etag: digest,
      },
      bytes,
    );
    return { objectId, sha256: digest, byteLength: bytes.length };
  }

  async function stage(
    request: RepositoryRead,
  ): Promise<RepositoryPage | RepositoryRange> {
    const q = request.arguments[1];

    approvedSource(state, q);
    let file: Held;

    if (
      request.operation === "readRepositoryBlob" &&
      request.arguments[1].offset
    ) {
      const input = request.arguments[1];
      const existing = input.objectId && held.get(input.objectId);

      if (
        !existing ||
        existing.expires <= Date.now() ||
        existing.scope.operation !== "readRepositoryBlob" ||
        repositoryRequestDigest(existing.scope) !==
          repositoryRequestDigest(request) ||
        input.generation !== existing.pins.generation ||
        input.representation !== existing.pins.representation ||
        input.etag !== existing.pins.etag ||
        input.byteLength !== existing.pins.byteLength ||
        (input.offset !== existing.next &&
          input.offset !== existing.range?.offset)
      )
        denied();
      file = existing;
    } else {
      const result = await inspectRepository(state, request);
      const objectId = randomUUID();
      const pins = {
        objectId,
        generation: 1,
        byteLength: result.bytes.length,
        representation: result.sha256,
        etag: workspaceEvidenceDigest([
          repositoryRequestDigest(request),
          result.sha256,
          objectId,
        ]),
      };

      if (!pins.byteLength)
        return { ...pins, offset: 0, length: 0, sha256: result.sha256 };
      file = await hold(request, pins, result.bytes);
      approvedSource(state, q);
      if (request.operation !== "readRepositoryBlob") {
        return {
          commit: q.commit,
          entries: {
            objectId,
            sha256: result.sha256,
            byteLength: pins.byteLength,
          },
          ...("cursor" in result && typeof result.cursor === "string"
            ? { cursor: result.cursor }
            : {}),
        };
      }
    }
    const { offset, size } = request.arguments[1];
    const length = Math.min(size, file.pins.byteLength - offset);
    const sha = sha256(await slice(file, offset, length));

    if (held.get(file.pins.objectId) !== file) denied();
    const range = {
      ...file.pins,
      offset,
      length,
      sha256: sha,
      ticketId: randomUUID(),
    };

    held.set(file.pins.objectId, { ...file, range });

    return range;
  }
  for (const method of repositoryReadOperations) {
    app.post<{ Params: { id: string } }>(
      "/v1/repositories/:id/" + repositoryResource[method],
      { onRequest, bodyLimit: 4096 },
      async (req, reply) => {
        let request: RepositoryRead;

        try {
          request = readRepositoryRequest(method, [state.hostKey, req.body]);
        } catch {
          return reply.code(400).send({
            status: 400,
            code: "PRECONDITION",
            reason: "invalid_project_request",
          });
        }
        try {
          if (request.arguments[1].projectId !== req.params.id) denied();
          const result = await stage(request);

          approvedSource(state, request.arguments[1]);
          app.log.debug(
            {
              method,
              projectId: req.params.id,
              commit: request.arguments[1].commit,
            },
            "authorized repository read",
          );

          return reply.send(result);
        } catch (error) {
          const reason =
            error instanceof RepositoryReadFailure ? error.reason : null;

          if (reason === "source_limit_exceeded")
            return reply
              .code(413)
              .send({ status: 413, code: "PRECONDITION", reason });
          if (reason === "source_access_revoked")
            return reply
              .code(403)
              .send({ status: 403, code: "UNAUTHORIZED", reason });
          app.log.warn(
            {
              method,
              projectId: req.params.id,
              errorType: error instanceof Error ? error.name : "unknown",
            },
            "repository source unavailable",
          );

          return reply.code(503).send({
            status: 503,
            code: "EXECUTOR_UNAVAILABLE",
            reason: "source_unavailable",
          });
        }
      },
    );
  }

  const readWindow = async (window: TransferWindow) => {
    const file = held.get(window.objectId);

    if (!file) return null;
    const q = file.scope.arguments[1];

    approvedSource(state, q);
    const range = file.range;

    if (
      file.expires <= Date.now() ||
      q.hostId !== window.hostId ||
      window.storeId !== q.storeId ||
      (range
        ? window.ticketId !== range.ticketId ||
          window.offset !== range.offset ||
          window.length !== range.length ||
          window.sha256 !== range.sha256
        : window.offset !== 0 ||
          window.length !== file.pins.byteLength ||
          window.sha256 !== file.pins.representation)
    )
      denied();
    const bytes = await slice(file, window.offset, window.length);

    if (held.get(window.objectId) !== file || sha256(bytes) !== window.sha256)
      denied();
    approvedSource(state, q);
    const next = window.offset + window.length;
    held.set(window.objectId, {
      ...file,
      next,
      expires:
        next >= file.pins.byteLength
          ? Math.min(file.expires, Date.now() + 30_000)
          : file.expires,
    });

    return bytes;
  };
  return { readWindow, stageModels };
}
