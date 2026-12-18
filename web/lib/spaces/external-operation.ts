import "server-only";
import type { TokenActor } from "@/lib/tokens/verify";
import type {
  BoundEffect,
  ExternalClaim,
} from "@/lib/tokens/external-operation";
import type { SpaceDb } from "./access";
import type { SpaceOperation, SpaceProof } from "./external-authority";

import { spaceGrants } from "./external-authority";
import { spaceJson, requireSpaceIdempotencyKey } from "./http";

import { tokenAuditIdentity } from "@/lib/tokens/audit";
import { recordRequiredTokenAudit } from "@/lib/tokens/ext-handler";
import {
  bindExternalOperation,
  claimExternalOperation,
} from "@/lib/tokens/external-operation";

export type SpaceEffect = BoundEffect & { spaceProof: SpaceProof };
export async function spaceWrite(
  tx: SpaceDb,
  actor: TokenActor,
  request: Request,
  kind: SpaceOperation,
  body: unknown,
  apply: (claim: ExternalClaim) => Promise<SpaceEffect>,
  project?: (revision: number) => Promise<object>,
) {
  const claim = await claimExternalOperation(tx, actor, {
    projectId: null,
    kind,
    version: 1,
    destination: new URL(request.url).pathname,
    key: requireSpaceIdempotencyKey(request),
    body,
  });
  const { httpStatus, ...receipt } =
    claim.replay ??
    (await bindExternalOperation(tx, claim, await apply(claim)));

  await recordRequiredTokenAudit(
    {
      ...tokenAuditIdentity(actor),
      projectId: null,
      scopeUsed: spaceGrants[kind],
      endpoint: kind,
      method: request.method,
      result: "ok",
      statusCode: httpStatus,
      operationId: receipt.operationId,
    },
    tx,
  );
  const response = spaceJson(
    project && receipt.revision
      ? { ...receipt, ...(await project(receipt.revision)) }
      : receipt,
    httpStatus,
  );

  response.headers.set("X-Maister-Operation-Id", receipt.operationId);
  if (receipt.revision)
    response.headers.set("ETag", '"' + receipt.revision + '"');

  return response;
}
