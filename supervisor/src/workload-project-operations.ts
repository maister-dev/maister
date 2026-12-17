import { readDiscovery } from "../../runtime/execution-host-registration";
import {
  inspectRegistration,
  recoverRegistrationInspections,
} from "./registration-inspection";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { settleProjectOperation } from "./managed-project-settlement";
import { retireProjectEffect } from "./managed-project-effect";
import { stageProjectInput } from "./managed-project-input";
import { open, rm } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";

import { readTransferWindow } from "../../runtime/project-transfer";
import { privateDirectory } from "./prepare-owned-workspace";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { HostState } from "./host-state";

import { EXECUTION_HOST_KEY_HEADER } from "../../runtime/execution-host-address";
import {
  readProjectMutation,
  readProjectDisposal,
  readConfigCommit,
  readProjectSetup,
  readConfigPush,
  readProjectLookup,
  readProjectRetirement,
  readProjectSettlement,
} from "../../runtime/execution-host-project-operation";

import { registerRepositoryReads } from "./repository-read-spool";
import { applyProjectSetup } from "./project-dependency-setup";
import { applyManagedConfig } from "./managed-project-config";
import { disposeManagedCheckout } from "./managed-checkout-disposal";
import { acquireManagedCheckout } from "./managed-project-checkout";
import { SupervisorError } from "./types";

const invalid = {
  status: 400,
  code: "PRECONDITION",
  reason: "invalid_project_request",
};
const conflict = {
  status: 409,
  code: "CONFLICT",
  reason: "non_run_operation_conflict",
};

function refuse(reply: FastifyReply, error: unknown) {
  if (!(error instanceof SupervisorError)) throw error;
  if (error.code === "CONFLICT") return reply.code(409).send(conflict);
  if (error.code === "PRECONDITION")
    return reply.code(409).send({
      status: 409,
      code: "PRECONDITION",
      reason: "project_binding_required",
    });
  throw error;
}

