import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { eq } from "drizzle-orm";
import { expect, it } from "vitest";

import { buildAgentActivitySnapshot } from "@/lib/agents/activity-snapshot";
import { resolveEffectiveAgentDefinition } from "@/lib/agents/effective";
import {
  platformRuntimeSettings,
  projects,
  runs,
  taskLaunchIntents,
  taskLaunchRequests,
  tasks,
} from "@/lib/db/schema";
import { declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import { rereadTaskAgentIsolationAuthority } from "@/lib/execution-isolation/agent-authority";
import { resolveAgentTaskLaunchSettings } from "@/lib/tasks/launch-agent-resolution";
import { previewTaskIsolation } from "@/lib/tasks/launch-isolation";
import { taskIsolationWitness } from "@/lib/tasks/launch-isolation-capture";
import {
  taskLaunchPolicyNeutralPreview,
  taskLaunchPolicyRawMetadataToken,
} from "@/lib/tasks/launch-resolution";
import {
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDb,
} from "@/test-support/pg-container";
import { seedTaskLaunchFixture } from "@/test-support/task-launch-admission";
import { seedLocalHost } from "@/test-support/execution-host-seed";
import { mkdtempReal } from "@/test-support/worktree-test-root";
import { resolveBaseCommit } from "@/lib/worktree";

it("captures the current trusted offline agent and refuses authority after a companion change", async () => {
  const database = await startMainPostgresTestDb({
    databaseName: "offline_agent_authority",
  });
  const root = await mkdtempReal("offline-agent-authority-");

  try {
    await declareCurrentTestDatabaseWriter(database);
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
    await db.insert(tasks).values({
      id: taskId,
      projectId,
      number: 1,
      title: "Offline edit",
      prompt: "Edit the assigned file.",
      qualificationMode: "required",
    });
    const selection = { agentId, runnerId, workspace: "worktree" } as const;
    const preview = () => taskLaunchPolicyNeutralPreview(db, taskId, selection);

    const preparing = await preview();

    expect(preparing.isolationCapture).toBeNull();
    expect(
      (
        await previewTaskIsolation(db, {
          projectId,
          slots: preparing.isolationSlots,
          placement: null,
          agentId,
        })
      ).slots[0],
    ).toMatchObject({ class: "legacy", eligible: true, reason: null });
    await db
      .update(platformRuntimeSettings)
      .set({ isolationAdmissionState: "active" })
      .where(eq(platformRuntimeSettings.id, "singleton"));
    const optional = await preview();

    expect(optional.isolationCapture?.slots[0]).toMatchObject({
      required: false,
    });
    await writeFile(source, definition.replace("platform_mcp: false\n", ""));
    const unsupported = await preview();

    expect(unsupported.isolationCapture).toBeNull();
    expect(
      (
        await previewTaskIsolation(db, {
          projectId,
          slots: unsupported.isolationSlots,
          placement: null,
          agentId,
        })
      ).slots[0],
    ).toMatchObject({
      class: "legacy",
      eligible: false,
      reason: "launch_isolation_unavailable",
    });
    await writeFile(source, definition);
    await db
      .update(projects)
      .set({
        isolationRevision: 1n,
        isolationPolicy: { required: true, network: "none" },
      })
      .where(eq(projects.id, projectId));
    const captured = await preview();

    if (!captured.isolationCapture)
      throw new Error("Expected an admitted isolation preview");
    const originalDecision = captured.isolationCapture.slots[0];

    expect(originalDecision).toMatchObject({
      slot: "default",
      runnerId,
      required: true,
      sourceRevisions: {
        platform: 0,
        project: { id: projectId, revision: 1 },
        runner: { id: runnerId, revision: 0 },
      },
      policy: {
        workspace: "worktree",
        network: "none",
        toolIds: [],
        mcpIds: [],
      },
    });
    expect(captured.rawMetadata).toBe(
      await taskLaunchPolicyRawMetadataToken(db, taskId, selection),
    );
    expect(captured.metadataToken).not.toBe(optional.metadataToken);
    expect(
      (
        await previewTaskIsolation(db, {
          projectId,
          slots: captured.isolationSlots,
          placement: null,
          agentId,
        })
      ).slots,
    ).toEqual([
      {
        slotKey: "default",
        class: "isolated",
        eligible: false,
        limitingLayer: "host",
        reason: "launch_isolation_unavailable",
        action: "choose_host",
      },
    ]);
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
    const host = await seedLocalHost(db);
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
    const read = () =>
      rereadTaskAgentIsolationAuthority(db, { kind: "run", id: runId });

    expect(await read()).toMatchObject({
      authority: {
        authorityDigest: originalDecision.sourceRevisions.authorityDigest,
      },
      runner: { id: runnerId, adapter: "codex", provider: { kind: "openai" } },
    });
    await writeFile(
      source,
      definition.replace(
        "Edit the assigned workspace.",
        "Edit the confirmed file.",
      ),
    );
    const changed = await preview();

    expect(changed.rawMetadata).toBe(captured.rawMetadata);
    expect(changed.metadataToken).not.toBe(captured.metadataToken);
    expect(
      changed.isolationCapture?.slots[0]?.sourceRevisions.authorityDigest,
    ).not.toBe(originalDecision?.sourceRevisions.authorityDigest);
    expect((await read())?.authority.authorityDigest).toBe(
      changed.isolationCapture?.slots[0]?.sourceRevisions.authorityDigest,
    );
    await writeFile(source, definition.replace("platform_mcp: false\n", ""));

    expect((await preview()).isolationCapture).toBeNull();
    expect(await read()).toBeNull();
    await db
      .update(projects)
      .set({ isolationRevision: 2n, isolationPolicy: null })
      .where(eq(projects.id, projectId));
    await db
      .update(platformRuntimeSettings)
      .set({ isolationAdmissionState: "drain" })
      .where(eq(platformRuntimeSettings.id, "singleton"));
    await writeFile(source, definition);
    const draining = await preview();

    expect(draining.isolationCapture).toBeNull();
    expect(
      (
        await previewTaskIsolation(db, {
          projectId,
          slots: draining.isolationSlots,
          placement: null,
          agentId,
        })
      ).slots[0],
    ).toMatchObject({
      class: "legacy",
      eligible: false,
      reason: "launch_isolation_unavailable",
    });
  } finally {
    await database.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 180_000);
