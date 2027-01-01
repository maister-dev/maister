import type { ContextManifest } from "../inputs";
import type { Db } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";

import { expect, it, vi } from "vitest";

import {
  assertConversationProfileCurrent,
  captureConversationProfile,
  resolveConversationProfile,
  requireConversationReadiness,
  signConversationPreview,
  verifyConversationPreview,
  type ConversationPreviewBinding,
} from "../profile";
import { insertPrivateTurn } from "../store";

import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { resolveEffectiveProjectAgentProfile } from "@/lib/agents/project-instance-profile";
import { platformAcpRunners } from "@/lib/db/schema";
import { stopRuntimeEventConsumers } from "@/lib/execution-host/events/consumer";
import { previewDirectHostIds } from "@/lib/execution-host/project-preference";
import { seedConversationAdmission } from "@/test-support/conversation-admission";
import { declareCurrentTestDatabaseWriter } from "@/test-support/pg-container";
import { seedOfflineAgentProject } from "@/test-support/offline-agent-admission";
import { withSelectedHostCase } from "@/test-support/selected-host-case";

it("IT-PAC-02 previews the exact profile without writes, binds source and policy drift, and refuses unsupported execution", async () => {
  await withSelectedHostCase(
    "conversation_profile",
    async ({ database, root }) => {
      vi.stubEnv("AUTH_SECRET", randomUUID());
      await declareCurrentTestDatabaseWriter(database);
      const { pool } = database;
      const db: Db = database.db;
      const {
        projectId,
        agentId,
        userId,
        source,
        definition,
        runnerId: codex,
      } = await seedOfflineAgentProject(database, root);
      const {
        rows: [link],
      } = await pool.query<{ id: string }>(
        "SELECT id FROM agent_project_links WHERE project_id=$1 AND agent_id=$2",
        [projectId, agentId],
      );
      const actor = { userId, projectId, agentId, agentLinkId: link.id };
      const runnerId = randomUUID();
      const preview = () =>
        db.transaction((tx) => resolveConversationProfile(tx, actor), {
          accessMode: "read only",
        });
      const ordinary = () =>
        resolveEffectiveProjectAgentProfile(db, { projectId, agentId });

      await pool.query("UPDATE users SET role='member' WHERE id=$1", [userId]);
      await expect(preview()).rejects.toMatchObject({
        details: { reason: "conversation_resource_not_found" },
      });
      await pool.query(
        "INSERT INTO project_members(id,project_id,user_id,role) VALUES($1,$2,$3,'member')",
        [randomUUID(), projectId, userId],
      );
      await pool.query(
        "UPDATE platform_runtime_settings SET isolation_admission_state='active' WHERE id='singleton'",
      );
      await db
        .insert(platformAcpRunners)
        .values(testPlatformRunnerRow(runnerId, "claude"));
      await pool.query("UPDATE projects SET default_runner_id=$1 WHERE id=$2", [
        runnerId,
        projectId,
      ]);
      await pool.query(
        "UPDATE agent_project_links SET memory_enabled=true WHERE id=$1",
        [link.id],
      );
      await writeFile(
        source,
        definition.replace(
          "mode: session",
          "mode: session\nconfig: [{key: terse, type: boolean, default: true}]",
        ),
      );
      await expect(preview()).rejects.toMatchObject({
        details: { reason: "purpose_isolation_unavailable" },
      });
      await pool.query(
        "UPDATE platform_runtime_settings SET isolation_policy=$1, isolation_revision=1 WHERE id='singleton'",
        [
          {
            network: "allowlist",
            destinationIds: ["anthropic-api", "other-provider"],
          },
        ],
      );
      const projectPolicy = {
        network: "allowlist",
        destinationIds: ["anthropic-api"],
      };

      await pool.query(
        "UPDATE projects SET isolation_revision=1,isolation_policy=$1 WHERE id=$2",
        [projectPolicy, projectId],
      );
      const task = await ordinary();
      const current = await preview();

      expect(current.summary).toEqual({
        agentId,
        definitionRevision: "fixture-revision",
        personaOrigin: "package",
        runnerId,
        model: "claude-sonnet-4-6",
        isolation: "project_agent_conversation",
        tools: [],
        restrictions: [
          "read_only_context",
          "no_tools",
          "no_mcp",
          "no_delegation",
          "no_mutations",
        ],
      });
      expect(current).toMatchObject({
        configuration: { terse: true },
        knowledge: { memoryEnabled: true, canReadBrain: false },
        activity: {
          packageInstallId: task.packageInstallId,
          packageRevision: task.resolvedRevision,
        },
        profile: {
          prompt: task.prompt.effectivePrompt,
          mcpTargets: [],
          packageMcpRefs: [],
          sharedMcps: [],
          additionalMcpRefs: [],
          nativeSubagentPolicy: "forbidden",
        },
        resolution: {
          runnerResolutionTier: "projectDefault",
          runnerId,
          isolationDecision: {
            required: true,
            policy: {
              workspace: "none",
              network: "allowlist",
              destinationIds: ["anthropic-api"],
              serviceIds: [],
              toolIds: [],
              mcpIds: [],
              writableRootIds: [],
              limits: { timeoutMs: 300000 },
            },
          },
        },
        ceiling: {
          forbidNativeSubagents: true,
          enforcementProfile: {
            tools: { allow: [] },
            mcps: { allowServers: [] },
            escalationThreshold: 1,
          },
        },
      });
      const captured = await db.transaction((tx) =>
        captureConversationProfile(tx, actor),
      );

      expect(captured.profileDigest).toBe(current.profileDigest);
      expect(await ordinary()).toEqual(task);
      await expect(
        requireConversationReadiness(db, current),
      ).rejects.toMatchObject({
        details: { reason: "execution_host_unavailable" },
      });
      const binding: ConversationPreviewBinding = {
        ...actor,
        profileDigest: current.profileDigest,
        conversationId: null,
        expectedVersion: null,
        retryOfTurnId: null,
        profileComparisons: [],
        selectionDigest: null,
        requestEnvelope: {
          kind: "new",
          version: 1,
          question: "Secret question",
          scope: { kind: "general" },
          references: [],
        },
        contextManifest: {
          version: 1,
          sources: [
            {
              handle: "E1",
              kind: "instructions",
              taskId: null,
              runId: null,
              sourceId: randomUUID(),
              revision: "v1",
              sha256: null,
            },
          ],
          restrictions: [],
        },
      };
      const now = Date.now();
      const issued = signConversationPreview(binding, now);

      const mismatch = expect.objectContaining({
        details: { reason: "preview_mismatch" },
      });
      const check = (change: Partial<ConversationPreviewBinding>) =>
        expect(() =>
          verifyConversationPreview(issued.proof, { ...binding, ...change }),
        ).toThrow(mismatch);

      await pool.query(
        "UPDATE projects SET isolation_revision=2,isolation_policy=$1 WHERE id=$2",
        [{ ...projectPolicy, limits: { timeoutMs: 60000 } }, projectId],
      );
      const tightened = await preview();

      expect(
        tightened.resolution.isolationDecision?.policy.limits.timeoutMs,
      ).toBe(60000);
      check({ profileDigest: tightened.profileDigest });
      await pool.query(
        "UPDATE agent_project_links SET prompt_override='Local persona',config=$1,can_read_brain=true WHERE id=$2",
        [{ terse: false }, link.id],
      );
      const local = await preview();

      expect(local).toMatchObject({
        summary: { personaOrigin: "project" },
        profile: { prompt: "Local persona" },
        configuration: { terse: false },
        knowledge: { canReadBrain: true },
      });
      expect(local.profileDigest).not.toBe(tightened.profileDigest);
      await pool.query(
        "UPDATE agent_project_links SET runner_override_id=$1 WHERE id=$2",
        [codex, link.id],
      );
      await pool.query(
        "UPDATE platform_acp_runners SET enabled=false WHERE id=$1",
        [codex],
      );
      const denied = { details: { reason: "profile_unqualified" } };

      await expect(preview()).rejects.toMatchObject(denied);
      await pool.query(
        "UPDATE agent_project_links SET runner_override_id=null, config='{}', prompt_override=null WHERE id=$1",
        [link.id],
      );
      await pool.query(
        "UPDATE package_installs SET manifest=$1 WHERE id=$2",
        [{ spec: { compat: { engine_min: "3.19.0" } } }, task.packageInstallId],
      );
      for (const name of ["developer", "developer-complex", "designer"]) {
        const fixture = new URL(
          `../../../test-support/fixtures/project-team/maister-agents/${name}.md`,
          import.meta.url,
        );

        await writeFile(source, await readFile(fixture));
        await expect(preview()).resolves.toMatchObject({
          summary: { tools: [] },
          profile: {
            selectedSkillPins: [], mcpTargets: [], packageMcpRefs: [],
            sharedMcps: [], additionalMcpRefs: [], nativeSubagentPolicy: "forbidden",
          },
        });
      }
      await writeFile(
        source,
        definition.replace(
          "mode: session",
          "mode: session\ncapability_profile: {mcps: [required]}",
        ),
      );
      await expect(preview()).rejects.toMatchObject(denied);
      await writeFile(source, definition);
      await pool.query(
        "UPDATE package_installs SET trust_status='untrusted' WHERE id=$1",
        [task.packageInstallId],
      );
      await expect(preview()).rejects.toMatchObject(denied);
      await pool.query(
        "UPDATE package_installs SET trust_status='trusted' WHERE id=$1",
        [task.packageInstallId],
      );
      await pool.query("DELETE FROM agent_project_links WHERE id=$1", [
        link.id,
      ]);
      await expect(preview()).rejects.toMatchObject({
        details: { reason: "attachment_changed" },
      });
      const newActor = { ...actor, agentLinkId: randomUUID() };

      await pool.query(
        "INSERT INTO agent_project_links(id,agent_id,project_id) VALUES($1,$2,$3)",
        [newActor.agentLinkId, agentId, projectId],
      );
      await expect(preview()).rejects.toMatchObject({
        details: { reason: "attachment_changed" },
      });
      const {
        rows: [counts],
      } = await pool.query(`SELECT
      (SELECT count(*)::int FROM agent_memory_vaults) AS vaults,
      (SELECT count(*)::int FROM runs) AS runs,
      (SELECT count(*)::int FROM run_sessions) AS sessions,
      (SELECT count(*)::int FROM project_agent_conversations) AS conversations`);

      expect(counts).toEqual({
        vaults: 0,
        runs: 0,
        sessions: 0,
        conversations: 0,
      });

      // The transaction below simulates the scheduler's first-effect recheck on a Pending Run.
      const manifest: ContextManifest = {
        version: 1,
        sources: [],
        restrictions: [],
      };
      const pending = await db.transaction(async (tx) => {
        const profile = await captureConversationProfile(tx, newActor);

        return insertPrivateTurn(tx, {
          ...profile,
          ownerUserId: userId,
          sourceAgentId: agentId,
          envelope: binding.requestEnvelope,
          manifest,
          receipt: { key: randomUUID(), digest: issued.digest },
        });
      });
      const checkEffect = () =>
        db.transaction((tx) =>
          assertConversationProfileCurrent(tx, newActor, {
            turnRunId: pending.runId,
            manifest,
          }),
        );

      await expect(checkEffect()).resolves.toMatchObject({
        agentLinkId: newActor.agentLinkId,
      });
      await expect(
        db.transaction((tx) =>
          assertConversationProfileCurrent(tx, newActor, {
            turnRunId: pending.runId,
            manifest: binding.contextManifest,
          }),
        ),
      ).rejects.toMatchObject({ details: { reason: "preview_mismatch" } });
      await pool.query(
        "UPDATE agent_project_links SET can_read_brain=true WHERE id=$1",
        [newActor.agentLinkId],
      );
      await expect(checkEffect()).rejects.toMatchObject({
        details: { reason: "preview_mismatch" },
      });
    },
  );
}, 180_000);