export function registerProjectOperations(
  app: FastifyInstance,
  state: HostState,
): void {
  app.addHook("onReady", async () => recoverRegistrationInspections(state));
  const onRequest = async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.headers[EXECUTION_HOST_KEY_HEADER] !== state.hostKey)
      return reply.code(403).send({
        status: 403,
        code: "UNAUTHORIZED",
        reason: "source_access_revoked",
      });
  };
  const readRepositoryWindow = registerRepositoryReads(app, state, onRequest);

  app.route<{ Params: { objectId: string } }>({
    method: ["GET", "PUT"],
    url: "/_workload/project-objects/:objectId",
    onRequest,
    handler: async (request, reply) => {
      const header = request.headers["x-maister-project-window"];
      if (typeof header !== "string" || !state.stateDirReal)
        return reply.code(400).send(invalid);
      let window;
      try {
        window = readTransferWindow(
          JSON.parse(Buffer.from(header, "base64url").toString("utf8")),
        );
      } catch {
        return reply.code(400).send(invalid);
      }
      if (
        window.objectId !== request.params.objectId ||
        window.storeId !== state.storeId ||
        (window.offset !== 0 && window.direction !== "fromHost") ||
        (window.direction === "fromHost") !== (request.method === "GET")
      )
        return reply.code(409).send(conflict);
      const object = {
        objectId: window.objectId,
        sha256: window.sha256,
        byteLength: window.length,
      };
      if (window.direction === "fromHost") {
        const snapshot = await readRepositoryWindow(window);

        if (snapshot)
          return reply.type("application/octet-stream").send(snapshot);
        if (
          window.offset !== 0 ||
          !state.projectOperations.resultHeld(object, window.hostId)
        )
          return reply.code(409).send(conflict);
        const path = join(
          await privateDirectory(state.stateDirReal, "project-results"),
          object.objectId,
        );
        const file = await open(
          path,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        try {
          const stat = await file.stat();
          if (!stat.isFile() || stat.size !== object.byteLength)
            return reply.code(409).send(conflict);
          const bytes = Buffer.alloc(object.byteLength);
          if (
            (await file.read(bytes)).bytesRead !== bytes.length ||
            createHash("sha256").update(bytes).digest("hex") !== object.sha256
          )
            return reply.code(409).send(conflict);
          return reply.type("application/octet-stream").send(bytes);
        } finally {
          await file.close();
        }
      }
      if (
        !(request.body instanceof Readable) ||
        request.headers["content-length"] !== String(window.length)
      )
        return reply.code(400).send(invalid);
      const bytes = Buffer.alloc(window.length);
      let offset = 0;
      for await (const part of request.body) {
        if (!Buffer.isBuffer(part) || offset + part.length > bytes.length)
          return reply.code(400).send(invalid);
        bytes.set(part, offset);
        offset += part.length;
      }
      if (
        offset !== bytes.length ||
        createHash("sha256").update(bytes).digest("hex") !== object.sha256
      )
        return reply.code(409).send(conflict);
      try {
        await stageProjectInput(state.stateDirReal, object, bytes);
      } catch (error) {
        return refuse(reply, error);
      }
      return reply.code(204).send();
    },
  });
  app.post(
    "/_workload/registration-inspect",
    { onRequest, bodyLimit: 8192 },
    async (request, reply) => {
      let claim;
      try {
        claim = readDiscovery(request.body);
      } catch {
        return reply.code(400).send(invalid);
      }
      try {
        const receipt = await inspectRegistration(state, claim);
        if (receipt.phase === "completed" && receipt.preview)
          return reply.send(receipt.preview);
        if (receipt.phase === "rejected")
          return reply.code(receipt.error.status).send(receipt.error);
        return reply.code(409).send(conflict);
      } catch (error) {
        return refuse(reply, error);
      }
    },
  );
  app.post<{ Params: { id: string } }>(
    "/v1/projects/:id/setup",
    { onRequest, bodyLimit: 4096 },
    async (request, reply) => {
      let claim;
      try {
        claim = readProjectSetup(request.body);
      } catch {
        return reply.code(400).send(invalid);
      }
      if (claim.projectId !== request.params.id)
        return reply.code(409).send(conflict);
      try {
        return reply.code(202).send(await applyProjectSetup(state, claim));
      } catch (error) {
        return refuse(reply, error);
      }
    },
  );
  for (const [path, parse] of [
    ["config-commit", readConfigCommit],
    ["config-push", readConfigPush],
  ] as const) {
    app.post<{ Params: { id: string } }>(
      "/v1/projects/:id/" + path,
      { onRequest, bodyLimit: 4096 },
      async (request, reply) => {
        let claim;
        try {
          claim = parse(request.body);
        } catch {
          return reply.code(400).send(invalid);
        }
        if (claim.projectId !== request.params.id)
          return reply.code(409).send(conflict);
        try {
          return reply.code(202).send(await applyManagedConfig(state, claim));
        } catch (error) {
          return refuse(reply, error);
        }
      },
    );
  }
  app.post<{ Params: { id: string } }>(
    "/v1/projects/:id/checkout-disposal",
    { onRequest, bodyLimit: 4096 },
    async (request, reply) => {
      let claim;
      try {
        claim = readProjectDisposal(request.body);
      } catch {
        return reply.code(400).send(invalid);
      }
      if (claim.projectId !== request.params.id)
        return reply.code(409).send(conflict);
      try {
        return reply.code(202).send(await disposeManagedCheckout(state, claim));
      } catch (error) {
        return refuse(reply, error);
      }
    },
  );
  app.post<{ Params: { id: string } }>(
    "/v1/projects/:id/remotes",
    { onRequest, bodyLimit: 8192 },
    async (request, reply) => {
      let claim;
      try {
        claim = readProjectMutation(request.body);
      } catch {
        return reply.code(400).send(invalid);
      }
      if (claim.projectId !== request.params.id)
        return reply.code(409).send(conflict);
      try {
        return reply.code(202).send(await acquireManagedCheckout(state, claim));
      } catch (error) {
        return refuse(reply, error);
      }
    },
  );
  app.get<{ Params: { operationId: string } }>(
    "/non-run-commands/:operationId",
    { onRequest },
    async (request, reply) => {
      let key;
      try {
        key = readProjectLookup({
          operationId: request.params.operationId,
          hostId: request.headers["x-maister-project-host"],
          storeId: request.headers["x-maister-project-store"],
          requestDigest: request.headers["x-maister-project-request"],
        });
      } catch {
        return reply.code(400).send(invalid);
      }
      try {
        const receipt = state.projectOperations.lookup(key);
        if (!receipt)
          return reply.code(404).send({
            status: 404,
            code: "PRECONDITION",
            reason: "source_not_visible",
          });
        return reply.send(receipt);
      } catch (error) {
        return refuse(reply, error);
      }
    },
  );
  app.post<{ Params: { operationId: string } }>(
    "/non-run-commands/:operationId/settle",
    { onRequest, bodyLimit: 2048 },
    async (request, reply) => {
      let key;
      try {
        key = readProjectSettlement(request.body);
      } catch {
        return reply.code(400).send(invalid);
      }
      if (key.operationId !== request.params.operationId)
        return reply.code(409).send(conflict);
      try {
        const receipt = await settleProjectOperation(state, key);
        return reply.send(receipt);
      } catch (error) {
        return refuse(reply, error);
      }
    },
  );
  app.post<{ Params: { operationId: string } }>(
    "/non-run-commands/:operationId/retire",
    { onRequest, bodyLimit: 2048 },
    async (request, reply) => {
      let ack;
      try {
        ack = readProjectRetirement(request.body);
      } catch {
        return reply.code(400).send(invalid);
      }
      if (ack.operationId !== request.params.operationId)
        return reply.code(409).send(conflict);
      try {
        const receipt = state.projectOperations.retire(ack);
        if (state.stateDirReal)
          await retireProjectEffect(state.stateDirReal, ack);
        if (
          state.projectOperations.retiredProjectInput(ack) &&
          state.stateDirReal
        ) {
          await rm(
            join(
              await privateDirectory(state.stateDirReal, "project-inputs"),
              ack.operationId,
            ),
            { force: true },
          );
        }
        const object = state.projectOperations.retiredObject(ack);
        if (object?.byteLength && state.stateDirReal)
          await rm(
            join(
              await privateDirectory(state.stateDirReal, "project-results"),
              object.objectId,
            ),
            { force: true },
          );
        return reply.send(receipt);
      } catch (error) {
        return refuse(reply, error);
      }
    },
  );
}
