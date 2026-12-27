import type { Db } from "@/lib/execution-host/db";

import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { eq } from "drizzle-orm";

import { flowRevisions, flows } from "@/lib/db/schema";
import { manifestDigest } from "@/lib/flows/digest";
import { parseExecutableStoredFlowManifest } from "@/lib/flows/manifest-parser";

export async function installOfflineFlow(
  db: Db,
  root: string,
  flowId: string,
): Promise<string> {
  const manifest = parseExecutableStoredFlowManifest(
    {
      schemaVersion: 1,
      name: "Offline enrolled admission fixture",
      compat: { engine_min: "3.18.0" },
      sessions: {
        default: {
          runner: {
            capability_agent: "codex",
            permission_policy: "default",
          },
        },
      },
      ambient_memory_enabled: false,
      nodes: [
        {
          id: "edit",
          type: "ai_coding",
          session: "default",
          action: { prompt: "Edit the assigned checkout" },
          settings: { workspaceAccess: "write", mcps: [] },
          transitions: { success: "done" },
        },
      ],
    },
    {
      code: "CONFIG",
      surface: "launch-service",
      manifestLabel: "offline enrolled admission fixture",
    },
  );
  const [flow] = await db.select().from(flows).where(eq(flows.id, flowId));

  if (!flow?.enabledRevisionId) throw new Error("Missing pinned Flow fixture");
  const flowRevisionId = flow.enabledRevisionId;

  await writeFile(join(root, "flow", "README.md"), "Reviewed offline flow\n");
  await db
    .update(flowRevisions)
    .set({
      manifest,
      manifestDigest: manifestDigest(manifest),
      resolvedRevision: "1".repeat(40),
    })
    .where(eq(flowRevisions.id, flowRevisionId));
  await db.update(flows).set({ manifest }).where(eq(flows.id, flowId));

  return flowRevisionId;
}
