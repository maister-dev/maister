import type { Db } from "@/lib/execution-host/db";
import type { ConversationActor } from "../access";
import type { ConversationPreviewRequest } from "../requests";

import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it, vi } from "vitest";

import { buildAuthorizedPrompt } from "../prompt-authority";
import { previewConversation, sendConversation } from "../intake";
import { turnReceipt } from "../receipts";
import { recoverConversationTurns } from "../recovery";
import { getConversation, updateConversation } from "../thread-store";
import { agentDefinitionSha256 } from "@/lib/agents/activity-snapshot";
import { readBindingImpact } from "@/lib/agents/binding-review";
import { createCompanySpecialistBinding } from "@/lib/agents/company-bindings";
import { parseAgentDefinition } from "@/lib/agents/definition";
import { OPERATIONAL_ENGINE_MIN } from "@/lib/agents/kind";
import {
  attachAgent,
  detachAgent,
  updateAgentLink,
} from "@/lib/agents/project-links";
import { createCompanyGrants } from "@/lib/company/grants";
import { insertActivePrincipal } from "@/test-support/active-principal";
import {
  activateConversationAdmission,
  seedConversationAdmission,
} from "@/test-support/conversation-admission";
import { seedAcceptedReport } from "@/test-support/agent-completion";
import { seedOfflineAgentProject } from "@/test-support/offline-agent-admission";
import { declareCurrentTestDatabaseWriter } from "@/test-support/pg-container";
import { scriptAgentTurn } from "@/test-support/fake-execution-host";
import { addProjectMember } from "@/test-support/librarian-seed";
import {
  privateReply,
  scriptConversationHost,
  runPrivateQuestion,
} from "@/test-support/private-agent-execution";
import { withSelectedHostCase } from "@/test-support/selected-host-case";

const question = (text: string): ConversationPreviewRequest => ({
  kind: "new",
  scope: { kind: "general" },
  references: [],
  question: text,
});

async function start(db: Db, actor: ConversationActor, text: string) {
  const intent = question(text);
  const { proof } = await previewConversation(db, actor, intent);
  return (await sendConversation(db, actor, randomUUID(), { intent, proof }))
    .receipt;
}

it("IT-EDGE-PAC-05 stops an issued turn on disable, retires a detached queue and isolates a same-name replacement", async () => {
  await withSelectedHostCase("private_lifetime", async ({ database, root }) => {
    const db: Db = database.db;
    const { pool } = database;
    const { actor, fake } = await seedConversationAdmission(database, root);
    const { projectId, agentId, userId } = actor;
    const target = { projectId, agentId, actorUserId: userId };
    const review = async () => (await readBindingImpact(db, target)).guard;
    const change = async (enabled: boolean) =>
      updateAgentLink(
        { ...target, review: await review(), patch: { enabled } },
        db,
      );
    scriptConversationHost(fake);
    const active = await start(db, actor, "PRIVATE old session");
    scriptAgentTurn(fake, { text: JSON.stringify(privateReply) });
    await runPrivateQuestion(database, active.turnId);
    await change(false);
    await recoverConversationTurns(db);
    expect(await turnReceipt(db, active.turnId)).toMatchObject({
      disposition: "cancelled",
      runStatus: "Abandoned",
    });
    const detail = (conversationId: string) =>
      getConversation(
        db,
        { projectId, agentId, userId, conversationId },
        () => ({ limit: 10 }),
      );
    expect(await detail(active.conversationId)).toMatchObject({
      conversation: { readOnly: true, attachmentState: "disabled" },
      actions: [],
    });
    await change(true);
    const pending = await start(db, actor, "PRIVATE detached turn");
    const owner = {
      projectId,
      agentId,
      userId,
      conversationId: pending.conversationId,
    };
    await detachAgent({ ...target, review: await review() }, db);
    await recoverConversationTurns(db);
    const stopped = await turnReceipt(db, pending.turnId);
    expect(stopped).toMatchObject({
      disposition: "cancelled",
      runStatus: "Abandoned",
      released: true,
    });
    expect(await detail(owner.conversationId)).toMatchObject({
      conversation: { readOnly: true, attachmentState: "detached" },
      turns: { items: [{ question: "PRIVATE detached turn", actions: [] }] },
      actions: [],
    });
    await expect(
      updateConversation(db, owner, {
        action: "archive",
        expectedVersion: stopped.version,
      }),
    ).rejects.toMatchObject({ details: { reason: "attachment_changed" } });
    const { linkId } = await attachAgent(
      { ...target, review: await review() },
      db,
    );
    expect(linkId).not.toBe(actor.agentLinkId);
    expect(await detail(owner.conversationId)).toMatchObject({
      conversation: { readOnly: true, attachmentState: "replaced" },
      actions: [],
    });
    await expect(
      previewConversation(db, actor, {
        kind: "append",
        scope: { kind: "general" },
        references: [],
        question: "Continue",
        conversationId: owner.conversationId,
        expectedVersion: stopped.version,
      }),
    ).rejects.toMatchObject({ details: { reason: "attachment_changed" } });
    const fresh = await start(db, actor, "Current session");
    const projected = await db.transaction((tx) =>
      buildAuthorizedPrompt(tx, fresh.turnId),
    );
    expect(projected.actor.agentLinkId).toBe(linkId);
    expect(projected.prompt).not.toContain("PRIVATE");
    expect(projected.prompt).toContain("Current session");
    expect(
      (
        await pool.query(
          "SELECT kind FROM execution_commands WHERE run_id=ANY($1::text[])",
          [[pending.turnId, fresh.turnId]],
        )
      ).rows,
    ).toEqual([]);
  });
}, 120_000);

