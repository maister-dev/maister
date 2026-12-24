import "server-only";

import type { ExecutionDbTransaction } from "@/lib/execution-host/db";

import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import {
  IsolationPolicyError,
  parseIsolationRestriction,
  type IsolationPolicyRestriction,
} from "../../../runtime/isolation-access-policy";

import {
  executionIsolationSettingEdits,
  platformAcpRunners,
  platformRuntimeSettings,
  projects,
  runnerIsolationRevisionFloors,
  users,
} from "@/lib/db/schema";
import {
  isMaisterError,
  MaisterError,
  type MaisterErrorCode,
} from "@/lib/errors";
import { readBoundedJson } from "@/lib/http/bounded-json";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

const patchSchema = z.strictObject({
  expectedRevision: z
    .number()
    .int()
    .nonnegative()
    .max(Number.MAX_SAFE_INTEGER - 1),
  value: z.unknown(),
});

type Columns = Readonly<{
  isolationRevision: bigint;
  isolationPolicy: IsolationPolicyRestriction | null;
}>;

type EditOwner = Pick<
  typeof executionIsolationSettingEdits.$inferInsert,
  "scope" | "ownerId" | "actorUserId"
>;

export async function recordIsolationEdit(
  tx: ExecutionDbTransaction,
  owner: EditOwner,
  saved: Columns,
): Promise<void> {
  if ([owner.ownerId, owner.actorUserId].some((id) => !id || id.length > 256))
    throw invalidSettings();
  await tx.insert(executionIsolationSettingEdits).values({
    ...owner,
    revision: saved.isolationRevision,
    cleared: saved.isolationPolicy === null,
  });
}

export type IsolationPatch = Readonly<{
  expectedRevision: number;
  value: IsolationPolicyRestriction | null;
}>;

export type IsolationState = Readonly<{
  version: 1;
  revision: number;
  value: IsolationPolicyRestriction | null;
}>;

export function assertIsolationMutationOrigin(request: Request): void {
  if (request.headers.has("authorization"))
    throw new MaisterError("UNAUTHORIZED", "Session authorization required");
  assertInteractiveLaunchOrigin(request);
}

const refusals = {
  isolation_settings_invalid: [
    "CONFIG",
    "Invalid execution isolation settings",
  ],
  isolation_settings_revision_changed: [
    "CONFLICT",
    "Execution isolation settings have changed",
  ],
  isolation_settings_unavailable: [
    "CONFLICT",
    "Required isolation is unavailable",
  ],
} as const;

function refusal(reason: keyof typeof refusals): MaisterError {
  const [code, message] = refusals[reason];

  return new MaisterError(code, message, { details: { reason } });
}

function invalidSettings(): MaisterError {
  return refusal("isolation_settings_invalid");
}

export async function readSettingsBody<T>(
  request: Request,
  schema: z.ZodType<T>,
  opts?: { requireOrigin?: boolean },
): Promise<T> {
  if (opts?.requireOrigin !== false) assertIsolationMutationOrigin(request);
  let input: unknown;

  try {
    input = await readBoundedJson(request, 65_536, undefined, {
      requireContentType: false,
    });
  } catch (error) {
    if (isMaisterError(error) && error.code === "CONFIG")
      throw new MaisterError("CONFIG", "Invalid settings request");
    throw error;
  }
  const parsed = schema.safeParse(input);

  if (!parsed.success)
    throw new MaisterError("CONFIG", "Invalid settings request");

  return parsed.data;
}

export function parseIsolationPatch(input: unknown): IsolationPatch {
  const parsed = patchSchema.safeParse(input);

  if (!parsed.success) throw invalidSettings();
  const { expectedRevision, value } = parsed.data;

  try {
    return {
      expectedRevision,
      value: value === null ? null : parseIsolationRestriction(value),
    };
  } catch (error) {
    if (error instanceof IsolationPolicyError) throw invalidSettings();
    throw error;
  }
}

export async function readIsolationPatch(
  request: Request,
): Promise<IsolationPatch> {
  assertIsolationMutationOrigin(request);
  try {
    return parseIsolationPatch(await readBoundedJson(request, 32_768));
  } catch (error) {
    if (isMaisterError(error) && error.code === "CONFIG")
      throw invalidSettings();
    throw error;
  }
}

export function isolationState(row: Columns): IsolationState {
  const revision = Number(row.isolationRevision);

  if (!Number.isSafeInteger(revision) || revision < 0)
    throw new MaisterError("CONFIG", "Invalid stored isolation revision");

  return { version: 1, revision, value: row.isolationPolicy };
}

function revisionChanged(): MaisterError {
  return refusal("isolation_settings_revision_changed");
}

function nextColumns(current: bigint, patch: IsolationPatch): Columns {
  if (
    current !== BigInt(patch.expectedRevision) ||
    current >= BigInt(Number.MAX_SAFE_INTEGER)
  )
    throw revisionChanged();
  // Required admission stays disabled until the installed driver and dispatch qualify.
  if (patch.value?.required) throw refusal("isolation_settings_unavailable");

  return { isolationRevision: current + 1n, isolationPolicy: patch.value };
}

async function lockAdministrator(
  tx: ExecutionDbTransaction,
  actorId: string,
): Promise<void> {
  const [actor] = await tx
    .select({ id: users.id })
    .from(users)
    .where(
      and(
        eq(users.id, actorId),
        eq(users.role, "admin"),
        eq(users.accountStatus, "active"),
        eq(users.mustChangePassword, false),
      ),
    )
    .for("share");

  if (!actor)
    throw new MaisterError(
      "UNAUTHORIZED",
      "Current administrator authority is required",
    );
}

