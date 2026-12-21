import "server-only";

import type { ExecutionDbTransaction } from "@/lib/execution-host/db";

import { and, eq, isNull } from "drizzle-orm";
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
  users,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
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

function invalidSettings(): MaisterError {
  return new MaisterError("CONFIG", "Invalid execution isolation settings", {
    details: { reason: "isolation_settings_invalid" },
  });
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
  return new MaisterError(
    "CONFLICT",
    "Execution isolation settings have changed",
    {
      details: { reason: "isolation_settings_revision_changed" },
    },
  );
}

function nextColumns(current: bigint, patch: IsolationPatch): Columns {
  if (
    current !== BigInt(patch.expectedRevision) ||
    current >= BigInt(Number.MAX_SAFE_INTEGER)
  )
    throw revisionChanged();
  // Required admission stays disabled until the installed driver and dispatch qualify.
  if (patch.value?.required)
    throw new MaisterError("CONFLICT", "Required isolation is unavailable", {
      details: { reason: "isolation_settings_unavailable" },
    });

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
  const expected = BigInt(patch.expectedRevision);

  if (expected === 0n)
    await tx
      .insert(platformRuntimeSettings)
      .values({ id: "singleton" })
      .onConflictDoNothing();
  const [saved] = await tx
    .update(platformRuntimeSettings)
    .set(nextColumns(expected, patch))
    .where(
      and(
        eq(platformRuntimeSettings.id, "singleton"),
        eq(platformRuntimeSettings.isolationRevision, expected),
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
): Promise<Columns> {
  await lockAdministrator(tx, actorId);
  if (runnerId === null) return nextColumns(0n, patch);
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
  const [project] = await tx
    .select({ revision: projects.isolationRevision })
    .from(projects)
    .where(and(eq(projects.id, projectId), isNull(projects.archivedAt)))
    .for("update");

  if (
    !project ||
    !(await lockProjectWriteGrant(tx, projectId, actorId, ["editSettings"]))
  )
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

export function isolationSettingsErrorDetails(error: MaisterError): {
  details?: { reason: string };
} {
  const reason = error.details?.reason;

  return reason === "isolation_settings_invalid" ||
    reason === "isolation_settings_revision_changed" ||
    reason === "isolation_settings_unavailable"
    ? { details: { reason } }
    : {};
}
