import type { HttpApiContext } from "./context";

import { CONVERSATION_DIAGNOSTICS_HEADER } from "../../../runtime/conversation-smoke";
import { EnvRefsRequestSchema } from "../types";

import { parseDiagnosticsRefresh } from "./context";
import { withConversationDiagnostics } from "./diagnostics-probe";

export function registerDiagnosticRoutes(ctx: HttpApiContext): void {
  const { app, diagnostics, logger } = ctx;

  app.get("/diagnostics", async (req, reply) => {
    const refresh = parseDiagnosticsRefresh(req.query);

    const conversationV1 =
      req.headers[CONVERSATION_DIAGNOSTICS_HEADER.toLowerCase()] === "1";

    logger.debug({ refresh, conversationV1 }, "http GET /diagnostics");
    reply.header("Vary", CONVERSATION_DIAGNOSTICS_HEADER);
    const snapshot = await diagnostics.get({ force: refresh });
    const body =
      conversationV1 && ctx.opts.verifiedIsolation && ctx.installedRelease
        ? await withConversationDiagnostics(snapshot, {
            hostKey: ctx.hostState.hostKey,
            storeId: ctx.hostState.storeId,
            buildId: ctx.installedRelease.buildId,
            runtimeRoot: ctx.runtimeRoot,
          })
        : snapshot;

    reply.status(200).send(body);
  });

  // ADR-179: host env-var PRESENCE by name, for MCP readiness. Presence only —
  // the value is never returned and never logged. `refs` mirrors REQUEST order
  // after de-duplication (NOT sorted like `diagnosticEnvRefs()`): the caller
  // chunks a long list by the cap below and merges the answers back by
  // position. Unauthenticated, the same posture as `GET /diagnostics`
  // (ADR-166); the resulting presence oracle is an accepted exposure bounded by
  // the cap and the name regex, closed by Stage D host auth.
  app.post("/diagnostics/env-refs", async (req, reply) => {
    const names = Array.from(
      new Set(EnvRefsRequestSchema.parse(req.body).names),
    );

    logger.info({ count: names.length }, "http POST /diagnostics/env-refs");

    reply.status(200).send({
      refs: names.map((name) => ({
        name,
        present: Boolean(process.env[name]),
      })),
    });
  });
}