export async function writePlatformIsolation(
  tx: ExecutionDbTransaction,
  actorId: string,
  patch: IsolationPatch,
): Promise<IsolationState> {
  await lockAdministrator(tx, actorId);
  await tx
    .insert(platformRuntimeSettings)
    .values({ id: "singleton" })
    .onConflictDoNothing();
  const [current] = await tx
    .select({ revision: platformRuntimeSettings.isolationRevision })
    .from(platformRuntimeSettings)
    .where(eq(platformRuntimeSettings.id, "singleton"))
    .for("update");

  if (!current) throw revisionChanged();
  const [saved] = await tx
    .update(platformRuntimeSettings)
    .set(nextColumns(current.revision, patch))
    .where(
      and(
        eq(platformRuntimeSettings.id, "singleton"),
        eq(platformRuntimeSettings.isolationRevision, current.revision),
      ),
    )
    .returning({
      isolationRevision: platformRuntimeSettings.isolationRevision,
      isolationPolicy: platformRuntimeSettings.isolationPolicy,
    });

  if (!saved) throw revisionChanged();
  await recordIsolationEdit(
    tx,
    {
      scope: "platform",
      ownerId: "singleton",
      actorUserId: actorId,
    },
    saved,
  );

  return isolationState(saved);
}

export async function prepareRunnerIsolationWrite(
  tx: ExecutionDbTransaction,
  actorId: string,
  runnerId: string | null,
  patch: IsolationPatch,
  createRunnerId?: string,
): Promise<Columns> {
  await lockAdministrator(tx, actorId);
  if (runnerId === null) {
    if (patch.expectedRevision !== 0) throw revisionChanged();
    if (!createRunnerId) return nextColumns(0n, patch);
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`maister.isolation.runner:${createRunnerId}`}, 0))`,
    );
    const [floorRow] = await tx
      .select({ minRevision: runnerIsolationRevisionFloors.minRevision })
      .from(runnerIsolationRevisionFloors)
      .where(eq(runnerIsolationRevisionFloors.runnerId, createRunnerId));
    const floor = floorRow?.minRevision ?? 0n;

    return nextColumns(floor, {
      expectedRevision: Number(floor),
      value: patch.value,
    });
  }
  const [current] = await tx
    .select({ revision: platformAcpRunners.isolationRevision })
    .from(platformAcpRunners)
    .where(eq(platformAcpRunners.id, runnerId))
    .for("update");

  if (!current) throw revisionChanged();

  return nextColumns(current.revision, patch);
}

export async function writeProjectIsolation(
  tx: ExecutionDbTransaction,
  projectId: string,
  actorId: string,
  patch: IsolationPatch,
): Promise<IsolationState> {
  // Lock users/membership before projects to match the canonical users -> projects
  // lock order used by prepareRunnerIsolationWrite and prevent deadlocks.
  if (!(await lockProjectWriteGrant(tx, projectId, actorId, ["editSettings"])))
    throw new MaisterError(
      "UNAUTHORIZED",
      "Current project settings authority is required",
    );
  const [project] = await tx
    .select({ revision: projects.isolationRevision })
    .from(projects)
    .where(and(eq(projects.id, projectId), isNull(projects.archivedAt)))
    .for("update");

  if (!project)
    throw new MaisterError(
      "UNAUTHORIZED",
      "Current project settings authority is required",
    );
  const [saved] = await tx
    .update(projects)
    .set(nextColumns(project.revision, patch))
    .where(
      and(
        eq(projects.id, projectId),
        eq(projects.isolationRevision, project.revision),
      ),
    )
    .returning({
      isolationRevision: projects.isolationRevision,
      isolationPolicy: projects.isolationPolicy,
    });

  if (!saved) throw revisionChanged();
  await recordIsolationEdit(
    tx,
    {
      scope: "project",
      ownerId: projectId,
      actorUserId: actorId,
    },
    saved,
  );

  return isolationState(saved);
}

const messages: Partial<Record<MaisterErrorCode, string>> = {
  UNAUTHENTICATED: "Sign in required",
  UNAUTHORIZED: "Settings access denied",
  ACCOUNT_INACTIVE: "Account inactive",
  PASSWORD_CHANGE_REQUIRED: "Password change required",
  CONFIG: "Invalid settings request",
  PRECONDITION: "Settings precondition failed",
  CONFLICT: "Settings conflict",
  EXECUTOR_UNAVAILABLE: "Execution host unavailable",
};

export function isolationSettingsError(error: MaisterError): {
  code: MaisterErrorCode;
  message: string;
  details?: { reason: string };
} {
  const { code, details } = error;
  const reason = details?.reason;

  if (typeof reason === "string" && Object.hasOwn(refusals, reason)) {
    const [expected, message] = refusals[reason as keyof typeof refusals];

    if (code === expected) return { code, message, details: { reason } };
  }

  return { code, message: messages[code] ?? "internal error" };
}

/** Null until validated. Only a body without an isolation edit uses legacy errors. */
export type SettingsSubmission = Readonly<{ isolation?: unknown }> | null;

export function runnerSettingsError(
  error: MaisterError,
  submitted: SettingsSubmission,
): ReturnType<typeof isolationSettingsError> {
  return submitted === null || submitted.isolation !== undefined
    ? isolationSettingsError(error)
    : { code: error.code, message: error.message };
}
