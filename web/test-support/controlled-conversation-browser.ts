/** Disposable Playwright Web process only. The test host supplies wire receipts,
 * never installed scope evidence. The supervisor ACP client and mock peer
 * exchange the actual admitted prompt after the browser observes the queue.
 */
// Establish Next's normal storage before importing any of the server readers.
import "next/dist/server/node-environment-baseline.js";
import { randomUUID } from "node:crypto";
import { basename } from "node:path";

import { sql } from "drizzle-orm";
import { z } from "zod";

import {
  createDbNotificationClient,
  getDb,
  registerDbShutdown,
} from "@/lib/db/client";
import { resolveConversationProfile } from "@/lib/agent-conversations/profile";
import { promoteNextPending } from "@/lib/scheduler";

import { exerciseConversationAnswer } from "../../supervisor/src/__tests__/_fixtures/conversation-acp";

import {
  createFakeExecutionHost,
  fakeExecutionHosts,
  scriptAgentTurn,
} from "./fake-execution-host";
import {
  conversationDiagnostics,
  controlledConversationCapabilities,
  completeConversationWorkspace,
  scriptConversationHost,
} from "./controlled-conversation-host";

const dbName = basename(process.env.MAISTER_RUNTIME_ROOT ?? "");
const hostKey = process.env.MAISTER_SELECTED_EXECUTION_HOST_KEY;

if (
  !process.env.MAISTER_TEST_WORKTREE_INVOCATION_ID ||
  !hostKey ||
  !/^private_receipt_[a-f0-9]{32}$/.test(dbName) ||
  new URL(process.env.DB_URL ?? "").pathname !== "/" + dbName ||
  process.env.MAISTER_SUPERVISOR_URL !== "http://127.0.0.1:1"
)
  throw new Error("Controlled ACP requires a dedicated private test process");

const db = getDb();
const {
  rows: [actor],
} = await db.execute<{
  projectId: string;
  userId: string;
  agentId: string;
  agentLinkId: string;
}>(sql`
SELECT c.project_id AS "projectId",c.owner_user_id AS "userId",c.source_agent_id AS "agentId",c.agent_link_id AS "agentLinkId"
FROM project_agent_conversations c WHERE current_database()=${dbName} AND NOT EXISTS(SELECT FROM execution_hosts)
`);

if (!actor)
  throw new Error(
    "Expected a new private receipt database without any registered host",
  );

const storeId = randomUUID();
const fake = createFakeExecutionHost({ hostKey, storeId });
const capabilities = await controlledConversationCapabilities(fake, storeId);

fake.transport.capabilities = async () => capabilities;
const profile = await resolveConversationProfile(db, actor);

fake.setDiagnostics(conversationDiagnostics(hostKey, profile));
await fakeExecutionHosts(db, { fake });
scriptConversationHost(fake);
fake.setPromptBehavior(async ({ envelope }) => {
  const { events, pending, aborts } = await exerciseConversationAnswer(
    envelope.payload.prompt,
  );
  const updates = events.filter((event) => event.type === "session.update");

  if (pending || aborts.length || updates.length !== 1)
    throw new Error(
      "Controlled conversation did not return exactly one ACP message",
    );
  const answer = z
    .strictObject({
      sessionUpdate: z.literal("agent_message_chunk"),
      content: z.object({ type: z.literal("text"), text: z.string() }),
    })
    .parse(updates[0].update);

  scriptAgentTurn(fake, { text: answer.content.text });

  return { stopReason: "end_turn", meta: null };
});

// C1 reserves the empty workspace. Release its controlled completion only once,
// after the real POST has committed and the owner can see the queued turn.
const listener = createDbNotificationClient("private-conversation-browser");

await listener.connect();
listener.once("notification", async ({ payload }) => {
  const id = z.uuid().parse(payload);
  const turn = await db.execute(sql`
    SELECT FROM project_agent_conversation_turns t JOIN runs r ON r.id=t.run_id
    WHERE r.id=${id} AND r.project_id=${actor.projectId} AND r.agent_conversation_id=t.conversation_id
      AND r.status='Pending' AND t.disposition='queued' AND r.task_id IS NULL`);

  if (turn.rowCount !== 1)
    throw new Error("Expected an admitted private queued Run");
  await completeConversationWorkspace({ db }, id);
  await promoteNextPending({ pool: "agent", db });
});
await listener.query("LISTEN controlled_browser_workspace");
registerDbShutdown(() => listener.end());
