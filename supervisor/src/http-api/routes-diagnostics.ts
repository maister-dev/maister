import type { HttpApiContext } from "./context";

import { EnvRefsRequestSchema } from "../types";

import { parseDiagnosticsRefresh } from "./context";

export function registerDiagnosticRoutes(ctx: HttpApiContext): void {
  const { app, diagnostics, logger } = ctx;

  app.get("/diagnostics", async (req, reply) => {
    const refresh = parseDiagnosticsRefresh(req.query);

    logger.debug({ refresh }, "http GET /diagnostics");
    reply.status(200).send(await diagnostics.get({ force: refresh }));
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
