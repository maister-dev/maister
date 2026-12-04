import type { ContextMountSnapshot } from "@/lib/context-mounts/types";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";

import * as fullSchema from "@/lib/db/schema";

// Minimal rows for execution-host tests: one project, one run, one registered
// local host, optionally a workspace / local package. Kept deliberately narrow
// — assignment/command tests must not depend on the flow/task seed chain.
// FIXME(any): drizzle duplicate peer copies — same cast as graph-run-seed.ts.
const schema = fullSchema as unknown as Record<string, any>;

export type SeededProject = { id: string; slug: string; repoPath: string };

export async function seedProjectRow(
  db: NodePgDatabase,
  input: {
    id?: string;
    slug?: string;
    name?: string;
    repoPath?: string;
    taskKey?: string;
  } = {},
): Promise<SeededProject> {
  const projectId = input.id ?? randomUUID();
  const short = projectId.replace(/-/g, "").slice(0, 8);
  const slug = input.slug ?? `eh-${short}`;
  const name = input.name ?? `EH ${short}`;
  const repoPath = input.repoPath ?? `/tmp/eh-${short}`;
  const taskKey = input.taskKey ?? `E${short.slice(0, 5).toUpperCase()}`;

  // Raw, naming only these columns: migration-replay suites seed a schema that
  // predates later `projects` columns, and a drizzle insert emits every column
  // (a defaulted one as DEFAULT) — which does not exist yet there.
  await db.execute(sql`
    INSERT INTO "projects" ("id", "slug", "name", "repo_path", "maister_yaml_path", "task_key")
    VALUES (${projectId}, ${slug}, ${name}, ${repoPath}, '/tmp/m.yaml', ${taskKey})
  `);

  return { id: projectId, slug, repoPath };
}

export async function seedProject(
  db: NodePgDatabase,
  input: { repoPath?: string; slug?: string } = {},
): Promise<string> {
  return (await seedProjectRow(db, input)).id;
}

export async function seedRun(
  db: Pick<NodePgDatabase, "execute">,
  input: {
    projectId: string;
    id?: string;
    status?: string;
    runKind?: "flow" | "scratch" | "agent";
    createdByUserId?: string;
    agentWorkspace?: "none" | "repo_read" | "worktree";
    localPackageId?: string;
    contextMounts?: ContextMountSnapshot[];
    rootRunId?: string;
    workspaceMode?: "own" | "shared";
    executionDataPlaneMode?: "canonical_events_v1";
  } = { projectId: "" },
): Promise<string> {
  const runId = input.id ?? randomUUID();

  // RAW SQL, naming only the columns this helper actually sets.
  //
  // A Drizzle insert emits the table's WHOLE column list, so seeding through
  // the schema binds every caller to the CURRENT shape of `runs`. Ten-plus
  // suites replay a PARTIAL migration point (`startMainPostgresTestDbUpTo`)
  // and then call this helper — against those databases the current shape does
  // not exist yet, and the insert fails with `column "…" of relation "runs"
  // does not exist`. Adding `crash_recover_next_retry_at` / `_attempts` in
  // migration 0171 is what surfaced it; the next column on `runs` would do the
  // same. Naming the columns makes this helper depend on the columns it uses
  // rather than on every column the schema happens to declare.
  if (input.createdByUserId !== undefined) {
    await db.execute(sql`
      INSERT INTO runs (
        id, project_id, run_kind, status, flow_version, flow_revision,
        created_by_user_id, agent_workspace, local_package_id, context_mounts,
        root_run_id, workspace_mode, execution_data_plane_mode
      ) VALUES (
        ${runId},
        ${input.projectId || null},
        ${input.runKind ?? "scratch"},
        ${input.status ?? "Running"},
        'scratch',
        'manual',
        ${input.createdByUserId},
        ${input.agentWorkspace ?? null},
        ${input.localPackageId ?? null},
        ${input.contextMounts ? JSON.stringify(input.contextMounts) : null}::jsonb,
        ${input.rootRunId ?? null},
        ${input.workspaceMode ?? null},
        ${input.executionDataPlaneMode ?? "canonical_events_v1"}
      )
    `);
  } else {
    await db.execute(sql`
      INSERT INTO runs (
        id, project_id, run_kind, status, flow_version, flow_revision,
        agent_workspace, local_package_id, context_mounts, root_run_id,
        workspace_mode, execution_data_plane_mode
      ) VALUES (
        ${runId},
        ${input.projectId || null},
        ${input.runKind ?? "scratch"},
        ${input.status ?? "Running"},
        'scratch',
        'manual',
        ${input.agentWorkspace ?? null},
        ${input.localPackageId ?? null},
        ${input.contextMounts ? JSON.stringify(input.contextMounts) : null}::jsonb,
        ${input.rootRunId ?? null},
        ${input.workspaceMode ?? null},
        ${input.executionDataPlaneMode ?? "canonical_events_v1"}
      )
    `);
  }

  return runId;
}