it("IT-EDGE-PAC-05 allows explicit historical work on a fresh attachment without inheriting the old discussion or permissions", async () => {
  await withSelectedHostCase(
    "private_selected_history",
    async ({ database, root }) => {
      vi.stubEnv("AUTH_SECRET", randomUUID());
      await declareCurrentTestDatabaseWriter(database);
      const db: Db = database.db;
      const { pool } = database;
      const project = await seedOfflineAgentProject(database, root);
      const { projectId, userId, agentId, runnerId } = project;
      const {
        rows: [{ link, slug }],
      } = await pool.query<{ link: string; slug: string }>(
        `
      UPDATE agent_project_links l SET task_participation='manual' FROM projects p
        WHERE l.project_id=p.id AND p.id=$1 AND l.agent_id=$2 RETURNING l.id AS link,p.slug`,
        [projectId, agentId],
      );
      const { taskId, runId } = await seedAcceptedReport(
        database,
        {
          projectId,
          slug,
          runnerId,
          memberId: userId,
          reportAgentId: agentId,
          reportLinkId: link,
        },
        2,
      );
      const { actor } = await activateConversationAdmission(database, project);
      const target = { projectId, agentId, actorUserId: userId };
      const review = async () => (await readBindingImpact(db, target)).guard;
      const selected = { taskId, runId };
      const intent = {
        kind: "new" as const,
        scope: { kind: "completed_attempt" as const, ...selected },
        question: "Explain this historical result.",
        references: [],
      };
      const old = await previewConversation(db, actor, intent);
      const previous = await start(
        db,
        actor,
        "PRIVATE only in the previous discussion",
      );
      await detachAgent(
        { ...target, review: await review(), clearAssignedTasks: true },
        db,
      );
      await recoverConversationTurns(db);
      const { linkId } = await attachAgent(
        { ...target, review: await review() },
        db,
      );
      expect(linkId).not.toBe(link);
      const changed = "historical_attachment_changed";
      const fresh = await previewConversation(db, actor, intent);
      expect(fresh.limitations).toContain(changed);
      expect(
        fresh.sources.some(
          (source) => source.runId === runId && source.kind === "result",
        ),
      ).toBe(true);
      const now = Date.now();
      for (const scope of [
        { kind: "settled_run" as const, ...selected },
        {
          kind: "comparison" as const,
          pairs: [selected],
          from: new Date(now - 86400000).toISOString(),
          to: new Date(now + 86400000).toISOString(),
        },
      ]) {
        const checked = await previewConversation(db, actor, {
          ...intent,
          scope,
        });
        expect(checked.limitations).toContain(changed);
        if (scope.kind === "comparison")
          expect(checked.limitations).toContain("no_demonstrated_recurrence");
      }
      await expect(
        sendConversation(db, actor, randomUUID(), { intent, proof: old.proof }),
      ).rejects.toMatchObject({ details: { reason: "preview_mismatch" } });
      const { receipt } = await sendConversation(db, actor, randomUUID(), {
        intent,
        proof: fresh.proof,
      });
      expect(receipt.conversationId).not.toBe(previous.conversationId);
      const load = () =>
        db.transaction((tx) => buildAuthorizedPrompt(tx, receipt.turnId));
      const current = await load();
      expect(current.actor.agentLinkId).toBe(linkId);
      expect(current.prompt).toContain("Retained findings");
      expect(current.prompt).not.toContain("PRIVATE");
      expect(
        current.packet.sources.some((source) => source.kind === "memory"),
      ).toBe(false);
      await pool.query(
        `UPDATE runs SET knowledge_access='{"schemaVersion":1,"state":"unknown","generation":1,"restrictions":[]}' WHERE id=$1`,
        [runId],
      );
      await expect(load()).rejects.toMatchObject({
        details: { reason: "conversation_resource_not_found" },
      });
    },
  );
}, 120_000);

