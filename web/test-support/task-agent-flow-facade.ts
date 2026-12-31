import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { StartedPostgresTestDb } from "@/test-support/pg-container";

import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { and, eq, sql } from "drizzle-orm";

import { packageFlowAlias } from "../../runtime/package-names";
import {
  flows,
  flowRevisions,
  packageInstalls,
  projectPackageAttachments,
  agents,
  agentProjectLinks,
} from "@/lib/db/schema";

/** A real package-pinned cron/manual facade over an already configured immutable Flow revision. */
export async function seedTaskAgentFlowFacadeFixture(
  database: StartedPostgresTestDb,
  input: Readonly<{ root: string; projectId: string; flowId: string; triggers?: typeof agents.$inferSelect["triggers"] }>,
): Promise<
  Readonly<{
    agentId: string;
    packageInstallId: string;
    installedPath: string;
    attachFlow: () => Promise<void>;
  }>
> {
  const [flow] = await database.db
    .select()
    .from(flows)
    .where(
      and(eq(flows.id, input.flowId), eq(flows.projectId, input.projectId)),
    );
  const [revision] = flow?.enabledRevisionId
    ? await database.db
        .select()
        .from(flowRevisions)
        .where(eq(flowRevisions.id, flow.enabledRevisionId))
    : [];

  if (!flow || !revision?.resolvedRevision)
    throw new Error(
      "Facade fixture requires its actual enabled immutable Flow revision",
    );
  const packageName = `fixture-facade-${randomUUID()}`;
  const installedPath = path.join(input.root, packageName);
  const sourcePath = path.join(installedPath, "maister-agents", "facade.md");
  const packageInstallId = randomUUID();
  const member = { id: flow.flowRefId, path: `flows/${flow.flowRefId}` };
  const agentId = `${packageName}:facade`;
  const triggers = input.triggers ?? ["manual", "cron"];

  await mkdir(path.dirname(sourcePath), { recursive: true });
  await writeFile(
    sourcePath,
    `---\nname: Scheduled facade\ndescription: frozen scheduled Flow request\nkind: code_delivery\nworkspace: worktree\nmode: session\ntriggers: [${triggers.join(", ")}]\nrisk_tier: read_only\nflow: ${flow.flowRefId}\n---\nFollow the exact task and the recorded scheduled request.\n`,
  );
  await database.db.insert(packageInstalls).values({
    id: packageInstallId,
    sourceUrl: "local",
    name: packageName,
    versionLabel: "fixture-v1",
    resolvedRevision: revision.resolvedRevision,
    manifest: {
      spec: { schemaVersion: 1, name: packageName, flows: [member] },
      inventory: { skills: [], agents: [], platformAgents: ["facade"] },
    },
    manifestDigest: "fixture",
    installedPath,
    packageStatus: "Installed",
    trustStatus: "trusted",
  });
  await database.db.insert(projectPackageAttachments).values({
    id: randomUUID(),
    projectId: input.projectId,
    packageInstallId,
    packageName,
  });
  await database.db.insert(agents).values({
    id: agentId,
    packageName,
    versionLabel: "fixture-v1",
    origin: "authored",
    name: "Scheduled facade",
    description: "frozen scheduled Flow request",
    workspace: "worktree",
    mode: "session",
    triggers,
    riskTier: "read_only",
    sourcePath,
    enabled: true,
  });
  await database.db
    .insert(agentProjectLinks)
    .values({ id: randomUUID(), agentId, projectId: input.projectId });

  // Role-only callers can share a standalone Flow. Only its driving agent owns it.
  const attachFlow = () => attachFixtureFlowMember(database.db, {
    packageName, installedPath, member, packageInstallId, revisionId: revision.id, flowId: flow.id,
  });

  return { agentId, packageInstallId, installedPath, attachFlow };
}

export async function attachFixtureFlowMember(
  db: NodePgDatabase,
  { packageName, installedPath, member, packageInstallId, revisionId, flowId }: Readonly<{
    packageName: string;
    installedPath: string;
    member: { id: string; path: string };
    packageInstallId: string;
    revisionId: string;
    flowId: string;
  }>,
): Promise<void> {
  // A qualified alias resolves through the package member's manifest name.
  const identity = {
    flowRefId: packageFlowAlias(packageName, member.id),
    source: path.join(installedPath, member.path),
    manifest: sql`jsonb_set(manifest, '{name}', to_jsonb(${member.id}::text))`,
  };

  await db.transaction(async (tx) => {
    await tx
      .update(flowRevisions)
      .set(identity)
      .where(eq(flowRevisions.id, revisionId));
    await tx
      .update(flows)
      .set({ ...identity, packageInstallId })
      .where(eq(flows.id, flowId));
  });
}
