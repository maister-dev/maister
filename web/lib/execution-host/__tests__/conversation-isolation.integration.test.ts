import type { Db } from "../db";
import type { OfflineAdmission } from "../session-isolation-intent";

import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";

import {
  testPlatformRunnerRow,
  testRunnerSnapshot,
} from "@/lib/__tests__/runner-fixtures";
import {
  runnerExecutorInput,
  runnerSupervisorInput,
} from "@/lib/acp-runners/spawn-intent";
import { resolveConversationIsolation } from "@/lib/execution-isolation/standalone-agent-admission";
import { insertPrivateTurn } from "@/lib/agent-conversations/store";
import {
  claimConversationTurn,
  preflightConversationClaim,
} from "@/lib/agent-conversations/admission";
import { executionCommands, platformAcpRunners } from "@/lib/db/schema";
import { seedConversationAdmission } from "@/test-support/conversation-admission";
import {
  seedConversationHost,
  completeConversationWorkspace,
} from "@/test-support/project-agent-conversation-host";
import {
  commitConversationWrite,
  conversationFixture,
  writePair,
} from "@/test-support/project-agent-conversation";
import { withSelectedHostCase } from "@/test-support/selected-host-case";

import { workspaceEvidenceDigest } from "../../../../runtime/workspace-prepare";
import { conversationEnforcementProfile } from "../../../../runtime/conversation-session";
import { mintAssignment } from "../assignments";
import { lockCreateOwner, storeCreateIntent } from "../create-intent";
import { buildOfflineSessionIntent } from "../session-isolation-intent";
import { asAssignmentId, asCommandId, asExecutionWorkspaceId } from "../types";
import { retainedOperationDemand } from "../operation-demand";
import {
  reserveConversationWorkspace,
  reserveHostWorkspace,
} from "../workspace-preparation";
import { recoverWorkspacePreparation } from "../workspace-prepare-delivery";

