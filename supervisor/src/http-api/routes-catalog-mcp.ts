import type { HttpApiContext } from "./context";

import { z } from "zod";

import {
  isMcpPreparationPayload,
  type McpPreparationRequest,
} from "../../../runtime/mcp-distribution";
import { applyFence } from "../execution-fence";
import { probeMcpServer } from "../mcp-probe";
import { prepareWorkloadMcp, workloadMcpServer } from "../mcp-workload";
import { resolveModelCatalog } from "../model-catalog/resolve";
import { ModelCatalogDraftSchema } from "../model-catalog/types";
import { McpProbeRequestSchema } from "../types";

import { parseCommandBody, runCommand } from "./command-runner";

export function registerCatalogAndMcpRoutes(ctx: HttpApiContext): void {
  const { app, fenceLog, hostState, logger, mcCache, mcRegistry, runtimeRoot } =
    ctx;

  // ADR-076 model discovery. Body = runner draft with BARE env-ref names; an
  // env:-prefixed or raw secret is rejected by RunnerProviderSchema → ZodError →
  // 409 PRECONDITION via setErrorHandler. A per-source failure NEVER fails the
  // resolve — it surfaces as that source's status inside a 200. `force` bypasses
  // the in-memory cache. Secrets resolve supervisor-side and are never returned.
  app.post("/model-catalog/resolve", async (req, reply) => {
    const draft = ModelCatalogDraftSchema.parse(req.body);

    if (!draft.force) {
      const hit = mcCache.get(draft);

      if (hit) {
        logger.info(
          {
            adapter: draft.adapter,
            provider: draft.provider.kind,
            cache: "hit",
            status: 200,
          },
          "http POST /model-catalog/resolve",
        );
        reply.status(200).send(hit);

        return;
      }
    }

    const result = await resolveModelCatalog(draft, mcRegistry, { logger });

    mcCache.set(draft, result);
    logger.info(
      {
        adapter: draft.adapter,
        provider: draft.provider.kind,
        cache: draft.force ? "force" : "miss",
        models: result.models.length,
        sources: result.sources.map((s) => `${s.kind}:${s.status}`),
        status: 200,
      },
      "http POST /model-catalog/resolve",
    );
    reply.status(200).send(result);
  });

  // ADR-129 (W-F): real MCP `initialize` handshake against a target server. The
  // body carries NAMES only; the supervisor resolves values from process.env.
  // The web probe proxy is the only caller: it is admin-gated and refuses an
  // untrusted-source PLATFORM stdio probe before reaching here (D4). A
  // package/project stdio probe is an explicit admin "test connection" spawn (no
  // exec-trust axis at probe time — that gates RUN materialization, not this
  // one-shot handshake). Deferred-release teardown lives in probeMcpServer.
  app.post("/mcp/prepare", async (req, reply) => {
    const schema = z.custom<McpPreparationRequest>(isMcpPreparationPayload);
    const parsed = parseCommandBody(req.body, "mcp.prepare", schema, {
      route: "POST /mcp/prepare",
    });
    const { refId, ...distribution } = parsed.payload;

    await runCommand(ctx, {
      reply,
      parsed,
      kind: "mcp.prepare",
      execute: async () => {
        const assertCurrent = () => {
          applyFence({
            state: hostState,
            fence: parsed.envelope.fence,
            logger: fenceLog,
          });
        };
        const prepared = await prepareWorkloadMcp(
          distribution,
          runtimeRoot,
          assertCurrent,
        );

        logger.info(
          {
            refId,
            digest: distribution.artifactDigest,
            cacheHit: prepared.cacheHit,
            commandId: parsed.envelope.command.id,
          },
          "assigned MCP preparation completed",
        );

        return {
          status: 200,
          body: {
            hostId: parsed.envelope.fence.hostKey,
            commandId: parsed.envelope.command.id,
            assignmentEpoch: parsed.envelope.fence.assignmentEpoch,
            artifactDigest: distribution.artifactDigest,
            runtime: process.version,
            cacheHit: prepared.cacheHit,
          },
        };
      },
    });
  });

  app.post("/mcp-probe", async (req, reply) => {
    const { requiredTools, ...probe } = McpProbeRequestSchema.parse(req.body);
    const target = probe.distribution
      ? await workloadMcpServer(
          { ...probe, name: "probe" },
          runtimeRoot,
          () => {},
        )
      : probe;
    const result = await probeMcpServer(target, {
      ...(requiredTools ? { requiredTools } : {}),
    });

    logger.info(
      {
        transport: probe.transport,
        ok: result.ok,
        latencyMs: result.latencyMs,
      },
      "http POST /mcp-probe",
    );
    reply.status(200).send(result);
  });
}
