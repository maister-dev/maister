import type { HttpApiContext } from "./context";

import {
  StandDispatchPayloadSchema,
  StandLogsSelectorSchema,
  StandObservationSelectorSchema,
  StandReceiptSelectorSchema,
  StandVerifySelectorSchema,
} from "../stand-operations/contracts";
import { SupervisorError } from "../types";

import { parseCommandBody, runCommand } from "./command-runner";

function requireStandTransport<T>(
  transport: T | undefined,
  missingMessage: string,
): T {
  if (!transport) {
    throw new SupervisorError("PRECONDITION", missingMessage);
  }

  return transport;
}

export function registerStandOperationRoutes(ctx: HttpApiContext): void {
  const { app, opts } = ctx;

  app.post("/stand-operations/dispatch", async (req, reply) => {
    const parsed = parseCommandBody(
      req.body,
      "stand.dispatch",
      StandDispatchPayloadSchema,
      { route: "POST /stand-operations/dispatch" },
    );

    await runCommand(ctx, {
      reply,
      parsed,
      kind: "stand.dispatch",
      execute: async () => {
        const dispatchStandRestart = requireStandTransport(
          opts.dispatchStandRestart,
          "No stand transport is configured",
        );

        return {
          status: 200,
          body: await dispatchStandRestart(parsed.payload),
        };
      },
    });
  });

  app.post("/stand-operations/receipt", async (req, reply) => {
    const selector = StandReceiptSelectorSchema.parse(req.body);
    const readStandReceipt = requireStandTransport(
      opts.readStandReceipt,
      "No stand receipt transport is configured",
    );
    const receipt = await readStandReceipt(selector);

    reply.status(200).send({ receipt });
  });

  app.post("/stand-operations/observe", async (req, reply) => {
    const selector = StandObservationSelectorSchema.parse(req.body);
    const observeStandOperation = requireStandTransport(
      opts.observeStandOperation,
      "No stand observation transport is configured",
    );

    reply.status(200).send(await observeStandOperation(selector));
  });

  app.post("/stand-operations/verify", async (req, reply) => {
    const selector = StandVerifySelectorSchema.parse(req.body);
    const verifyStandOperation = requireStandTransport(
      opts.verifyStandOperation,
      "No stand verification transport is configured",
    );

    reply.status(200).send(await verifyStandOperation(selector));
  });

  app.post("/stand-operations/logs", async (req, reply) => {
    const selector = StandLogsSelectorSchema.parse(req.body);
    const readStandLogs = requireStandTransport(
      opts.readStandLogs,
      "No stand logs transport is configured",
    );

    reply.status(200).send(await readStandLogs(selector));
  });
}