export async function seedScratchRun(
  db: NodePgDatabase,
  input: {
    projectId: string;
    createdByUserId: string;
    runId?: string;
    visibility?: "private" | "project";
    linkedTaskId?: string | null;
    status?: string;
    dialogStatus?:
      | "Starting"
      | "WaitingForUser"
      | "Running"
      | "NeedsInput"
      | "Review"
      | "Crashed"
      | "Done"
      | "Abandoned";
    name?: string | null;
    initialPrompt?: string;
    repoPath?: string;
    worktreePath?: string;
  },
): Promise<{ runId: string; workspaceId: string | null }> {
  const runId = await seedRun(db, {
    id: input.runId,
    projectId: input.projectId,
    runKind: "scratch",
    status: input.status ?? "Running",
    createdByUserId: input.createdByUserId,
  });

  await db.insert(schema.scratchRuns).values({
    runId,
    projectId: input.projectId,
    name: input.name ?? null,
    initialPrompt: input.initialPrompt ?? "seed scratch prompt",
    baseBranch: "main",
    baseCommit: "abc1234",
    dialogStatus: input.dialogStatus ?? "WaitingForUser",
    createdByUserId: input.createdByUserId,
    visibility: input.visibility ?? "private",
    linkedTaskId: input.linkedTaskId ?? null,
  });

  let workspaceId: string | null = null;

  if (input.repoPath || input.worktreePath) {
    workspaceId = await seedWorkspace(db, {
      runId,
      projectId: input.projectId,
      parentRepoPath: input.repoPath ?? `/tmp/repo-${runId.slice(0, 8)}`,
      worktreePath: input.worktreePath ?? `/tmp/wt-${runId.slice(0, 8)}`,
    });
  }

  return { runId, workspaceId };
}

export async function seedWorkspace(
  db: NodePgDatabase,
  input: {
    runId: string;
    projectId: string;
    worktreePath: string;
    parentRepoPath: string;
    branch?: string;
    baseCommit?: string;
  },
): Promise<string> {
  const id = randomUUID();

  await db.insert(schema.workspaces).values({
    id,
    runId: input.runId,
    projectId: input.projectId,
    branch: input.branch ?? `maister/eh-${id.slice(0, 8)}`,
    worktreePath: input.worktreePath,
    parentRepoPath: input.parentRepoPath,
    baseCommit: input.baseCommit,
  });

  return id;
}

export async function seedLocalPackage(
  db: NodePgDatabase,
  input: { workingDir: string; name?: string; slug?: string },
): Promise<string> {
  const id = randomUUID();
  const short = id.replace(/-/g, "").slice(0, 8);

  await db.insert(schema.localPackages).values({
    id,
    name: input.name ?? `eh-pkg-${short}`,
    slug: input.slug ?? `eh-pkg-${short}`,
    workingDir: input.workingDir,
    status: "active",
  });

  return id;
}

export async function seedLocalHost(
  db: NodePgDatabase,
  input: { hostKey?: string; bootId?: string } = {},
): Promise<{ id: string; hostKey: string }> {
  const id = randomUUID();
  const hostKey = input.hostKey ?? `eh_${randomUUID().replace(/-/g, "")}`;

  await db.insert(schema.executionHosts).values({
    id,
    hostKey,
    kind: "local_direct",
    displayName: "test local host",
    transport: { kind: "local_direct" },
    capabilities: {
      protocolVersion: 1,
      supervisorVersion: "test",
      adapters: [],
    },
    readiness: "ready",
    lastBootId: input.bootId ?? randomUUID(),
    lastSeenAt: new Date(),
  });

  return { id, hostKey };
}
