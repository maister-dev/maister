import { writeFile } from "node:fs/promises";

import { eq } from "drizzle-orm";
import { expect, it } from "vitest";

import { platformRuntimeSettings, projects } from "@/lib/db/schema";
import { issueAgentRunToken, revokeAgentRunToken } from "@/lib/agents/tokens";
import { ownsProjectFacadeToken } from "@/lib/execution-isolation/project-facade";
import { rereadTaskAgentIsolationAuthority } from "@/lib/execution-isolation/agent-authority";
import { previewTaskIsolation } from "@/lib/tasks/launch-isolation";
import { taskLaunchPolicyRawMetadataToken } from "@/lib/tasks/launch-resolution";
import {
  seedOfflineAgentProject,
  seedOfflineAgentRun,
} from "@/test-support/offline-agent-admission";
import { declareCurrentTestDatabaseWriter } from "@/test-support/pg-container";
import { withSelectedHostCase } from "@/test-support/selected-host-case";

it("captures the current trusted offline agent and refuses authority after a companion change", async () => {
  await withSelectedHostCase("offline_agent_authority", async ({ database, root }) => {
    await declareCurrentTestDatabaseWriter(database);
    const { db } = database;
    const fixture = await seedOfflineAgentProject(database, root);
    const {
      source,
      definition,
      projectId,
      runnerId,
      agentId,
      taskId,
      selection,
      preview,
    } = fixture;

    const previewSlots = async (result: Awaited<ReturnType<typeof preview>>) =>
      (await previewTaskIsolation(db, {
        projectId,
        slots: result.isolationSlots,
        placement: null,
        agentId,
      })).slots;
    const legacySlot = {
      slotKey: "default", class: "legacy", eligible: true,
      limitingLayer: null, reason: null, action: null,
    };
    const optionalCapture = {
      workspace: null,
      slots: [{ version: 1, slot: "default", runnerId, required: false }],
    };
    const preparing = await preview();

    expect(preparing.isolationCapture).toBeNull();
    expect(await previewSlots(preparing)).toEqual([legacySlot]);
    await db
      .update(platformRuntimeSettings)
      .set({ isolationAdmissionState: "active" })
      .where(eq(platformRuntimeSettings.id, "singleton"));
    const optional = await preview();

    expect(optional.isolationCapture).toMatchObject(optionalCapture);
    await writeFile(source, definition.replace("platform_mcp: false\n", ""));
    const unsupported = await preview();

    expect(unsupported.isolationCapture).toMatchObject(optionalCapture);
    expect(await previewSlots(unsupported)).toEqual([legacySlot]);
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
    expect(await previewSlots(captured)).toEqual([
      {
        slotKey: "default",
        class: "isolated",
        eligible: false,
        limitingLayer: "host",
        reason: "launch_isolation_unavailable",
        action: "choose_host",
      },
    ]);
    const { runId } = await seedOfflineAgentRun(database, fixture, captured);
    const owner = { runId, projectId, agentId };
    const issued = await issueAgentRunToken({ db, ...owner });
    expect(await ownsProjectFacadeToken(db, owner, issued.secret)).toBe(true);
    for (const changed of [{ runId: "different" }, { projectId: "different" }, { agentId: "different" }])
      expect(await ownsProjectFacadeToken(db, { ...owner, ...changed }, issued.secret)).toBe(false);
    await revokeAgentRunToken(issued.tokenId, db);
    expect(await ownsProjectFacadeToken(db, owner, issued.secret)).toBe(false);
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

    const requiredUnsupported = await preview();

    expect(requiredUnsupported.isolationCapture).toBeNull();
    expect(await previewSlots(requiredUnsupported)).toEqual([
      {
        slotKey: "default",
        class: "isolated",
        eligible: false,
        limitingLayer: "project",
        reason: "launch_isolation_unavailable",
        action: null,
      },
    ]);
    expect(await read()).toBeNull();
    const facadeSource = definition.replace("platform_mcp: false", "platform_mcp: true");
    await writeFile(source, facadeSource);
    await expect(preview()).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "launch_isolation_access_exceeds_ceiling", field: "mcpIds", limitingLayer: "platform" },
    });
    await db.update(platformRuntimeSettings)
      .set({ isolationRevision: 1n, isolationPolicy: { mcpIds: ["maister"] } })
      .where(eq(platformRuntimeSettings.id, "singleton"));
    const facade = await preview();
    expect(facade.isolationCapture?.slots[0]).toMatchObject({
      required: true,
      policy: { workspace: "worktree", network: "none", mcpIds: ["maister"] },
    });
    await writeFile(source, definition.replace("platform_mcp: false\n", ""));
    expect((await preview()).isolationCapture).toBeNull();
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

    expect(draining.isolationCapture).toMatchObject(optionalCapture);
    expect(await previewSlots(draining)).toEqual([legacySlot]);
  });
}, 180_000);
