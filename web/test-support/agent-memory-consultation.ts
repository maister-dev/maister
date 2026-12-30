import type { StartedPostgresTestDb } from "./pg-container";
import type { Db } from "@/lib/execution-host/db";
import type { TokenActor } from "@/lib/tokens/verify";
import type { PrepareVaultAccess } from "@/lib/agent-memory-vault/store";

import { randomUUID } from "node:crypto";

import { executionMemoryRead } from "@/lib/agent-memory-vault/http";
import { searchMemory } from "@/lib/agent-memory-vault/search";
import { executionEvents, executionEventStreams } from "@/lib/db/schema";

/** Bind a dispatched primary prompt to its actual assignment and host event stream. */
export async function seedMemoryPrompt(
  database: StartedPostgresTestDb,
  runId: string,
  hostId: string,
  id: string,
  prompt = "question",
) {
  const db: Db = database.db;
  const commandId = randomUUID();
  const key = `agent_turn:initial:${id}:0`;

  await database.pool.query(
    "INSERT INTO run_sessions(id,run_id,session_name) VALUES ($1,$2,'default')",
    [id, runId],
  );
  await database.pool.query(
    `INSERT INTO run_session_incarnations
      (id,run_session_id,run_id,execution_host_id,execution_assignment_id,assignment_epoch,host_session_id,state,origin)
      VALUES($1,$1,$2,$3,$1,1,$1,'active','native')`,
    [id, runId, hostId],
  );
  await database.pool.query(
    `INSERT INTO execution_commands
      (id,run_id,execution_assignment_id,assignment_epoch,execution_host_id,kind,target_session_id,payload,
      max_attempts,owner_kind,owner_ref,logical_operation_key,request_schema,request_sha256,state,attempts)
      VALUES ($1,$2,$3,1,$4,'session.prompt',$3,'{}',3,'agent_turn',$5,$6,'maister.command.request.v1',
      repeat('a',64),'accepted',1)`,
    [
      commandId,
      runId,
      id,
      hostId,
      {
        version: 1,
        variant: "initial",
        runId,
        assignmentId: id,
        assignmentEpoch: 1,
        runSessionId: id,
        incarnationId: id,
        turnId: id,
        promptOrdinal: 0,
      },
      key,
    ],
  );
  await database.pool.query(
    `INSERT INTO agent_turns
      (id,run_id,ordinal,variant,logical_key,prompt,state,execution_assignment_id,assignment_epoch,run_session_id,incarnation_id,command_id)
      VALUES ($1,$2,0,'initial',$3,$5,'dispatched',$1,1,$1,$1,$4)`,
    [id, runId, key, commandId, prompt],
  );
  const bootId = randomUUID(),
    streamId = randomUUID();

  await db.insert(executionEventStreams).values({
    id: streamId,
    executionHostId: hostId,
    streamId,
    lastBootId: bootId,
  });
  const event = async (
    seq: number,
    call: string,
    proof: string | null,
    result: unknown,
    status = "completed",
  ) => {
    const [stored] = await db
      .insert(executionEvents)
      .values({
        id: randomUUID(),
        runId,
        source: "host",
        executionHostId: hostId,
        executionAssignmentId: id,
        assignmentEpoch: 1,
        // Lifecycle binds created/terminal events. Ordinary updates carry the
        // exact host session, command and assignment fence instead.
        runSessionIncarnationId: null,
        hostSessionId: id,
        hostBootId: bootId,
        eventStreamId: streamId,
        hostSequence: BigInt(seq),
        runSequence: BigInt(seq),
        envelopeVersion: 1,
        ingestDisposition: "accepted",
        eventType: "session.update",
        payloadSchema: "maister.session.update.v1",
        occurredAt: new Date(),
        payload: {
          sessionName: "default",
          sourceCommandId: commandId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: call,
            status,
            rawOutput: {
              content: [{ type: "text", text: JSON.stringify(result) }],
              _meta: { httpStatus: 200, maisterMemoryReceipt: proof },
            },
          },
        },
      })
      .returning();

    return stored;
  };

  return { event, commandId, key };
}

export async function readDeploymentSearch(
  db: Db,
  request: Request,
  actor: TokenActor,
  prepare: PrepareVaultAccess,
) {
  const response = await executionMemoryRead(db, request, actor, "search", () =>
    searchMemory(db, { q: "deployment", mode: "lexical", limit: 5 }, prepare),
  );

  return {
    search: (await response.json()) as Awaited<ReturnType<typeof searchMemory>>,
    searchProof: response.headers.get("X-Maister-Memory-Receipt"),
  };
}
