import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { ExtCtx } from "./ext-handler";
import type {
  BoundEffect,
  ExternalClaim,
  ExternalReceipt,
  ExternalWrite,
} from "./external-operation";

import { NextResponse } from "next/server";

import { tokenAuditIdentity } from "./audit";
import { recordRequiredTokenAudit } from "./ext-handler";
import {
  bindExternalOperation,
  claimExternalOperation,
  findExternalReplay,
} from "./external-operation";
import { operationTuple } from "./external-operation-key";

import { MaisterError } from "@/lib/errors";

type WriteResult = Readonly<{
  body: Record<string, unknown>;
  effect: BoundEffect;
  relationProvenance?: { fromTaskId: string; toTaskId: string };
}>;
type Apply = (tx: Db, claim: ExternalClaim | null) => Promise<WriteResult>;
type ProjectWrite = Readonly<{
  db: Db;
  request: Request;
  context: ExtCtx;
  endpoint: string;
  kind: ExternalWrite["kind"];
  destination: string;
  sourceProjectId?: string;
  body: unknown;
  replay: (
    tx: Db,
    receipt: ExternalReceipt,
  ) => Promise<Record<string, unknown>>;
}> &
  ({ apply: Apply } | { prepare: () => Promise<Apply> });

export function publicWrite(
  input: Pick<
    ProjectWrite,
    "context" | "request" | "kind" | "destination" | "sourceProjectId" | "body"
  >,
): ExternalWrite | null {
  const { actor, projectId } = input.context;
  const key = input.request.headers.get("Idempotency-Key");

  if (key === null || actor.tokenKind === "librarian") return null;
  if (!actor.publicCredential)
    throw new MaisterError(
      "UNAUTHORIZED",
      "Public operation requires a public credential",
    );
  const tuple = {
    kind: input.kind,
    version: 1,
    destination: input.destination,
    key,
  };

  if (!operationTuple.safeParse(tuple).success)
    throw new MaisterError(
      "CONFIG",
      "Use a valid destination and an 8–128 character Idempotency-Key containing letters, numbers, period, colon, underscore or dash",
    );

  return {
    ...tuple,
    projectId,
    sourceProjectId: input.sourceProjectId,
    body: input.body,
  };
}

export async function auditedResponse(
  tx: Db,
  input: Pick<ProjectWrite, "context" | "request" | "endpoint">,
  body: Record<string, unknown>,
  status: number,
  operationId?: string,
  relationProvenance?: WriteResult["relationProvenance"],
): Promise<NextResponse> {
  const {
    actor,
    projectId,
    scopeLabel,
    operationId: librarianId,
  } = input.context;

  await recordRequiredTokenAudit(
    {
      ...tokenAuditIdentity(actor),
      projectId,
      scopeUsed: scopeLabel,
      endpoint: input.endpoint,
      method: input.request.method,
      result: "ok",
      statusCode: status,
      operationId: operationId ?? librarianId,
      ...(librarianId
        ? {
            operation: {
              id: librarianId,
              result: {
                statusCode: status,
                body,
                ...(relationProvenance ? { relationProvenance } : {}),
              },
            },
          }
        : {}),
    },
    tx,
  );

  return NextResponse.json(body, {
    status,
    headers: operationId ? { "X-Maister-Operation-Id": operationId } : {},
  });
}

async function replayResponse(
  tx: Db,
  input: ProjectWrite,
  receipt: ExternalReceipt,
): Promise<NextResponse> {
  const body = await input.replay(tx, receipt);

  return auditedResponse(
    tx,
    input,
    body,
    receipt.httpStatus,
    receipt.operationId,
  );
}

/** Run a database mutation and its audit in the same commit. Preparation
 * requiring Git or other IO runs outside SQL after a read-only replay check. */
export async function projectWrite(input: ProjectWrite): Promise<NextResponse> {
  const write = publicWrite(input);
  const actor = input.context.actor;

  if (write && "prepare" in input) {
    const duplicate = await input.db.transaction(async (tx) => {
      const prior = await findExternalReplay(tx, actor, write);

      return prior ? replayResponse(tx, input, prior) : null;
    });

    if (duplicate) return duplicate;
  }
  const apply = "prepare" in input ? await input.prepare() : input.apply;

  return input.db.transaction(async (tx) => {
    const claim = write ? await claimExternalOperation(tx, actor, write) : null;

    if (claim?.replay) return replayResponse(tx, input, claim.replay);
    const { body, effect, relationProvenance } = await apply(tx, claim);

    if (claim) await bindExternalOperation(tx, claim, effect);

    return auditedResponse(
      tx,
      input,
      body,
      effect.httpStatus,
      claim?.operationId,
      relationProvenance,
    );
  });
}

export function taskDestination(slug: string, taskId?: string): string {
  const path = `/api/v1/ext/projects/${encodeURIComponent(slug)}/tasks`;

  return taskId === undefined ? path : path + "/" + encodeURIComponent(taskId);
}