it("binds one provider-only private session to the running turn, explicit egress and an empty host handle", async () => {
  await withSelectedHostCase(
    "conversation_isolation",
    async ({ database, root }) => {
      const fixture = await conversationFixture(database, root);
      const db: Db = database.db;
      const { projectId, runId, conversationId } = fixture;
      const { pool } = database;
      const runner = testRunnerSnapshot(randomUUID(), "claude");

      await db
        .insert(platformAcpRunners)
        .values(testPlatformRunnerRow(runner.id, "claude"));
      const authorityDigest = fixture.snapshot.definitionSha256;
      const resolve = () =>
        resolveConversationIsolation(db, projectId, runner, authorityDigest);
      const egress = {
        required: true,
        network: "allowlist",
        destinationIds: ["anthropic-api", "extra-destination"],
      };

      await pool.query(
        "UPDATE platform_runtime_settings SET isolation_policy=$1,isolation_revision=isolation_revision+1 WHERE id='singleton'",
        [egress],
      );
      await expect(resolve()).rejects.toMatchObject({ code: "PRECONDITION" });
      await pool.query(
        "UPDATE projects SET isolation_policy=$1,isolation_revision=isolation_revision+1 WHERE id=$2",
        [egress, projectId],
      );
      const slot = await resolve();

      expect(slot.policy).toMatchObject({
        workspace: "none",
        network: "allowlist",
        destinationIds: ["anthropic-api"],
        serviceIds: [],
        toolIds: [],
        mcpIds: [],
        readOnlyRootIds: [],
        writableRootIds: [],
      });
      expect(slot.policy.limits.timeoutMs).toBeLessThanOrEqual(300_000);
      await commitConversationWrite(database, async (client) => {
        await writePair(client, {
          ...fixture,
          runner,
          capture: { slots: [slot], workspace: null },
        });
      });
      const { host } = await seedConversationHost(database, runner.id);
      const { id: hostId, hostKey } = host;
      const assignment = await db.transaction((tx) =>
        mintAssignment(tx, { runId, hostId, reason: "launch" }),
      );
      const owner = {
        variant: "project_agent_conversation",
        turnRunId: runId,
        conversationId,
        promptOrdinal: 0,
      } as const;
      const owns = (
        candidate: Parameters<typeof lockCreateOwner>[1]["owner"],
      ) =>
        db.transaction((tx) =>
          lockCreateOwner(
            tx,
            { runId, assignmentId: assignment.id, owner: candidate },
            "create",
          ),
        );

      expect(await owns(owner)).toBe(false);
      expect(await retainedOperationDemand(db, runId)).toMatchObject({
        requiresRepositorySource: false,
      });
      const payload = {
        mode: "emptyDirectory",
        inputDigest: workspaceEvidenceDigest({ mode: "emptyDirectory", runId }),
      } as const;

      await expect(
        db.transaction((tx) =>
          reserveHostWorkspace(
            tx,
            { host, assignment },
            { projectId, branch: "conversation" },
            payload,
            [{ path: "bad.txt", bytes: Buffer.from("disallowed") }],
          ),
        ),
      ).rejects.toMatchObject({ details: { reason: "isolation_unavailable" } });
      const workspaceId = await db.transaction((tx) =>
        reserveConversationWorkspace(tx, { host, assignment }, projectId),
      );
      const { rows } = await pool.query(
        "SELECT c.payload,i.files FROM execution_commands c JOIN workspace_input_captures i ON i.workspace_id=c.target_session_id WHERE c.kind='workspace.prepare' AND c.target_session_id=$1",
        [workspaceId],
      );

      expect(rows).toEqual([{ payload, files: [] }]);
      const handle = await completeConversationWorkspace(database, runId);

      await commitConversationWrite(database, async (client) => {
        await client.query("UPDATE runs SET status='Running' WHERE id=$1", [
          runId,
        ]);
        await client.query(
          "UPDATE project_agent_conversation_turns SET disposition='running',exec_deadline_at=now()+interval '5 minutes' WHERE run_id=$1",
          [runId],
        );
      });
      expect(await owns(owner)).toBe(true);
      expect(await owns({ ...owner, conversationId: randomUUID() })).toBe(
        false,
      );
      expect(
        await owns({ variant: "agent", turnId: runId, promptOrdinal: 0 }),
      ).toBe(false);
      const admission: OfflineAdmission = {
        slot,
        runner,
        authorityDigest,
        source: {
          kind: "project_agent_conversation",
          conversationId,
          turnRunId: runId,
        },
        target: {
          hostKey,
          bootId: randomUUID(),
          storeId: randomUUID(),
          capabilityDigest: "a".repeat(64),
          workspace: { id: handle, generation: 1 },
        },
        fence: {
          hostKey,
          runId,
          assignmentId: asAssignmentId(assignment.id),
          assignmentEpoch: assignment.epoch,
        },
        allowedEgress: egress,
      };
      const request = {
        purpose: "project_agent_conversation",
        executionWorkspaceId: handle,
        sessionName: "default",
        agentKind: "code_delivery",
        stepId: "agent",
        reapOnEndTurn: true,
        runner: runnerSupervisorInput({ snapshot: runner }),
        executor: runnerExecutorInput(runner),
        enforcementProfile: conversationEnforcementProfile(),
      } as const;
      const create = {
        ...admission,
        owner,
        request,
        issuedAt: new Date(),
        commandId: randomUUID(),
      };
      const isolationIntent = buildOfflineSessionIntent(create);

      expect(isolationIntent).toMatchObject({
        policy: slot.policy,
        owner: { runId, slot: "default" },
        target: admission.target,
      });
      const stored = {
        owner,
        generation: 0,
        supersedesCommandId: null,
        sessionFallback: false,
        envelope: {
          command: {
            id: asCommandId(create.commandId),
            kind: "session.create",
            issuedAt: create.issuedAt.toISOString(),
          },
          fence: create.fence,
          payload: { ...request, isolationIntent },
        },
      } as const;
      const conflict = expect.objectContaining({
        details: expect.objectContaining({
          reason: "command_invariant_conflict",
        }),
      });

      expect(() =>
        storeCreateIntent({
          ...stored,
          generation: 1,
          supersedesCommandId: randomUUID(),
        }),
      ).toThrowError(conflict);
      expect(() =>
        storeCreateIntent({
          ...stored,
          owner: { variant: "agent", turnId: runId, promptOrdinal: 0 },
        }),
      ).toThrowError(conflict);
      expect(() =>
        storeCreateIntent({
          ...stored,
          envelope: { ...stored.envelope, payload: request },
        }),
      ).toThrowError(conflict);
      expect(storeCreateIntent(stored).operationKey).toEqual(
        `project-agent-conversation-create:${runId}:0`,
      );
      const refused = { details: { reason: "isolation_unavailable" } };

      for (const change of [
        { purpose: undefined },
        { autoApprovePermissions: true },
        {
          runner: {
            ...request.runner,
            permissionPolicy: "dangerously_skip_permissions" as const,
          },
        },
        { runner: { ...request.runner, env: { SSH_AUTH_SOCK: "forbidden" } } },
        { enforcementProfile: undefined },
        { resumeSessionId: randomUUID() },
        {
          executionWorkspaceId: asExecutionWorkspaceId(`ws_${"a".repeat(32)}`),
        },
      ]) {
        expect(() =>
          buildOfflineSessionIntent({
            ...create,
            request: { ...request, ...change },
          }),
        ).toThrowError(expect.objectContaining(refused));
      }
      expect(() =>
        buildOfflineSessionIntent({
          ...create,
          owner: { ...owner, turnRunId: randomUUID() },
        }),
      ).toThrowError(expect.objectContaining(refused));
      expect(() =>
        buildOfflineSessionIntent({ ...create, allowedEgress: undefined }),
      ).toThrowError(expect.objectContaining(refused));
      await pool.query(
        "UPDATE project_agent_conversation_turns SET stop_requested_at=now(),stop_reason='cancelled' WHERE run_id=$1",
        [runId],
      );
      expect(await owns(owner)).toBe(false);
    },
  );
});

