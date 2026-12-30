import type { EvidenceWitness } from "../inputs";
import type { StartedPostgresTestDb } from "@/test-support/pg-container";
import type { Db } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";

import { expect, it } from "vitest";

import { parseAgentMemoryMutation } from "@/lib/agent-memory-vault/commands";
import {
  stageProjectAgentMemory,
  settleMemoryInjection,
} from "@/lib/agent-memory-vault/injection";
import { agentMemoryVaultLimits } from "@/lib/agent-memory-vault/limits";
import { MEMORY_INDEX } from "@/lib/agent-memory-vault/paths";
import { prepareHumanProjectVault } from "@/lib/agent-memory-vault/project-access";
import { redactMemoryRevision } from "@/lib/agent-memory-vault/redaction";
import { applyVaultMutation } from "@/lib/agent-memory-vault/store";
import { mintAssignment } from "@/lib/execution-host/assignments";
import { seedCompletedAgentAttempt } from "@/test-support/agent-completion";
import { seedLocalHost } from "@/test-support/execution-host-seed";
import { seedActiveUser } from "@/test-support/librarian-seed";
import { withSelectedHostCase } from "@/test-support/selected-host-case";

import { memoryEvidence } from "../memory-evidence";

async function retainDispatch(
  database: StartedPostgresTestDb,
  runId: string,
  assignmentId: string,
  hostId: string,
  prompt: string,
) {
  const { pool, db } = database;
  const commandId = randomUUID();
  const key = `agent_turn:initial:${assignmentId}:0`;

  await pool.query(
    `INSERT INTO run_sessions(id,run_id,session_name) VALUES ($1,$2,'default')`,
    [assignmentId, runId],
  );
  await pool.query(
    `INSERT INTO run_session_incarnations
    (id,run_session_id,run_id,execution_host_id,execution_assignment_id,assignment_epoch,host_session_id,state,origin)
    VALUES ($1,$1,$2,$3,$1,1,$1,'exited','native')`,
    [assignmentId, runId, hostId],
  );
  await pool.query(
    `INSERT INTO execution_commands
    (id,run_id,execution_assignment_id,assignment_epoch,execution_host_id,kind,target_session_id,payload,
      max_attempts,owner_kind,owner_ref,logical_operation_key,request_schema,request_sha256,state,completed_at,
      application_state,completion_applied_at)
    VALUES ($1,$2,$3,1,$4,'session.prompt',$3,'{}',3,'agent_turn',$5,$6,'maister.command.request.v1',
      repeat('a',64),'succeeded',now(),'applied',now())`,
    [
      commandId,
      runId,
      assignmentId,
      hostId,
      {
        version: 1,
        variant: "initial",
        runId,
        assignmentId,
        assignmentEpoch: 1,
        runSessionId: assignmentId,
        incarnationId: assignmentId,
        turnId: assignmentId,
        promptOrdinal: 0,
      },
      key,
    ],
  );
  await pool.query(
    `INSERT INTO agent_turns
    (id,run_id,ordinal,variant,logical_key,prompt,state,execution_assignment_id,assignment_epoch,
      run_session_id,incarnation_id,command_id,completed_at)
    VALUES ($1,$2,0,'initial',$3,$4,'applied',$1,1,$1,$1,$5,now())`,
    [assignmentId, runId, key, prompt, commandId],
  );
  await pool.query(
    `INSERT INTO run_messages
    (id,run_id,sequence,role,content,prompt_dispatch_key,delivery)
    VALUES ($1,$2,1,'user',$3,$4,'prompted')`,
    [randomUUID(), runId, prompt, key],
  );
  const writer: Db = db;

  await writer.transaction((tx) =>
    settleMemoryInjection(tx, runId, assignmentId, commandId),
  );

  return key;
}

