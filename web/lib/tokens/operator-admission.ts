import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { ExtCtx } from "./ext-handler";
import type { ExternalWrite } from "./external-operation";

import { NextResponse } from "next/server";
import pino from "pino";

import { tokenAuditIdentity } from "./audit";
import { recordRequiredTokenAudit } from "./ext-handler";
import {
  bindExternalOperation,
  claimExternalOperation,
  findExternalReplay,
} from "./external-operation";
import { qualifiedNativeKey } from "./external-operation-key";

import { MaisterError } from "@/lib/errors";

export type ReserveMessage = (tx: Db) => Promise<(id: string) => Promise<void>>;

type Admission = Readonly<{
  db: Db;
  context: ExtCtx;
  endpoint: string;
  write: ExternalWrite;
  runId: string;
  nativeKind: "scratch_message" | "agent_turn";
  send: (
    key: string,
    reserve: ReserveMessage,
    getOperationId: () => string | undefined,
  ) => Promise<unknown>;
}>;

const log = pino({
  name: "operator-admission",
  level: process.env.LOG_LEVEL ?? "info",
});

export async function admitOperatorMessage(
  input: Admission,
): Promise<NextResponse> {
  const {
    db,
    context: { actor, projectId, scopeLabel },
    endpoint,
    write,
    runId,
    nativeKind,
  } = input;
  const audit = (tx: Db, operationId: string) =>
    recordRequiredTokenAudit(
      {
        ...tokenAuditIdentity(actor),
        projectId,
        scopeUsed: scopeLabel,
        endpoint,
        method: "POST",
        result: "ok",
        statusCode: 202,
        operationId,
      },
      tx,
    );
  const read = async (duplicate: boolean) =>
    db.transaction(async (tx) => {
      const receipt = await findExternalReplay(tx, actor, write);

      if (!receipt) return null;
      if (duplicate) await audit(tx, receipt.operationId);
      log.info(
        {
          runId,
          nativeKind,
          operationId: receipt.operationId,
          duplicate,
          outcome: receipt.status,
        },
        "operator message receipt",
      );

      return NextResponse.json(
        write.kind === "externalScratchSend"
          ? {
              operationId: receipt.operationId,
              nativeId: receipt.nativeId,
              nativeKind,
              status: receipt.status,
            }
          : { runId, messageId: receipt.nativeId, outcome: receipt.status },
        {
          status: 202,
          headers: { "X-Maister-Operation-Id": receipt.operationId },
        },
      );
    });
  const prior = await read(true);

  if (prior) return prior;
  let admittedOperationId: string | undefined;
  const reserve: ReserveMessage = async (tx) => {
    const claim = await claimExternalOperation(tx, actor, write);

    if (claim.replay)
      throw new MaisterError("CONFLICT", "Message already admitted");
    admittedOperationId = claim.operationId;

    return async (nativeId) => {
      await bindExternalOperation(tx, claim, {
        nativeKind,
        nativeId,
        status: "queued",
        httpStatus: 202,
      });
      await audit(tx, claim.operationId);
    };
  };

  try {
    await input.send(
      qualifiedNativeKey(actor.tokenId, write),
      reserve,
      () => admittedOperationId,
    );
  } catch (error) {
    // A concurrent admission or post-commit transport failure is recoverable
    // only from this credential's committed, matching native receipt.
    const accepted = await read(true);

    if (!accepted) throw error;
    log.warn(
      {
        runId,
        nativeKind,
        operationId: accepted.headers.get("X-Maister-Operation-Id"),
        errorType: error instanceof Error ? error.name : "unknown",
      },
      "operator message recovered from receipt",
    );

    return accepted;
  }
  const response = await read(false);

  if (!response)
    throw new MaisterError(
      "CONFLICT",
      "Missing native operator message receipt",
    );

  return response;
}
