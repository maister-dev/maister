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
  readCompanyHostPreferences,
  updateCompanyHostPreferences,
} from "@/lib/execution-host/company-preference";
import { readOptionalNonNegativeRevisionHeader } from "@/lib/execution-host/enrollment/administration";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

type RouteParams = { params: Promise<{ id: string }> };
const route = "/api/companies/{id}/execution-host-preferences";
const opaqueId = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;

const patchSchema = z.strictObject({
  expectedRevision: z.int().min(1).max(2_147_483_647),
  defaultExecutionHostId: z
    .string()
    .regex(opaqueId)
    .nullable()
    .optional(),
  executionHostAutoPlacement: z.boolean().optional(),
});

export async function GET(
  request: Request,
  { params }: RouteParams,
): Promise<Response> {
  try {
    if (request.headers.has("authorization")) {
      throw new MaisterError(
        "UNAUTHORIZED",
        "Session authorization is required",
      );
    }
    const actor = await requireActiveSession();
    const { id } = await params;
    if (!opaqueId.test(id)) {
      throw new MaisterError("CONFIG", "Invalid company identifier");
    }
    await getDb().transaction(async (tx) => {
      await authorizeCompanyUserAction(
        tx as unknown as SqlTransaction,
        actor.id,
        id,
        "hosts:manage",
      );
    });
    const prefs = await readCompanyHostPreferences(getDb(), {
      companyId: id,
      actorId: actor.id,
    });
    const response = privateJson(prefs, 200);
    response.headers.set("ETag", `"${prefs.executionHostPreferenceRevision}"`);
    return response;
  } catch (error) {
    return privateErrorResponse(error, route);
  }
}

export async function PATCH(
  request: Request,
  { params }: RouteParams,
): Promise<Response> {
  try {
    if (request.headers.has("authorization")) {
      throw new MaisterError(
        "UNAUTHORIZED",
        "Session authorization is required",
      );
    }
    const actor = await requireActiveSession();
    assertInteractiveLaunchOrigin(request);
    const { id } = await params;
    if (!opaqueId.test(id)) {
      throw new MaisterError("CONFIG", "Invalid company identifier");
    }
    await getDb().transaction(async (tx) => {
      await authorizeCompanyAdministrator(
        tx as unknown as SqlTransaction,
        actor.id,
      );
      await authorizeCompanyUserAction(
        tx as unknown as SqlTransaction,
        actor.id,
        id,
        "hosts:manage",
      );
    });
    const raw = await readPrivateJson(request);
    const parsed = patchSchema.safeParse(raw);
    if (!parsed.success) {
      throw new MaisterError(
        "CONFIG",
        "Invalid company execution host preference payload",
        { details: { reason: "invalid_request" } },
      );
    }
    const headerRev = readOptionalNonNegativeRevisionHeader(request);
    if (
      headerRev !== null &&
      headerRev !== BigInt(parsed.data.expectedRevision)
    ) {
      throw new MaisterError(
        "CONFLICT",
        "If-Match header does not match expectedRevision",
        { details: { reason: "settings_revision_mismatch" } },
      );
    }
    const updated = await updateCompanyHostPreferences(getDb(), {
      companyId: id,
      actorId: actor.id,
      expectedRevision: parsed.data.expectedRevision,
      defaultExecutionHostId: parsed.data.defaultExecutionHostId,
      executionHostAutoPlacement: parsed.data.executionHostAutoPlacement,
    });
    const response = privateJson(updated, 200);
    response.headers.set("ETag", `"${updated.executionHostPreferenceRevision}"`);
    return response;
  } catch (error) {
    return privateErrorResponse(error, route);
  }
}