it("IT-EDGE-PAC-05 requires fresh acknowledgement of the upgraded pin and stops affected work on lost trust or runner", async () => {
  await withSelectedHostCase("private_drift", async ({ database, root }) => {
    const db: Db = database.db;
    const { pool } = database;
    const { actor, runnerId } = await seedConversationAdmission(database, root);
    const intent = question("What is the current policy?");
    const old = await previewConversation(db, actor, intent);
    const queued = await start(db, actor, "Prior package question");
    const upgraded = join(root, "upgraded");
    const source = join("maister-agents", "coder.md");
    await mkdir(join(upgraded, "maister-agents"), { recursive: true });
    await writeFile(
      join(upgraded, source),
      (await readFile(join(root, "package", source), "utf8")).replace(
        "Edit the assigned workspace.",
        "Follow the approved convention.",
      ),
    );
    const nextId = randomUUID();
    await pool.query(
      `INSERT INTO package_installs(id,source_url,name,version_label,resolved_revision,manifest,manifest_digest,installed_path,package_status,trust_status)
      SELECT $1,source_url,name,'v2','next-revision',manifest,'next',$2,package_status,trust_status FROM package_installs WHERE name='offline-qualification'`,
      [nextId, upgraded],
    );
    await pool.query(
      "UPDATE project_package_attachments SET package_install_id=$1 WHERE project_id=$2 AND package_name='offline-qualification'",
      [nextId, actor.projectId],
    );
    await expect(
      sendConversation(db, actor, randomUUID(), { intent, proof: old.proof }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "preview_mismatch" },
    });
    const cancelled = async (turnId: string) => {
      await recoverConversationTurns(db);
      expect(await turnReceipt(db, turnId)).toMatchObject({
        runStatus: "Abandoned",
        disposition: "cancelled",
        released: true,
      });
    };
    await cancelled(queued.turnId);
    const latest = await start(db, actor, "Upgrade acknowledged");
    const current = await db.transaction((tx) =>
      buildAuthorizedPrompt(tx, latest.turnId),
    );
    expect(current.profile.profile.packageInstallId).toBe(nextId);
    expect(current.prompt).toContain("Follow the approved convention.");
    await pool.query(
      "UPDATE package_installs SET trust_status='untrusted' WHERE id=$1",
      [nextId],
    );
    await cancelled(latest.turnId);
    await pool.query(
      "UPDATE package_installs SET trust_status='trusted' WHERE id=$1",
      [nextId],
    );
    const removed = await start(db, actor, "Runner removed");
    await pool.query(
      "UPDATE platform_acp_runners SET enabled=false WHERE id=$1",
      [runnerId],
    );
    await cancelled(removed.turnId);
    expect(
      (await pool.query("SELECT id FROM execution_commands")).rows,
    ).toEqual([]);
  });
}, 120_000);

