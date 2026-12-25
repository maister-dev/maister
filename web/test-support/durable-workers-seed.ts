import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import bcrypt from "bcryptjs";
import { sql } from "drizzle-orm";

import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import * as schema from "@/lib/db/schema";
import { initRepo } from "@/test-support/git-fixture";

// The relational spine the durable-worker production-boot suites launch over.
// Both suites drive the REAL web through HTTP, so everything here stops at the
// row level: no run is inserted by hand for the flow and scratch domains —
// authenticated launch intents and `POST /api/scratch-runs` create them, which is what
// makes the evidence belong to the production launch path.
//
// The agent domain is the exception: its run row carries a result contract the
// launch route resolves from the package, so the seed writes the package and
// the catalog row and the route still creates the run.

export const WORKER_ADMIN = {
  email: "durable-workers-admin@maister.local",
  password: "DurableWorkers!pass1",
};

export type FixtureTerminal =
  | { terminalDelayMs: number; terminalBarrier?: never }
  | { terminalBarrier: string; terminalDelayMs?: never };

export type FixturePromptSpec = FixtureTerminal & {
  text?: string;
  bytes?: number;
};

/** A real ACP output turn with either pacing or an explicitly released terminal. */
export function fixturePrompt(spec: FixturePromptSpec): string {
  return `fixture-output:${JSON.stringify({
    bytes: spec.bytes ?? 0,
    chunkSize: 400_000,
    text: spec.text ?? "",
    ...(spec.terminalBarrier === undefined
      ? { terminalDelayMs: spec.terminalDelayMs }
      : { terminalBarrier: spec.terminalBarrier }),
  })}`;
}

export async function seedAdmin(db: NodePgDatabase): Promise<string> {
  const userId = randomUUID();
  const passwordHash = await bcrypt.hash(WORKER_ADMIN.password, 10);

  // The same login fixture also runs against the predecessor's exact schema.
  await db.execute(sql`INSERT INTO users (id, email, name, password_hash, role, account_status, must_change_password)
    VALUES (${userId}, ${WORKER_ADMIN.email}, 'Durable workers admin', ${passwordHash}, 'admin', 'active', false)`);

  return userId;
}

export const WORKER_MEMBER = {
  email: "durable-workers-member@maister.local",
  password: "DurableWorkers!pass2",
};

export async function seedMember(db: NodePgDatabase): Promise<string> {
  const userId = randomUUID();

  await db.insert(schema.users).values({
    id: userId,
    email: WORKER_MEMBER.email,
    name: "Durable workers member",
    passwordHash: await bcrypt.hash(WORKER_MEMBER.password, 10),
    role: "member",
    accountStatus: "active",
    mustChangePassword: false,
  });

  return userId;
}

export async function seedPlatformRunner(
  db: NodePgDatabase,
  options: { makeDefault?: boolean } = {},
): Promise<string> {
  const runnerId = randomUUID();

  await db
    .insert(schema.platformAcpRunners)
    .values(testPlatformRunnerRow(runnerId, "claude"));
  if (options.makeDefault !== false) {
    await db
      .insert(schema.platformRuntimeSettings)
      .values({ id: "singleton", defaultRunnerId: runnerId })
      .onConflictDoUpdate({
        target: schema.platformRuntimeSettings.id,
        set: { defaultRunnerId: runnerId },
      });
  }

  return runnerId;
}

export type SeededProject = {
  projectId: string;
  slug: string;
  repoPath: string;
};

export async function seedProjectRepo(
  db: NodePgDatabase,
  root: string,
): Promise<SeededProject> {
  const projectId = randomUUID();
  const slug = `dw-${projectId.slice(0, 8)}`;
  const repoPath = await initRepo(path.join(root, `repo-${slug}`));

  await db.insert(schema.projects).values({
    id: projectId,
    slug,
    name: "Durable workers project",
    taskKey: `DW${projectId.replaceAll("-", "").slice(0, 6)}`.toUpperCase(),
    repoPath,
    maisterYamlPath: path.join(repoPath, "maister.yaml"),
  });

  return { projectId, slug, repoPath };
}

/**
 * A package-shipped manual agent whose markdown body is the fixture prompt,
 * attached to the project — enough for
 * `POST /api/projects/{slug}/agents/{agentId}/launch`.
 */
export async function seedAgentDefinition(
  db: NodePgDatabase,
  input: FixtureTerminal & {
    projectId: string;
    installedPath: string;
    platformMcp?: boolean;
  },
): Promise<{ agentId: string; packageName: string }> {
  const packageId = randomUUID();
  const packageName = `dw-pkg-${packageId.slice(0, 8)}`;
  const agentId = `${packageName}:researcher`;
  const sourcePath = path.join(
    input.installedPath,
    "maister-agents",
    "researcher.md",
  );
  const prompt = fixturePrompt({
    ...input,
    text: '\n```json maister:output\n{"summary":"durable worker answer"}\n```',
  });

  await mkdir(path.dirname(sourcePath), { recursive: true });
  await writeFile(
    sourcePath,
    [
      "---",
      "name: Researcher",
      "description: durable worker fixture",
      "workspace: none",
      "mode: session",
      `platform_mcp: ${input.platformMcp ?? false}`,
      "triggers:",
      "  - manual",
      "risk_tier: read_only",
      "---",
      prompt,
      "",
    ].join("\n"),
  );
  await db.insert(schema.packageInstalls).values({
    id: packageId,
    sourceUrl: `github.com/fixture/${packageName}`,
    name: packageName,
    versionLabel: "v1.0.0",
    resolvedRevision: "rev-1",
    manifest: {},
    manifestDigest: `digest-${packageName}`,
    installedPath: input.installedPath,
    packageStatus: "Installed",
    trustStatus: "trusted",
  });
  await db.insert(schema.projectPackageAttachments).values({
    id: randomUUID(),
    projectId: input.projectId,
    packageInstallId: packageId,
    packageName,
  });
  await db.insert(schema.agents).values({
    id: agentId,
    packageName,
    versionLabel: "v1.0.0",
    origin: "git",
    name: "Researcher",
    description: "durable worker fixture",
    workspace: "none",
    mode: "session",
    triggers: ["manual"],
    riskTier: "read_only",
    sourcePath,
    enabled: true,
  });
  await db
    .insert(schema.agentProjectLinks)
    .values({ id: randomUUID(), projectId: input.projectId, agentId });

  return { agentId, packageName };
}
