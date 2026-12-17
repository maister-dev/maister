import "server-only";
import type { Db, ExecutionDbTransaction } from "./execution-host/db";
import type { MaisterYamlV2 } from "./config.schema";
import type { ProjectDependencyInput } from "./project-dependencies/types";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { platformAcpRunners, projectMembers, projects } from "./db/schema";
import { MaisterError } from "./errors";
import { projectSlugCandidate } from "./project-slug";
import { syncProjectFlowRolesFromConfig } from "@/lib/assignments/service";
import { upsertCapabilitiesFromConfig } from "@/lib/capabilities/catalog";
import { loadPlatformMcpCapabilitiesFromDb } from "@/lib/mcp/projection";
import { projectSlugSchema } from "@/lib/flow-paths";
import { enqueueProjectDependencies } from "@/lib/project-dependencies/store";
import { DEFAULT_PUBLIC_BRANCH_TEMPLATE } from "@/lib/workbench-git/public-branch-name";

export function deriveSlug(name: string): string {
  const slug = projectSlugCandidate(name);
  const parsed = projectSlugSchema.safeParse(slug);

  if (!parsed.success) {
    throw new MaisterError(
      "CONFIG",
      `cannot derive a valid kebab-case slug from project.name "${name}"`,
    );
  }

  return parsed.data;
}

// Postgres unique_violation (23505) — a concurrent registration of the same
// slug/repo_path that slipped past the read-time collision check (TOCTOU).
// The unique constraint is the real guard; translate it to a clean 409.
export function isUniqueViolation(err: unknown): boolean {
  const e = err as {
    code?: string;
    cause?: { code?: string };
    message?: string;
  };

  if (e?.code === "23505" || e?.cause?.code === "23505") return true;

  return (
    typeof e?.message === "string" &&
    /duplicate key value|unique constraint/i.test(e.message)
  );
}

export async function lockRegistrationDecision(
  tx: Pick<Db, "execute">,
  projectId: string,
): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${projectId}, 0))`,
  );
}

export async function requireRegistrationRunner(
  db: Db,
  defaultRunnerId: string | null,
): Promise<void> {
  if (defaultRunnerId) {
    const runnerRows = await db
      .select({
        id: platformAcpRunners.id,
        enabled: platformAcpRunners.enabled,
        readinessStatus: platformAcpRunners.readinessStatus,
      })
      .from(platformAcpRunners)
      .where(eq(platformAcpRunners.id, defaultRunnerId));
    const runner = runnerRows[0];

    if (!runner) {
      throw new MaisterError(
        "CONFIG",
        `project.default_runner "${defaultRunnerId}" is not configured as a platform runner`,
      );
    }
    if (runner.enabled === false || runner.readinessStatus !== "Ready") {
      throw new MaisterError(
        "CONFIG",
        `project.default_runner "${defaultRunnerId}" is not a ready platform runner`,
      );
    }
  }
}
type RegistrationSource = Pick<
  typeof projects.$inferInsert,
  "provider" | "repoUrl"
> &
  (
    | { sourceKind: "local"; repoPath: string; maisterYamlPath: string | null }
    | {
        sourceKind: "remote";
        repoPath: null;
        maisterYamlPath: null;
        sourceLocatorDigest: string;
        defaultExecutionHostId: null;
        executionHostAutoPlacement: false;
      }
  );
export async function writeRegistration(
  tx: ExecutionDbTransaction,
  input: Readonly<{
    projectId: string;
    adminId: string;
    slug: string;
    taskKey: string;
    config: MaisterYamlV2;
    declarations: ProjectDependencyInput[];
    source: RegistrationSource;
  }>,
): Promise<void> {
  const { projectId, adminId, slug, taskKey, config, declarations, source } =
    input;
  await tx.insert(projects).values({
    id: projectId,
    slug,
    name: config.project.name,
    taskQualificationBaseline: "required",
    taskQualificationOverride: config.project.task_qualification ?? null,
    ...source,
    mainBranch: config.project.main_branch,
    branchPrefix: config.project.branch_prefix,
    // ADR-181 D6: same SET/CLEAR symmetry — an absent key is the default,
    // written explicitly so the row never depends on the column DEFAULT.
    publicBranchTemplate:
      config.project.public_branch_template ?? DEFAULT_PUBLIC_BRANCH_TEMPLATE,
    // M18 (§3.4) SET/CLEAR symmetry: a present promotion.mode materializes
    // to projects.promotion_mode; an absent one resets to NULL (default)
    // in the same write — the launch resolver folds the local_merge default.
    promotionMode: config.project.promotion?.mode ?? null,
    defaultRunnerId: config.project.default_runner ?? null,
    taskKey,
  });

  await syncProjectFlowRolesFromConfig({
    projectId,
    roles: config.flow_roles ?? [],
    db: tx,
  });

  await tx.insert(projectMembers).values({
    id: randomUUID(),
    projectId,
    userId: adminId,
    role: "owner",
  });

  await upsertCapabilitiesFromConfig({
    projectId,
    config: config.capabilities,
    platformMcps: await loadPlatformMcpCapabilitiesFromDb(tx),
    db: tx,
  });
  await enqueueProjectDependencies(tx, {
    projectId,
    actorUserId: adminId,
    declarations,
  });
}
