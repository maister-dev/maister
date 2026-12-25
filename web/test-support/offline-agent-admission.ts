import type { StartedPostgresTestDb } from "@/test-support/pg-container";

import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { eq } from "drizzle-orm";

import { buildAgentActivitySnapshot } from "@/lib/agents/activity-snapshot";
import { resolveEffectiveAgentDefinition } from "@/lib/agents/effective";
import { runs, taskLaunchIntents, taskLaunchRequests } from "@/lib/db/schema";
import { declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import { resolveAgentTaskLaunchSettings } from "@/lib/tasks/launch-agent-resolution";
import { taskIsolationWitness } from "@/lib/tasks/launch-isolation-capture";
import { taskLaunchPolicyNeutralPreview } from "@/lib/tasks/launch-resolution";
import { seedTaskLaunchFixture } from "@/test-support/task-launch-admission";
import { insertExistingTask } from "@/test-support/existing-task";
import { seedLocalHost } from "@/test-support/execution-host-seed";
import { resolveBaseCommit } from "@/lib/worktree";

/** Real package and project records. The caller selects the test admission mode. */
export async function seedOfflineAgentProject(
  database: StartedPostgresTestDb,
  root: string,
) {
  const { db, pool } = database;
  const { projectId, runnerId, repo, userId } = await seedTaskLaunchFixture(
    database,
    root,
  );
  const installId = randomUUID();
  const agentId = "offline-qualification:coder";
  const taskId = randomUUID();
  const installed = join(root, "package");
  const source = join(installed, "maister-agents", "coder.md");
  const definition =
    "---\nname: Coder\ndescription: Qualification editor\nkind: code_delivery\nmode: session\nworkspace: worktree\nplatform_mcp: false\ntriggers: [manual]\nrisk_tier: read_only\n---\nEdit the assigned workspace.\n";

  await mkdir(join(installed, "maister-agents"), { recursive: true });
  await writeFile(source, definition);
  await pool.query(
    "INSERT INTO package_installs(id,source_url,name,version_label,resolved_revision,manifest,manifest_digest,installed_path,package_status,trust_status) VALUES($1,'local','offline-qualification','v1','fixture-revision','{}','fixture',$2,'Installed','trusted')",
    [installId, installed],
  );
  await pool.query(
    "INSERT INTO project_package_attachments(id,project_id,package_install_id,package_name) VALUES($1,$2,$3,'offline-qualification')",
    [randomUUID(), projectId, installId],
  );
  await pool.query(
    "INSERT INTO agents(id,package_name,version_label,origin,name,description,workspace,mode,triggers,risk_tier,source_path,enabled) VALUES($1,'offline-qualification','v1','authored','Coder','Qualification editor','worktree','session','[\"manual\"]','read_only',$2,true)",
    [agentId, source],
  );
  await pool.query(
    "INSERT INTO agent_project_links(id,agent_id,project_id) VALUES($1,$2,$3)",
    [randomUUID(), agentId, projectId],
  );
  await insertExistingTask(db, {
    id: taskId,
    projectId,
    number: 1,
    attemptNumber: 1,
    title: "Offline edit",
    prompt: "Edit the assigned file.",
    qualificationMode: "required",
  });
  const selection = { agentId, runnerId, workspace: "worktree" } as const;
  const preview = () => taskLaunchPolicyNeutralPreview(db, taskId, selection);

  return {
    source,
    definition,
    projectId,
    runnerId,
    userId,
    repo,
    agentId,
    taskId,
    selection,
    preview,
  };
}

export async function seedProjectFacadeAgentProject(
  database: StartedPostgresTestDb,
  root: string,
) {
  const fixture = await seedOfflineAgentProject(database, root);
  const definition = fixture.definition.replace(
    "platform_mcp: false",
    "platform_mcp: true",
  );

  await writeFile(fixture.source, definition);

  return { ...fixture, definition };
}

type OfflineAgentProject = Awaited<ReturnType<typeof seedOfflineAgentProject>>;

/** Retain the real resolved authorization and policy on the task owner, without starting a host. */
export async function seedOfflineAgentRun(
  database: StartedPostgresTestDb,
  fixture: OfflineAgentProject,
  captured: Awaited<ReturnType<OfflineAgentProject["preview"]>>,
  identity?: Readonly<{ hostKey: string; bootId: string }>,
) {
  if (!captured.isolationCapture)
    throw new Error("Expected an admitted isolation preview");
  const { db } = database;
  const { agentId, projectId, taskId, selection, repo, userId } = fixture;
  const settings = await resolveAgentTaskLaunchSettings(
    db,
    captured.task,
    captured.project,
    selection,
  );
  const baseCommit = await resolveBaseCommit({
    projectRepoPath: repo,
    baseRef: settings.baseBranch,
  });
  const host = await seedLocalHost(db, identity);
  const id = randomUUID();
  const runId = randomUUID();
  const requestedAt = new Date();
  const sourceRevision =
    captured.project.executionHostSourceRevision.toString();
  const digests = {
    payloadDigest: captured.metadataToken,
    settingsDigest: captured.metadataToken,
    inputDigest: captured.rawMetadata,
  };
  const owner = {
    id,
    projectId,
    taskId,
    principalKind: "session_user",
    principalId: userId,
    operation: "launch",
    requestKey: id,
    reservationLane: "ordinary",
    payloadDigest: digests.payloadDigest,
  } as const;
  const witness = taskIsolationWitness(captured.isolationCapture);
  const effective = await resolveEffectiveAgentDefinition(
    { agentId, projectId },
    db,
  );

  await db.transaction(async (tx) => {
    await declareStageDPlacementWriter(tx);
    await tx.insert(taskLaunchRequests).values({
      ...owner,
      state: "pending_source",
      stateVersion: 1n,
      policyVersion: 2,
      policyKind: "pinned",
      policyHostId: host.id,
      requestedAt,
      sourceDeadline: new Date(requestedAt.getTime() + 300_000),
      isolationCaptureVersion: 1,
      requestWitness: {
        metadataToken: captured.metadataToken,
        sourceRevision,
        isolation: witness,
      },
    });
    await tx
      .update(taskLaunchRequests)
      .set({
        state: "accepted",
        stateVersion: 2n,
        sourceWitness: {
          commit: baseCommit,
          hostId: host.id,
          sourceRevision,
          binding: null,
        },
      })
      .where(eq(taskLaunchRequests.id, id));
    await tx.insert(taskLaunchIntents).values({
      ...owner,
      isolationCaptureVersion: 1,
      actorUserId: userId,
      launchSource: "api",
      basis: { kind: "manual", userId },
      taskRevision: captured.task.revision,
      inputRevision: captured.task.qualificationInputRevision,
      inputDigest: digests.inputDigest,
      settingsDigest: digests.settingsDigest,
      inputSnapshot: {
        version: 2,
        projectId,
        taskId,
        number: 1,
        title: "Offline edit",
        prompt: "Edit the assigned file.",
        statementRevision: null,
        sourceVersion: null,
        target: settings.baseBranch,
        deliveryTarget: settings.targetBranch,
        clarifications: [],
      },
      settingsSnapshot: { ...settings, baseCommit },
      dueAt: requestedAt,
    });
    await tx
      .update(taskLaunchIntents)
      .set({
        state: "preparing",
        stateVersion: 2,
        leaseToken: randomUUID(),
        leaseExpiresAt: new Date(Date.now() + 30_000),
      })
      .where(eq(taskLaunchIntents.id, id));
    await tx.insert(runs).values({
      id: runId,
      createdByUserId: userId,
      projectId,
      taskId,
      taskLaunchIntentId: id,
      runKind: "agent",
      agentId,
      agentKind: "code_delivery",
      agentWorkspace: "worktree",
      status: "Pending",
      flowVersion: "fixture",
      isolationCaptureVersion: 1,
      executionPolicy: settings.executionPolicy,
      sourceAgentId: agentId,
      launchedAt: requestedAt,
      activitySortAt: requestedAt,
      activityTimestampProvenance: "launch",
      agentActivitySnapshot: buildAgentActivitySnapshot(agentId, effective),
      taskAdmissionSnapshot: {
        version: 2,
        policyVersion: 2,
        mode: "manual",
        basis: "manual",
        intentId: id,
        inputRevision: captured.task.qualificationInputRevision,
        evidenceTarget: settings.baseBranch,
        evidenceSha: baseCommit,
        qualificationId: null,
        qualificationRevision: null,
        parent: null,
      },
    });
  });

  return { runId, host, intentId: id, baseCommit };
}
