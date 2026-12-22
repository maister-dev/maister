import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { IsolationPolicyRestriction } from "../../../runtime/isolation-access-policy";

import { asc, eq, inArray, sql, type SQL } from "drizzle-orm";

import { getDb } from "@/lib/db/client";
import {
  platformAcpRunners,
  platformRuntimeSettings,
  projects,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";

type IsolationSetting = Readonly<{
  revision: number;
  policy: IsolationPolicyRestriction | null;
}>;

type IdentifiedIsolationSetting = IsolationSetting & Readonly<{ id: string }>;

export type LoadedRunnerIsolationSettings = Readonly<{
  admissionState: "prepare" | "active" | "drain";
  platform: IsolationSetting;
  project: IdentifiedIsolationSetting | null;
  runners: ReadonlyMap<string, IdentifiedIsolationSetting>;
}>;

type Reader = Pick<Db, "select">;
type Selection = Readonly<{
  projectId: string | null;
  runnerIds: readonly string[];
}>;
type SettingsRow = Readonly<{
  revision: bigint;
  policy: IsolationPolicyRestriction | null;
}>;
type ScopedRow = SettingsRow & Readonly<{ id: string }>;
type PlatformRow = SettingsRow &
  Readonly<{ admissionState: LoadedRunnerIsolationSettings["admissionState"] }>;

function projectQuery(db: Reader, projectId: string) {
  return db
    .select({
      id: projects.id,
      revision: projects.isolationRevision,
      policy: projects.isolationPolicy,
    })
    .from(projects)
    .where(eq(projects.id, projectId));
}

function runnerQuery(db: Reader, runnerIds: readonly string[]) {
  return db
    .select({
      id: platformAcpRunners.id,
      revision: platformAcpRunners.isolationRevision,
      policy: platformAcpRunners.isolationPolicy,
    })
    .from(platformAcpRunners)
    .where(inArray(platformAcpRunners.id, runnerIds))
    .orderBy(asc(platformAcpRunners.id));
}

function setting(row: SettingsRow): IsolationSetting {
  const revision = Number(row.revision);

  if (revision < 0 || !Number.isSafeInteger(revision)) {
    throw new MaisterError(
      "CONFIG",
      "Execution isolation settings contain an invalid revision",
    );
  }

  return { revision, policy: row.policy };
}

/** Supply the owning transaction to hold the platform, project and runner read locks through capture. */
export async function loadRunnerIsolationSettings(
  input: Selection,
  db: Reader = getDb(),
): Promise<LoadedRunnerIsolationSettings> {
  const [platform] = await db
    .select({
      revision: sql`settings.isolation_revision`.mapWith(
        platformRuntimeSettings.isolationRevision,
      ),
      policy: sql`settings.isolation_policy`.mapWith(
        platformRuntimeSettings.isolationPolicy,
      ),
      admissionState: sql`settings.isolation_admission_state`.mapWith(
        platformRuntimeSettings.isolationAdmissionState,
      ),
    })
    .from(sql`public.isolation_platform_settings() AS settings`);

  if (!platform) {
    throw new MaisterError(
      "CONFIG",
      "Platform execution isolation settings are unavailable",
    );
  }

  const [project] =
    input.projectId === null
      ? []
      : await projectQuery(db, input.projectId).for("share");
  const runners =
    input.runnerIds.length === 0
      ? []
      : await runnerQuery(db, input.runnerIds).for("share");

  return settingsView(input, platform, project, runners);
}

/** Executable probes without a qualified driver are refused whenever their owner requires isolation. */
export async function probeRequiresIsolation(input: Selection, db: Reader): Promise<boolean> {
  const { platform, project, runners } = await loadRunnerIsolationSettings(input, db);

  return Boolean(platform.policy?.required || project?.policy?.required ||
    [...runners.values()].some(({ policy }) => policy?.required));
}

/** Filter queue candidates before LIMIT. Dispatch still rechecks the current policy. */
export function probeIsolationNotRequired(...policies: SQL[]): SQL {
  const platformPolicy = sql`(SELECT isolation_policy FROM platform_runtime_settings WHERE id = 'singleton')`;
  return sql.join([platformPolicy, ...policies].map((policy) =>
    sql`(${policy}->'required') IS DISTINCT FROM 'true'::jsonb`), sql` AND `);
}

/** Preview callers can supply their existing repeatable-read, read-only transaction. */
export async function readRunnerIsolationSettings(
  input: Selection,
  db: Reader = getDb(),
): Promise<LoadedRunnerIsolationSettings> {
  const [platform] = await db
    .select({
      revision: platformRuntimeSettings.isolationRevision,
      policy: platformRuntimeSettings.isolationPolicy,
      admissionState: platformRuntimeSettings.isolationAdmissionState,
    })
    .from(platformRuntimeSettings)
    .where(eq(platformRuntimeSettings.id, "singleton"));
  const [project] =
    input.projectId === null ? [] : await projectQuery(db, input.projectId);
  const runners =
    input.runnerIds.length === 0 ? [] : await runnerQuery(db, input.runnerIds);

  return settingsView(input, platform, project, runners);
}

function settingsView(
  input: Selection,
  platform: PlatformRow | undefined,
  project: ScopedRow | undefined,
  runners: readonly ScopedRow[],
): LoadedRunnerIsolationSettings {
  if (input.projectId !== null && !project) {
    throw new MaisterError(
      "PRECONDITION",
      "Project execution isolation settings are unavailable",
      {
        details: { reason: "launch_isolation_unavailable" },
      },
    );
  }

  return {
    admissionState: platform?.admissionState ?? "prepare",
    platform: platform ? setting(platform) : { revision: 0, policy: null },
    project: project ? { id: project.id, ...setting(project) } : null,
    runners: new Map(
      runners.map((row) => [row.id, { id: row.id, ...setting(row) }]),
    ),
  };
}