it("refreshes stale direct workspace and isolation evidence once and refuses an unsupported host", async () => {
  await withSelectedHostCase(
    "conversation_cold_host",
    async ({ database, root, resources }) => {
      const { profile, fake, host } = await seedConversationAdmission(database, root);
      const capabilities = vi.mocked(fake.transport.capabilities);
      const current = await capabilities();

      if (!current) throw new Error("Expected controlled capabilities");
      resources.defer(stopRuntimeEventConsumers);
      const readiness = () => requireConversationReadiness(database.db, profile);

      capabilities.mockClear();
      await readiness();
      expect(capabilities).not.toHaveBeenCalled();
      capabilities.mockResolvedValue({
        ...current, workspaceProtocol: undefined, conversationWorkspace: 1,
      });
      await database.pool.query(
        "UPDATE execution_hosts SET capabilities = capabilities - 'workspaceProtocol' WHERE id = $1",
        [host.id],
      );
      await expect(readiness()).resolves.toMatchObject({ hostId: host.id });
      expect(capabilities).toHaveBeenCalledTimes(1);
      expect(await previewDirectHostIds(database.db, profile.projectId)).not.toContain(host.id);
      await database.pool.query(
        "UPDATE execution_hosts SET capabilities = capabilities - 'isolation' WHERE id = $1",
        [host.id],
      );
      capabilities.mockResolvedValue({ ...current, workspaceProtocol: undefined });
      await expect(readiness()).rejects.toMatchObject({
        details: { reason: "execution_host_unavailable" },
      });
      expect(capabilities).toHaveBeenCalledTimes(2);
    },
  );
}, 180_000);
