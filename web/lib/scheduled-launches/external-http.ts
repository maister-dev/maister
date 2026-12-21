import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { ExtCtx } from "@/lib/tokens/ext-handler";
import type {
  ExternalWrite,
  ExternalClaim,
  BoundEffect,
} from "@/lib/tokens/external-operation";

import { sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import pino from "pino";
import { z } from "zod";

const log = pino({
  name: "scheduled-launches-ext-http",
  level: process.env.LOG_LEVEL ?? "info",
});

import { revisionHeaders } from "./http";

import {
  getProjectRole,
  projectRolesForActions,
  hasActiveGlobalRoleById,
} from "@/lib/authz";
import { MaisterError, isMaisterError } from "@/lib/errors";
import { readBoundedJson } from "@/lib/http/bounded-json";
import { httpStatusForExtCode } from "@/lib/tokens/ext-handler";
import { publicWrite, auditedResponse } from "@/lib/tokens/project-write";
import {
  lookupExternalOperation,
  claimExternalOperation,
  bindExternalOperation,
} from "@/lib/tokens/external-operation";
import { lockPublicProjectAuthority } from "@/lib/tokens/public-project-authority";

const filters = z.strictObject({
  cursor: z.string().min(1).max(2048).optional(),
  limit: z
    .string()
    .regex(/^[1-9][0-9]?$|^100$/)
    .transform(Number)
    .optional(),
});

export function schedulePage(request: Request) {
  const params = new URL(request.url).searchParams;
  const parsed = filters.safeParse(Object.fromEntries(params));

  if (!parsed.success || params.size !== new Set(params.keys()).size)
    throw new MaisterError("CONFIG", "Invalid page");

  return { limit: parsed.data.limit ?? 25, cursor: parsed.data.cursor };
}

export async function readScheduleBody<T>(
  request: Request,
  schema: z.ZodType<T>,
) {
  if (
    request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !==
    "application/json"
  )
    throw new MaisterError("CONFIG", "JSON required", {
      details: { reason: "json_required" },
    });
  const parsed = schema.safeParse(await readBoundedJson(request, 65536));

  if (!parsed.success) throw new MaisterError("CONFIG", "Invalid schedule");

  return parsed.data;
}
export function unavailable(): never {
  throw new MaisterError("PRECONDITION", "Schedule unavailable", {
    details: { reason: "schedule_not_found" },
  });
}
export function scheduleError(error: unknown) {
  if (!isMaisterError(error)) throw error;
  const reason = error.details?.reason;
  const status =
    reason === "schedule_not_found"
      ? 404
      : reason === "json_required"
        ? 415
        : reason === "json_body_too_large"
          ? 413
          : httpStatusForExtCode(error.code);

  if (status === 404)
    return NextResponse.json(
      { code: "NOT_FOUND", message: "not found" },
      { status },
    );
  const occurrence = error.details?.occurrence;

  return NextResponse.json(
    {
      code: error.code,
      message: "Schedule request refused",
      ...(typeof reason === "string" && {
        details: {
          reason,
          ...(typeof occurrence === "string" && { occurrence }),
        },
      }),
    },
    { status },
  );
}

export async function schedulePermissions({ actor, projectId }: ExtCtx) {
  const user = actor.ownerUserId;

  if (!user) unavailable();
  const role = await getProjectRole(user, projectId);
  const admin = await hasActiveGlobalRoleById(user, "admin");
  const canLaunch =
    admin ||
    (!!role &&
      projectRolesForActions(["manageSchedules", "launchRun"]).includes(role));

  return {
    manage: canLaunch && actor.scopes.includes("schedules:manage"),
    trigger: canLaunch && actor.scopes.includes("schedules:trigger"),
  };
}

export async function lockScheduleAuthority(
  tx: Db,
  { actor, projectId, scopeLabel }: ExtCtx,
  unattended: boolean,
) {
  const kind = actor.publicCredential;

  if (!actor.ownerUserId || !kind || kind === "S") unavailable();
  await lockPublicProjectAuthority(
    tx,
    { tokenId: actor.tokenId, kind, ownerUserId: actor.ownerUserId },
    projectId,
    [scopeLabel],
    unattended
      ? ["manageSchedules", "launchRun", "launchUnattended"]
      : ["manageSchedules", "launchRun"],
  );
}

export async function checkScheduleTarget(
  tx: Db,
  projectId: string,
  input: { taskId: string; targetRevision: string },
) {
  const {
    rows: [task],
  } = await tx.execute(
    sql`SELECT revision FROM tasks WHERE id=${input.taskId} AND project_id=${projectId} FOR SHARE`,
  );

  if (!task) unavailable();
  if (String(task.revision) !== input.targetRevision)
    throw new MaisterError("CONFLICT", "Task changed", {
      details: { reason: "task_revision_changed" },
    });
}

export type ScheduleCommand = {
  db: Db;
  request: Request;
  context: ExtCtx;
  endpoint: string;
  destination: string;
  kind: ExternalWrite["kind"];
  body: unknown;
};
type ScheduleEffect = BoundEffect & { revision: number };
export async function writeSchedule(
  input: ScheduleCommand,
  apply: (
    tx: Db,
    claim: ExternalClaim,
  ) => Promise<{ effect: ScheduleEffect; dispatch?: () => Promise<unknown> }>,
) {
  const write = publicWrite(input);

  if (!write) throw new MaisterError("CONFIG", "Missing Idempotency-Key");
  const committed = await input.db.transaction(async (tx) => {
    const claim = await claimExternalOperation(tx, input.context.actor, write);
    const winner = claim.replay ? null : await apply(tx, claim);
    const receipt = winner
      ? await bindExternalOperation(tx, claim, winner.effect)
      : claim.replay;

    if (!receipt || receipt.revision === undefined)
      throw new MaisterError("CRASH", "Invalid schedule receipt");
    const { httpStatus, ...body } = receipt;
    const response = await auditedResponse(
      tx,
      input,
      body,
      httpStatus,
      claim.operationId,
    );

    response.headers.set(
      "ETag",
      new Headers(revisionHeaders(receipt.revision)).get("ETag")!,
    );

    return { response, receipt, dispatch: winner?.dispatch };
  });

  // Only dispatch a durable native claim. Its worker owns crash recovery.
  // Never let a post-commit dispatch or lookup error overwrite a committed
  // receipt or trigger a duplicate error audit in handleExt.
  try {
    await committed.dispatch?.();
    if (
      (committed.receipt.nativeKind === "run_schedule_attempt" ||
        committed.receipt.nativeKind === "agent_trigger_attempt") &&
      committed.receipt.status === "queued"
    ) {
      const { result } = await input.db.transaction((tx) =>
        lookupExternalOperation(
          tx,
          input.context.actor,
          committed.receipt.operationId,
        ),
      );

      return NextResponse.json(result, {
        status: committed.receipt.httpStatus,
        headers: committed.response.headers,
      });
    }
  } catch (error) {
    log.warn(
      {
        operationId: committed.receipt.operationId,
        nativeKind: committed.receipt.nativeKind,
        errorType: error instanceof Error ? error.name : typeof error,
      },
      "post-commit schedule dispatch or refresh failed; returning committed receipt",
    );
  }

  return committed.response;
}
