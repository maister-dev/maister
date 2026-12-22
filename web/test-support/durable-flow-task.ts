import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { FlowYamlV1 } from "@/lib/config.schema";
import type { FixtureTerminal } from "./durable-workers-seed";

import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { fixturePrompt } from "./durable-workers-seed";

import { flows, flowRevisions } from "@/lib/db/schema";
import { createTask } from "@/lib/services/tasks";

/**
 * A one-node `ai_coding` flow plus a Backlog task, ready for an explicit launch.
 * The node's prompt is the fixture spec verbatim, so the adapter's terminal
 * response is the thing the kill window straddles.
 */
export async function seedFlowTask(
  db: NodePgDatabase,
  input: FixtureTerminal & {
    projectId: string;
    installedPath: string;
    manifest?: FlowYamlV1;
  },
): Promise<{ flowId: string; taskId: string; flowRevisionId: string }> {
  const flowId = randomUUID();
  const flowRevisionId = randomUUID();
  const flowRefId = `dw-${flowId.slice(0, 8)}`;
  const manifest = input.manifest ?? {
    schemaVersion: 1,
    name: "durable-workers",
    compat: { engine_min: "1.1.0" },
    nodes: [
      {
        id: "work",
        type: "ai_coding",
        action: {
          prompt: fixturePrompt({
            ...input,
            text: "\nwork node answered\n",
          }),
        },
        transitions: { success: "done" },
      },
    ],
  };
  const installedPath = path.join(
    input.installedPath,
    "flow-assets",
    flowRefId,
  );

  await mkdir(installedPath, { recursive: true });
  await writeFile(
    path.join(installedPath, "flow.yaml"),
    JSON.stringify(manifest),
  );

  await db.insert(flowRevisions).values({
    id: flowRevisionId,
    flowRefId,
    source: `github.com/fixture/${flowRefId}`,
    versionLabel: "v1.0.0",
    resolvedRevision: randomUUID().replace(/-/g, ""),
    manifestDigest: `digest-${flowRefId}`,
    manifest,
    schemaVersion: 1,
    installedPath,
    setupStatus: "not_required",
    packageStatus: "Installed",
    execTrust: "trusted",
  });
  await db.insert(flows).values({
    id: flowId,
    projectId: input.projectId,
    flowRefId,
    source: `github.com/fixture/${flowRefId}`,
    version: "v1.0.0",
    installedPath,
    manifest,
    schemaVersion: 1,
    enablementState: "Enabled",
    trustStatus: "trusted",
    enabledRevisionId: flowRevisionId,
  });
  const { taskId } = await createTask(
    {
      flowId,
      title: "Durable worker flow task",
      prompt: "drive the work node",
    },
    { projectId: input.projectId },
    db,
  );

  return { flowId, taskId, flowRevisionId };
}