it("retains the exact dispatched index and path only while both principals can read them", async () => {
  await withSelectedHostCase("memory_evidence", async ({ database }) => {
    const { db, pool } = database;
    const anchor = await seedCompletedAgentAttempt(database);
    const { agentId, projectId, agentLinkId, runId, taskId, userId } = anchor;
    const admin = await seedActiveUser(db, { role: "admin" });
    const read = (selected?: readonly EvidenceWitness[]) =>
      memoryEvidence(db, anchor, selected);

    await pool.query("INSERT INTO agent_memory_cutover(generation) VALUES (1)");
    await pool.query(
      "UPDATE agent_project_links SET memory_enabled=true WHERE id=$1",
      [agentLinkId],
    );
    expect(await read()).toEqual([]);
    expect(
      (await pool.query("SELECT id FROM agent_memory_vaults")).rowCount,
    ).toBe(0);
    const prepare = prepareHumanProjectVault({
      userId: admin,
      agentId,
      slug: anchor.primary.slug,
      action: "editSettings",
    });

    async function write(change: Record<string, unknown>) {
      const result = await applyVaultMutation(
        db,
        parseAgentMemoryMutation({ ...change, requestKey: randomUUID() }),
        prepare,
        agentMemoryVaultLimits(),
      );

      if (result.status !== "applied")
        throw new Error("Expected committed memory");

      return result.affected[0]!;
    }
    const create = (path: string, file_text: string) =>
      write({
        command: "create",
        path,
        file_text,
        ifHash: null,
        ifRevisionId: null,
      });
    const index = await create(MEMORY_INDEX, "Use staged deployment");
    const path = await create(
      "/memories/notes/release.md",
      "Body omitted from dispatch",
    );
    const { id: hostId } = await seedLocalHost(db);
    const writer: Db = db;
    const assignment = await writer.transaction((tx) =>
      mintAssignment(tx, { runId, hostId, reason: "launch" }),
    );
    const staged = await stageProjectAgentMemory(
      db,
      { runId, agentId, projectId, sessionKey: assignment.id },
      false,
    );

    if (staged.mode !== "vault" || !staged.text)
      throw new Error("Expected a staged memory manifest");
    expect(await read()).toEqual([]);
    const key = await retainDispatch(
      database,
      runId,
      assignment.id,
      hostId,
      staged.text,
    );
    const edited = await write({
      command: "str_replace",
      path: MEMORY_INDEX,
      old_str: "staged",
      new_str: "immediate",
      ifRevisionId: index.revisionId,
      ifHash: index.hash,
    });
    const items = await read();

    expect(items).toMatchObject([
      {
        kind: "memory",
        sourceId: index.noteId,
        revision: index.revisionId,
        excerpt: "Use staged deployment",
        memoryEvidence: ["available", "injected"],
        restrictions: [
          {
            kind: "agent_vault_revision_v1",
            revisionId: index.revisionId,
            contentSha256: index.hash,
          },
        ],
      },
      {
        kind: "memory",
        sourceId: path.noteId,
        revision: path.revisionId,
        excerpt: path.path,
        memoryEvidence: ["available"],
      },
    ]);
    expect(JSON.stringify(items)).not.toMatch(
      /Body omitted|immediate|consulted|applied/,
    );
    const witness: EvidenceWitness = {
      kind: "memory",
      taskId,
      runId,
      sourceId: index.noteId,
      revision: index.revisionId,
      handle: "E1",
      sha256: null,
    };

    expect(await read([witness])).toEqual([items[0]]);
    expect(await read([{ ...witness, revision: edited.revisionId }])).toEqual(
      [],
    );
    expect(await read([{ ...witness, runId: randomUUID() }])).toEqual([]);
    expect(
      await memoryEvidence(db, {
        ...anchor,
        agentLinkId: anchor.worktreeLinkId,
      }),
    ).toEqual([]);
    await pool.query(
      "UPDATE run_messages SET prompt_dispatch_key='different' WHERE run_id=$1",
      [runId],
    );
    expect(await read([witness])).toEqual([]);
    await pool.query(
      "UPDATE run_messages SET prompt_dispatch_key=$2 WHERE run_id=$1",
      [runId, key],
    );
    await pool.query(
      "UPDATE agent_project_links SET memory_enabled=false WHERE id=$1",
      [agentLinkId],
    );
    expect(await read([witness])).toEqual([]);
    await pool.query(
      "UPDATE agent_project_links SET memory_enabled=true WHERE id=$1",
      [agentLinkId],
    );
    await pool.query(
      "UPDATE project_members SET role='viewer' WHERE user_id=$1",
      [userId],
    );
    expect(await read([witness])).toEqual([]);
    await pool.query(
      "UPDATE project_members SET role='member' WHERE user_id=$1",
      [userId],
    );
    expect(await read([witness])).toEqual([items[0]]);
    await redactMemoryRevision(db, admin, index.revisionId, {
      reason: "Withdraw old text",
      requestKey: randomUUID(),
    });
    expect(await read([witness])).toEqual([]);
    expect(await read()).toEqual([items[1]]);
  });
}, 120_000);
