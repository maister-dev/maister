import type { FastifyInstance } from "fastify";
import type {
  CommandRunner,
  RegisterRoutesOptions,
} from "./http-route-helpers";

import { parseCommandBody } from "./http-route-helpers";
import {
  StandDispatchPayloadSchema,
  StandLogsSelectorSchema,
  StandObservationSelectorSchema,
  StandReceiptSelectorSchema,
  StandVerifySelectorSchema,
} from "./stand-operations/contracts";
import { SupervisorError } from "./types";

export function registerStandRoutes(deps: {
  app: FastifyInstance;
  opts: RegisterRoutesOptions;
  runner: CommandRunner;
}): void {
  const { app, opts, runner } = deps;

  app.post("/stand-operations/dispatch", async (req, reply) => {
    const parsed = parseCommandBody(
      req.body,
      "stand.dispatch",
      StandDispatchPayloadSchema,
      { route: "POST /stand-operations/dispatch" },
    );

    await runner.runCommand({
      reply,
      parsed,
      kind: "stand.dispatch",
      execute: async () => {
        if (!opts.dispatchStandRestart)
          throw new SupervisorError(
            "PRECONDITION",
            "No stand transport is configured",
          );

        return {
          status: 200,
          body: await opts.dispatchStandRestart(parsed.payload),
        };
      },
    });
  });

  app.post("/stand-operations/receipt", async (req, reply) => {
    const selector = StandReceiptSelectorSchema.parse(req.body);

    if (!opts.readStandReceipt)
      throw new SupervisorError(
        "PRECONDITION",
        "No stand receipt transport is configured",
      );

    const receipt = await opts.readStandReceipt(selector);

    reply.status(200).send({ receipt });
  });

  app.post("/stand-operations/observe", async (req, reply) => {
    const selector = StandObservationSelectorSchema.parse(req.body);

    if (!opts.observeStandOperation)
      throw new SupervisorError(
        "PRECONDITION",
        "No stand observation transport is configured",
      );

    reply.status(200).send(await opts.observeStandOperation(selector));
  });

  app.post("/stand-operations/verify", async (req, reply) => {
    const selector = StandVerifySelectorSchema.parse(req.body);

    if (!opts.verifyStandOperation)
      throw new SupervisorError(
        "PRECONDITION",
        "No stand verification transport is configured",
      );

    reply.status(200).send(await opts.verifyStandOperation(selector));
  });

  app.post("/stand-operations/logs", async (req, reply) => {
    const selector = StandLogsSelectorSchema.parse(req.body);

    if (!opts.readStandLogs)
      throw new SupervisorError(
        "PRECONDITION",
        "No stand logs transport is configured",
      );

    reply.status(200).send(await opts.readStandLogs(selector));
  });
}