it("keeps empty workspace delivery pending without a capacity debit and forbids preparation after access loss", async () => {
  await withSelectedHostCase("private_prepare", async ({ database, root }) => {
    const { actor, profile, host, fake } = await seedConversationAdmission(
      database,
      root,
    );
    const db: Db = database.db;
    const create = async () => {
      const { runId } = await db.transaction((tx) =>
        insertPrivateTurn(tx, {
          ownerUserId: actor.userId,
          sourceAgentId: actor.agentId,
          projectId: actor.projectId,
          agentLinkId: actor.agentLinkId,
          profile: profile.profile,
          configuration: profile.configuration,
          resolution: profile.resolution,
          activity: profile.activity,
          receipt: { key: randomUUID(), digest: "1".repeat(64) },
          envelope: {
            version: 1,
            kind: "new",
            scope: { kind: "general" },
            question: "Which conventions apply?",
            references: [],
          },
          manifest: { version: 1, sources: [], restrictions: [] },
        }),
      );

      await db.transaction((tx) =>
        mintAssignment(tx, { runId, hostId: host.id, reason: "launch" }),
      );
      const claim = await preflightConversationClaim(db, runId);

      if (!claim) throw new Error("Expected a qualified conversation fixture");
      expect(
        await db.transaction((tx) => claimConversationTurn(tx, claim)),
      ).toBe("preparing");
      const [command] = await db
        .select()
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.runId, runId),
            eq(executionCommands.kind, "workspace.prepare"),
          ),
        );

      return command;
    };
    const sendWorkspacePreparation = vi.fn(async () => {});
    const transport = {
      ...fake.transport,
      sendWorkspacePreparation,
      getWorkspaceCommandReceipt: async () => null,
    };
    const current = await create();

    await expect(
      recoverWorkspacePreparation(db, current, transport, new Date()),
    ).resolves.toBe(true);
    const { rows } = await database.pool.query(
      "SELECT status,(SELECT count(*)::int FROM execution_host_slot_reservations WHERE assignment_id=execution_assignment_id) AS debits FROM runs WHERE id=$1",
      [current.runId],
    );

    expect(rows).toEqual([{ status: "Pending", debits: 0 }]);
    const revoked = await create();

    await database.pool.query(
      "UPDATE agent_project_links SET enabled=false WHERE id=$1",
      [actor.agentLinkId],
    );
    await expect(
      recoverWorkspacePreparation(db, revoked, transport, new Date()),
    ).resolves.toBe(false);
    expect(sendWorkspacePreparation).toHaveBeenCalledTimes(1);
    expect(
      (
        await database.pool.query(
          "SELECT state,transport_state FROM execution_commands WHERE id=$1",
          [revoked.id],
        )
      ).rows,
    ).toEqual([{ state: "failed", transport_state: "not_sent" }]);
  });
});
