import "server-only";

import { z } from "zod";

import type { SqlTransaction } from "@/lib/db/sql-types";

import {
  privateErrorResponse,
  privateJson,
  readPrivateJson,
} from "@/lib/api/private-json";
import { requireActiveSession } from "@/lib/authz";
import { authorizeCompanyUserAction } from "@/lib/company/authority";
import { authorizeCompanyAdministrator } from "@/lib/company/grants";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import {
  revokeCompanyHostGrant,
  upsertCompanyHostGrant,
} from "@/lib/execution-host/company-grants";
import { readOptionalNonNegativeRevisionHeader } from "@/lib/execution-host/enrollment/administration";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

type RouteParams = { params: Promise<{ id: string; companyId: string }> };
const route = "/api/admin/execution-hosts/{id}/company-grants/{companyId}";
const opaqueId = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;

const grantRequestSchema = z.strictObject({
  expectedRevision: z.int().min(0).max(2_147_483_647),
});

async function resolveExpectedRevision(
  request: Request,
  requireBody: boolean,
): Promise<bigint> {
  const headerRev = readOptionalNonNegativeRevisionHeader(request);
  const contentLength = request.headers.get("content-length");
  const hasBody =
    requireBody ||
    (contentLength !== null && contentLength !== "0") ||
    request.headers.get("content-type")?.includes("application/json");

  if (hasBody) {
    const raw = await readPrivateJson(request);
    const parsed = grantRequestSchema.safeParse(raw);
    if (!parsed.success) {
      throw new MaisterError(
        "CONFIG",
        "Company host grant mutation requires an integer expectedRevision",
        { details: { reason: "invalid_request" } },
      );
    }
    const bodyRev = BigInt(parsed.data.expectedRevision);
    if (headerRev !== null && headerRev !== bodyRev) {
      throw new MaisterError(
        "CONFLICT",
        "If-Match header does not match expectedRevision",
        { details: { reason: "grant_revision_mismatch" } },
      );
    }
    return bodyRev;
  }

  if (headerRev !== null) return headerRev;

  throw new MaisterError(
    "CONFLICT",
    "Expected revision is required via If-Match or request body",
    { details: { reason: "grant_revision_mismatch" } },
  );
}

function handleMutation(
  action: typeof upsertCompanyHostGrant,
  requireBody: boolean,
) {
  return async (
    request: Request,
    { params }: RouteParams,
  ): Promise<Response> => {
    try {
      if (request.headers.has("authorization")) {
        throw new MaisterError(
          "UNAUTHORIZED",
          "Session authorization is required",
        );
      }
      const actor = await requireActiveSession();
      assertInteractiveLaunchOrigin(request);
      const { id, companyId } = await params;
      if (!opaqueId.test(id) || !opaqueId.test(companyId)) {
        throw new MaisterError(
          "CONFIG",
          "Invalid execution host or company identifier",
        );
      }
      await getDb().transaction(async (tx) => {
        await authorizeCompanyAdministrator(
          tx as unknown as SqlTransaction,
          actor.id,
        );
        await authorizeCompanyUserAction(
          tx as unknown as SqlTransaction,
          actor.id,
          companyId,
          "hosts:manage",
        );
      });
      const expectedRevision = await resolveExpectedRevision(
        request,
        requireBody,
      );
      const result = await action(getDb(), {
        hostId: id,
        companyId,
        actorId: actor.id,
        expectedRevision,
      });
      const response = privateJson(result, 200);
      response.headers.set("ETag", `"${result.revision}"`);
      return response;
    } catch (error) {
      return privateErrorResponse(error, route);
    }
  };
}

export const PUT = handleMutation(upsertCompanyHostGrant, true);
export const DELETE = handleMutation(revokeCompanyHostGrant, false);
