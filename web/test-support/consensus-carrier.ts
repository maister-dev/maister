import type { StartedPostgresTestDb } from "./pg-container";
import { capabilityAgentSchema, type FlowYamlV1 } from "@/lib/config.schema";
import type { Db } from "@/lib/execution-host/db";
import { randomUUID } from "node:crypto";
import { loadAddressedRunnerCatalog } from "@/lib/acp-runners/catalog";
import { inspectConsensusRunners } from "@/lib/acp-runners/consensus-preflight";
import { resolveConsensusAgentSlots } from "@/lib/flows/graph/consensus/agent-slots";
import { eq } from "drizzle-orm";
import { installConsensusWriter } from "./consensus-draft";
import {
  platformRuntimeSettings,
  projects,
  tasks,
  runs,
  runSessions,
} from "@/lib/db/schema";
import { loadTaskSemanticInput } from "@/lib/tasks/launch-input";
import { loadTaskQualificationInput } from "@/lib/tasks/qualification";
import { agentTargetMetadataToken } from "@/lib/tasks/launch-agent-resolution";
import { retryDigest } from "@/lib/agents/retry-guards";

export async function insertConsensusCarrier(
  testDb: StartedPostgresTestDb,
  root: string,
  runnerId: string,
  manifest: FlowYamlV1,
  run: typeof runs.$inferInsert,
): Promise<void> {
  if (!run.projectId || !run.taskId) throw new Error("Missing graph identity");
  const db: Db = testDb.db;
  const agentId = "consensus-fixture:writer";
  const defaultRunnerId = runnerId;
  await db
    .insert(platformRuntimeSettings)
    .values({ id: "singleton", defaultRunnerId })
    .onConflictDoUpdate({
      target: platformRuntimeSettings.id,
      set: { defaultRunnerId },
    });
  await installConsensusWriter(testDb, root, {
    projectId: run.projectId,
    runnerId,
  });
  const [project] = await db
    .select()
    .from(projects)
    .where(eq(projects.id, run.projectId));
  await db
    .update(tasks)
    .set({ agentId, attemptNumber: 1 })
    .where(eq(tasks.id, run.taskId));
  const { snapshot } = await loadTaskSemanticInput(
    db,
    run.projectId,
    run.taskId,
  );
  const { inputRevision } = await loadTaskQualificationInput(
    db,
    run.projectId,
    run.taskId,
  );
  const runners = await loadAddressedRunnerCatalog(db);
  const roles = [
    ...inspectConsensusRunners({
      manifest,
      bindings: [],
      runDefaultRunnerId: defaultRunnerId,
      project,
      platform: { defaultRunnerId },
      runners,
    }),
    ...await resolveConsensusAgentSlots(db, manifest, run.projectId, null, runners),
  ];
  await db.insert(runs).values({
    ...run,
    createdByUserId: null,
    agentId,
    taskAdmissionSnapshot: {
      version: 1,
      policyVersion: 1,
      mode: "legacy",
      inputRevision,
      qualificationId: null,
      qualificationRevision: null,
      evidenceTarget: null,
      evidenceSha: null,
      parent: null,
      carrier: {
        agentId,
        inputSnapshot: snapshot,
        inputDigest: retryDigest(snapshot),
        metadataDigest: await agentTargetMetadataToken(db, project, {
          agentId,
        }),
      },
    },
  });
  await db.insert(runSessions).values(roles.map((slot) => {
    if (slot.status === "unresolved") throw slot.error;
    return {
      id: randomUUID(),
      runId: run.id,
      sessionName: slot.slotKey,
      ...slot.resolution,
      capabilityAgent: capabilityAgentSchema.parse(slot.resolution.capabilityAgent),
    };
  }));
}