it("IT-EDGE-PAC-05 gives operational, Flow, subagent and company-only personas no conversation execution", async () => {
  await withSelectedHostCase("private_kinds", async ({ database, root }) => {
    const { db, pool } = database;
    const { actor, profile } = await seedConversationAdmission(database, root);
    const file = join(root, "package", "maister-agents", "coder.md");
    await pool.query("UPDATE package_installs SET manifest=$1 WHERE id=$2", [
      {
        spec: {
          schemaVersion: 1,
          name: "offline-qualification",
          compat: { engine_min: OPERATIONAL_ENGINE_MIN },
          flows: [],
        },
        inventory: { skills: [], agents: [], platformAgents: ["coder"] },
      },
      profile.profile.packageInstallId,
    ]);
    const definition = await readFile(file, "utf8");
    const intent = question("Are you available?");
    for (const candidate of [
      definition.replace(
        "kind: code_delivery",
        "kind: operational\ncompletion: {contract: operational_v1}",
      ),
      definition.replace("mode: session", "mode: session\nflow: delivery"),
      definition
        .replace("mode: session", "mode: subagent")
        .replace("[manual]", "[flow]"),
    ]) {
      parseAgentDefinition(actor.agentId, candidate);
      await writeFile(file, candidate);
      await expect(
        previewConversation(db, actor, intent),
      ).rejects.toMatchObject({
        details: { reason: "unsupported_agent_kind" },
      });
    }
    const admin = await insertActivePrincipal(db, { role: "admin" });
    const grants = await createCompanyGrants(db, admin.id, {
      principalKind: "user",
      principalId: actor.userId,
      actions: ["specialists:manage", "specialists:read"],
      idempotencyKey: randomUUID(),
    });
    const specialist = definition.replace(
      "workspace: worktree",
      "workspace: none\nspecialist: {responsibilities: [Check systems], targetClasses: [stand]}",
    );
    await writeFile(file, specialist);
    const { guard } = await readBindingImpact(db, actor);
    await detachAgent({ ...actor, review: guard }, db);
    const created = await createCompanySpecialistBinding(
      db,
      actor.userId,
      actor.agentId,
      {
        owner: { kind: "company", companyId: grants.page.companyId },
        packageInstallId: profile.profile.packageInstallId,
        packageRevision: "fixture-revision",
        definitionSha256: agentDefinitionSha256(
          parseAgentDefinition(actor.agentId, specialist),
        ),
        configuration: {},
        grantActions: [],
        idempotencyKey: randomUUID(),
        enabled: true,
      },
    );
    expect(created.specialist.enabled).toBe(true);
    await expect(previewConversation(db, actor, intent)).rejects.toMatchObject({
      details: { reason: "conversation_resource_not_found" },
    });
    expect(
      (
        await pool.query(
          "SELECT id FROM execution_commands UNION ALL SELECT id FROM runs WHERE agent_conversation_id IS NOT NULL",
        )
      ).rows,
    ).toEqual([]);
  });
}, 120_000);

it("IT-EDGE-PAC-05 reaches a revoked owner beyond a full page of still valid Pending turns", async () => {
  await withSelectedHostCase("private_cursor", async ({ database, root }) => {
    const { db, pool } = database;
    const { actor } = await seedConversationAdmission(database, root);
    for (let i = 0; i < 9; i++) {
      const user = await insertActivePrincipal(db, { role: "member" });
      await addProjectMember(db, {
        projectId: actor.projectId,
        userId: user.id,
        role: "member",
      });
      await start(db, { ...actor, userId: user.id }, "Pending");
    }
    const {
      rows: [tail],
    } = await pool.query<{
      id: string;
      user_id: string;
    }>(`SELECT r.id,c.owner_user_id AS user_id FROM runs r
      JOIN project_agent_conversations c ON c.id=r.agent_conversation_id ORDER BY r.id DESC LIMIT 1`);
    await pool.query("UPDATE users SET account_status='disabled' WHERE id=$1", [
      tail.user_id,
    ]);
    const { recoverScheduledConversations } = await import("../recovery");
    await recoverScheduledConversations(db);
    expect((await turnReceipt(db, tail.id)).runStatus).toBe("Pending");
    await recoverScheduledConversations(db);
    expect(await turnReceipt(db, tail.id)).toMatchObject({
      released: true,
      disposition: "cancelled",
      runStatus: "Abandoned",
    });
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS active FROM runs WHERE agent_conversation_id IS NOT NULL AND status='Pending'",
        )
      ).rows[0].active,
    ).toBe(8);
  });
}, 120_000);
