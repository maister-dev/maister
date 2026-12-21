import "server-only";

import { and, eq } from "drizzle-orm";
import { z } from "zod";

import {
  privateErrorResponse,
  privateJson,
  readPrivateJson,
} from "@/lib/api/private-json";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { executionHostEnrollments } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import {
  offerPersonalHostToCompany,
  withdrawPersonalHostCompanyOffer,
} from "@/lib/execution-host/company-offers";
import { readOptionalNonNegativeRevisionHeader } from "@/lib/execution-host/enrollment/administration";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

type RouteParams = { params: Promise<{ id: string; companyId: string }> };
const route = "/api/execution-hosts/{id}/company-offers/{companyId}";
const opaqueId = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;

const offerRequestSchema = z.strictObject({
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
    const parsed = offerRequestSchema.safeParse(raw);
    if (!parsed.success) {
      throw new MaisterError(
        "CONFIG",
        "Company host offer mutation requires an integer expectedRevision",
        { details: { reason: "invalid_request" } },
      );
    }
    const bodyRev = BigInt(parsed.data.expectedRevision);
    if (headerRev !== null && headerRev !== bodyRev) {
      throw new MaisterError(
        "CONFLICT",
        "If-Match header does not match expectedRevision",
        { details: { reason: "offer_revision_mismatch" } },
      );
    }
    return bodyRev;
  }

  if (headerRev !== null) return headerRev;

  throw new MaisterError(
    "CONFLICT",
    "Expected revision is required via If-Match or request body",
    { details: { reason: "offer_revision_mismatch" } },
  );
}

function handleOwnerMutation(
  action: typeof offerPersonalHostToCompany,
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
      const [owned] = await getDb()
        .select({ hostId: executionHostEnrollments.hostId })
        .from(executionHostEnrollments)
        .where(
          and(
            eq(executionHostEnrollments.hostId, id),
            eq(executionHostEnrollments.ownerUserId, actor.id),
          ),
        )
        .limit(1);
      if (!owned) {
        throw new MaisterError(
          "UNAUTHORIZED",
          "The personal execution host owner must authorize this company offer",
          { details: { reason: "host_owner_required" } },
        );
      }
      if (!opaqueId.test(id) || !opaqueId.test(companyId)) {
        throw new MaisterError(
          "CONFIG",
          "Invalid execution host or company identifier",
        );
      }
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

export const PUT = handleOwnerMutation(offerPersonalHostToCompany, true);
export const DELETE = handleOwnerMutation(
  withdrawPersonalHostCompanyOffer,
  false,
);
