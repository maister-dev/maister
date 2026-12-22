import type { ProtectedMcpProbeDriver } from "./protected-mcp-probe";
import type { ProtectedProjectSetupDriver } from "./protected-project-setup";
import type { ApprovedRunner } from "./runner-smoke-engine";
import { readProjectChecks } from "../../runtime/project-checks";
import { observeProjectChecks, ProviderRateLimited } from "./project-checks";
import {
  readRunnerProbe,
  providerEnvironmentNames,
} from "../../runtime/project-runner-probe";
import { createDefaultModelSourceRegistry } from "./model-catalog/sources";
import { resolveModelCatalog } from "./model-catalog/resolve";
import { ModelCatalogDraftSchema } from "./model-catalog/types";
import { readDiscovery } from "../../runtime/execution-host-registration";
import {
  inspectRegistration,
  recoverRegistrationInspections,
} from "./registration-inspection";
import pino from "pino";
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
  readProjectSetupRequest,
  readProjectMcpProbe,
  readConfigPush,
  readProjectLookup,
  readProjectRetirement,
  readProjectSettlement,
} from "../../runtime/execution-host-project-operation";

import { RepositoryReadFailure } from "./repository-read";
import { registerRepositoryReads } from "./repository-read-spool";
import { applyProjectMcpProbe } from "./project-mcp-probe";
import { applyProtectedMcpProbe } from "./protected-mcp-probe";
import { parseIsolationIntent } from "../../runtime/execution-isolation";
import { applyProjectSetup, applyProtectedProjectSetup } from "./project-dependency-setup";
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

function refuseRepositoryRead(
  reply: FastifyReply,
  error: RepositoryReadFailure,
) {
  if (error.reason === "source_limit_exceeded")
    return reply
      .code(413)
      .send({ status: 413, code: "PRECONDITION", reason: error.reason });
  return reply
    .code(403)
    .send({ status: 403, code: "UNAUTHORIZED", reason: error.reason });
}

function refuse(reply: FastifyReply, error: unknown) {
  if (!(error instanceof SupervisorError)) throw error;
  if (error.code === "CONFLICT") return reply.code(409).send(conflict);
  if (error.code === "PRECONDITION")
    return reply.code(409).send({
      status: 409,
      code: "PRECONDITION",
      reason: error.details?.reason === "isolation_unavailable"
        ? "isolation_unavailable"
        : "project_binding_required",
    });
  throw error;
}

