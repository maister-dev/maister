import type { FlowYamlV1 } from "@/lib/config.schema";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { randomUUID } from "node:crypto";

import { activePrincipal } from "./active-principal";

import {
  testPlatformRunnerRow,
  testRunnerSnapshot,
} from "@/lib/__tests__/runner-fixtures";
import * as schema from "@/lib/db/schema";
import { createTask } from "@/lib/services/tasks";

const manifest = {
  schemaVersion: 1,
  name: "Test Flow",
  compat: { engine_min: "1.1.0" },
  nodes: [
    {
      id: "run",
      type: "cli",
      action: { command: "true" },
      transitions: { success: "done" },
    },
  ],
} satisfies FlowYamlV1;

export async function createPortfolioUser(
  db: NodePgDatabase,
  email: string,
  role: "admin" | "member",
): Promise<string> {
  const id = randomUUID();

  await db.insert(schema.users).values(
    activePrincipal({
      id,
      name: `${role === "admin" ? "Admin" : "User"} ${email}`,
      email,
      role,
    }),
  );

  return id;
}

export async function createPortfolioProject(
  db: NodePgDatabase,
  name: string,
): Promise<string> {
  const id = randomUUID();
  const slug = `proj-${id.slice(0, 8)}`;
  const repoPath = `/repos/${slug}`;

  await db.insert(schema.projects).values({
    taskKey: `T${id.slice(0, 8)}`.toUpperCase(),
    id,
    slug,
    name,
    repoPath,
    maisterYamlPath: `${repoPath}/maister.yaml`,
  });

  return id;
}

// These projections read the installed Flow identity. No host executes its assets.
export async function createPortfolioFlow(
  db: NodePgDatabase,
  projectId: string,
): Promise<string> {
  const id = randomUUID();

  await db.insert(schema.flows).values({
    id,
    projectId,
    flowRefId: `flow-${id.slice(0, 8)}`,
    source: "github.com/x/y",
    version: "v1.0.0",
    revision: "abc123",
    installedPath: `/tmp/flows/${id}`,
    manifest,
    schemaVersion: manifest.schemaVersion,
  });

  return id;
}

export async function createPortfolioTask(
  db: NodePgDatabase,
  projectId: string,
  flowId: string,
  title: string,
): Promise<string> {
  const { taskId } = await createTask(
    { title, prompt: `Prompt for ${title}`, flowId },
    { projectId },
    db,
  );

  return taskId;
}

export async function createPortfolioRunner(
  db: NodePgDatabase,
): Promise<string> {
  const id = randomUUID();

  await db
    .insert(schema.platformAcpRunners)
    .values(testPlatformRunnerRow(id, "claude"));

  return id;
}

export function portfolioSession(
  id: string,
  runId: string,
  runnerId: string,
): typeof schema.runSessions.$inferInsert {
  return {
    id,
    runId,
    sessionName: "default",
    runnerId,
    capabilityAgent: "claude",
    runnerSnapshot: testRunnerSnapshot(runnerId, "claude"),
  };
}