export function registerProjectOperations(
  app: FastifyInstance,
  state: HostState,
  approved: ApprovedRunner,
  runtimeRoot: string,
  protectedSetup?: ProtectedProjectSetupDriver,
  protectedMcpProbe?: ProtectedMcpProbeDriver,
): void {
  app.addHook("onReady", async () => {
    await recoverRegistrationInspections(state);
    for (const operationId of state.projectOperations.rejectInterruptedMcpProbes())
      app.log.warn(
        { operationId, reason: "mcp_probe_failed" },
        "interrupted MCP probe requires a new check",
      );
  });
  const onRequest = async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.headers[EXECUTION_HOST_KEY_HEADER] !== state.hostKey)
      return reply.code(403).send({
        status: 403,
        code: "UNAUTHORIZED",
        reason: "source_access_revoked",
      });
  };
  const { readWindow: readRepositoryWindow, stageModels } =
    registerRepositoryReads(app, state, onRequest);
  const sources = createDefaultModelSourceRegistry();
  const logger = pino({ name: "project-model-catalog" });
  for (const [path, operation] of [
    ["env-refs", "probeProjectEnvRefs"],
    ["model-suggestions", "resolveProjectModels"],
  ] as const) {
    app.post<{ Body: { projectId?: string } }>(
      "/_workload/" + path,
      { onRequest, bodyLimit: 32768 },
      async (request, reply) => {
        let probe;
        try {
          probe = readRunnerProbe(operation, [
            request.body?.projectId,
            request.body,
          ]);
        } catch (error) {
          if (!(error instanceof Error)) throw error;
          return reply.code(400).send(invalid);
        }
        const scope = probe.arguments[1];
        const profile = approved(scope);
        if (!profile) return reply.code(409).send(conflict);
        const revision = scope.runnerRevision;
        if (probe.operation === "probeProjectEnvRefs") {
          const allowed = providerEnvironmentNames(profile.provider);
          const names = probe.arguments[1].envRefNames;
          if (!names.every((name) => allowed.includes(name)))
            return reply.code(409).send(conflict);
          const present = Object.fromEntries(
            names.map((name) => [name, Boolean(process.env[name])]),
          );
          return reply.send({ present, revision });
        }
        const draft = ModelCatalogDraftSchema.parse(profile);
        const {
          models,
          sources: statuses,
          resolvedAt,
          ttlSeconds,
        } = await resolveModelCatalog(draft, sources, {
          logger,
          signal: AbortSignal.timeout(50_000),
        });
        if (approved(scope) !== profile) return reply.code(409).send(conflict);
        // Error details from the provider never cross into model suggestions.
        const bytes = Buffer.from(
          JSON.stringify({
            models,
            sources: statuses.map(({ kind, status, count }) => ({
              kind,
              status,
              count,
            })),
            resolvedAt,
            ttlSeconds,
          }),
        );
        let descriptor;
        try {
          descriptor = await stageModels(probe, bytes);
        } catch (error) {
          if (error instanceof RepositoryReadFailure)
            return refuseRepositoryRead(reply, error);
          throw error;
        }
        if (approved(scope) !== profile) return reply.code(409).send(conflict);
        return reply.send({ models: descriptor, revision });
      },
    );
  }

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
        !(Date.parse(window.expiresAt) > Date.now()) ||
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
        let snapshot: Buffer | null;
        try {
          snapshot = await readRepositoryWindow(window);
        } catch (error) {
          if (error instanceof RepositoryReadFailure)
            return refuseRepositoryRead(reply, error);
          throw error;
        }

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
        let file;
        try {
          file = await open(
            path,
            constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
          );
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT" || code === "ELOOP")
            return reply.code(409).send(conflict);
          throw error;
        }
        try {
          const stat = await file.stat();
          if (!stat.isFile() || stat.size !== object.byteLength)
            return reply.code(409).send(conflict);
          const bytes = Buffer.alloc(object.byteLength);
          let read = 0;
          while (read < bytes.length) {
            const { bytesRead } = await file.read(
              bytes,
              read,
              bytes.length - read,
              read,
            );
            if (bytesRead === 0) return reply.code(409).send(conflict);
            read += bytesRead;
          }
          if (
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
    "/v1/projects/:id/checks",
    { onRequest, bodyLimit: 32768 },
    async (request, reply) => {
      let input;
      try {
        input = readProjectChecks(request.body);
      } catch {
        return reply.code(400).send(invalid);
      }
      if (input.projectId !== request.params.id)
        return reply.code(409).send(conflict);
      try {
        const result = await observeProjectChecks(state, input, request.log);
        request.log.info(
          {
            operationId: input.operationId,
            generation: input.publicationGeneration,
            issuer: input.issuer,
            outcome: result.facts.outcome,
          },
          "observed bound project checks",
        );
        return reply.code(200).send(result);
      } catch (error) {
        if (error instanceof ProviderRateLimited)
          return reply.code(429).send({ reason: "provider_throttled" });
        if (error instanceof SupervisorError) return refuse(reply, error);
        request.log.warn(
          {
            operationId: input.operationId,
            errorType: error instanceof Error ? error.name : typeof error,
          },
          "provider observation unavailable",
        );
        return reply.code(503).send({ reason: "provider_unavailable" });
      }
    },
  );
  app.post(
    "/_workload/mcp-probe",
    { onRequest, bodyLimit: 4096 },
    async (request, reply) => {
      let claim;
      try {
        claim = readProjectMcpProbe(request.body);
      } catch {
        return reply.code(400).send(invalid);
      }
      try {
        if (state.isolation.getOperation(claim.operationId)) {
          throw new SupervisorError(
            "PRECONDITION",
            "Protected MCP probe requires its original isolation request",
            { details: { reason: "isolation_unavailable" } },
          );
        }
        const receipt = await applyProjectMcpProbe(
          state,
          claim,
          approved,
          runtimeRoot,
        );
        request.log.info(
          {
            operationId: claim.operationId,
            projectId: claim.projectId,
            transport: claim.transport,
            phase: receipt.phase,
          },
          "scoped MCP probe settled",
        );
        return reply.code(202).send(receipt);
      } catch (error) {
        return refuse(reply, error);
      }
    },
  );
  app.post<{ Params: { id: string } }>(
    "/v1/projects/:id/mcp-probe",
    { onRequest, bodyLimit: 16384 },
    async (request, reply) => {
      if (
        !request.body ||
        typeof request.body !== "object" ||
        Array.isArray(request.body) ||
        !Object.hasOwn(request.body, "isolationIntent")
      ) {
        return reply.code(400).send(invalid);
      }
      const { isolationIntent: rawIntent, ...probeBody } = request.body as Record<
        string,
        unknown
      >;
      let claim;
      let intent;
      try {
        claim = readProjectMcpProbe(probeBody);
        intent = parseIsolationIntent(rawIntent);
      } catch {
        return reply.code(400).send(invalid);
      }
      if (claim.projectId !== request.params.id)
        return reply.code(409).send(conflict);
      try {
        const receipt = await applyProtectedMcpProbe({
          state,
          claim,
          intent,
          approved,
          runtimeRoot,
          driver: protectedMcpProbe,
        });
        return reply.code(202).send(receipt);
      } catch (error) {
        return refuse(reply, error);
      }
    },
  );
  app.post<{ Params: { id: string } }>(
    "/v1/projects/:id/setup",
    { onRequest, bodyLimit: 16384 },
    async (request, reply) => {
      let claim;
      try {
        claim = readProjectSetupRequest(request.body);
      } catch {
        return reply.code(400).send(invalid);
      }
      if (claim.projectId !== request.params.id)
        return reply.code(409).send(conflict);
      try {
        const { isolationIntent, ...setup } = claim;
        const receipt = isolationIntent
          ? await applyProtectedProjectSetup(state, setup, isolationIntent, protectedSetup)
          : await applyProjectSetup(state, setup);
        return reply.code(202).send(receipt);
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
    { onRequest, bodyLimit: 18432 },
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
