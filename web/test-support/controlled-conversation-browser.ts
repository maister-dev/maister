/** Disposable Playwright Web process only. The test host supplies wire receipts,
 * never installed scope evidence. The supervisor ACP client and mock peer
 * exchange the actual admitted prompt after the browser observes the queue.
 */
// Establish Next's normal storage before importing any of the server readers.
import "next/dist/server/node-environment-baseline.js";
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { clearInterval, setInterval } from "node:timers";

import { sql } from "drizzle-orm";
import { z } from "zod";

import {
  createDbNotificationClient,
  getDb,
  registerDbShutdown,
} from "@/lib/db/client";
import { resolveConversationProfile } from "@/lib/agent-conversations/profile";
import { releaseSettledConversation } from "@/lib/agent-conversations/settlement";
import { isMaisterError } from "@/lib/errors";
import { getCommand } from "@/lib/execution-host/commands";
import { requireConversationHostIsolation } from "@/lib/execution-host/conversation-host-isolation";
import { findActiveLocalHost } from "@/lib/execution-host/hosts";
import { ensureLocalExecutionHost } from "@/lib/execution-host/registrar";
import { promoteNextPending } from "@/lib/scheduler";

import { exerciseConversationAnswer } from "../../supervisor/src/__tests__/_fixtures/conversation-acp";

import { completeCommand } from "./private-workspace-retirement";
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
const { hostId } = await fakeExecutionHosts(db, { fake });
const retire = scriptConversationHost(fake);

// The controlled Web disables the scheduler. Re-register through the same
// owner as the system sweep before the direct runner's 60 s proof expires.
async function renewControlledHost(): Promise<void> {
  const registration = await ensureLocalExecutionHost({
    db,
    transport: fake.transport,
  });

  if (
    registration.status !== "registered" ||
    registration.action !== "touch" ||
    registration.host.id !== hostId
  )
    throw new Error("Controlled execution host registration changed");
  await requireConversationHostIsolation(
    db,
    hostId,
    profile.resolution.isolationDecision,
  );
}

await renewControlledHost();
let renewal: Promise<void> | undefined;
const refresh = setInterval(() => {
  if (renewal) return;
  renewal = renewControlledHost().then(
    () => {
      renewal = undefined;
    },
    (error: unknown) => {
      process.stderr.write(
        JSON.stringify({
          event: "controlled-host-renewal-failed",
          code: isMaisterError(error) ? error.code : "CRASH",
        }) + "\n",
      );
      process.exit(1);
    },
  );
}, 20_000).unref();

registerDbShutdown(async () => {
  clearInterval(refresh);
  await renewal;
});

// A review needs a released turn. Observe real disposal commands for this
// exact controlled Run and acknowledge only its empty-workspace operations.
async function retireControlledTurn(id: string): Promise<void> {
  const host = await findActiveLocalHost(db);

  if (
    !host ||
    host.hostKey !== hostKey ||
    (await retire(db, host, id)) !== "retired"
  )
    throw new Error("Missing controlled isolation retirement");
  fake.transport.getWorkspaceCommandReceipt = async () => null;
  fake.transport.sendWorkspacePreparation = async () => {
    throw new Error("Unexpected workspace preparation during retirement");
  };
  fake.transport.sendRetainedWorkspaceCommand = async ({ command }) => {
    const row = await getCommand(db, command.id);

    if (
      !row ||
      row.runId !== id ||
      row.kind !== command.kind ||
      !["workspace.preserve", "workspace.release"].includes(row.kind)
    )
      throw new Error("Unexpected controlled retirement command");
    await completeCommand(db, row);
  };
  if (!(await releaseSettledConversation(db, id)))
    throw new Error("Controlled workspace retirement incomplete");
}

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
  listener.once("notification", async (message) => {
    if (
      message.channel !== "controlled_browser_retire" ||
      message.payload !== id
    )
      throw new Error(
        "Expected the same controlled private Run for retirement",
      );
    await retireControlledTurn(id);
  });
  await listener.query("LISTEN controlled_browser_retire");
  await promoteNextPending({ pool: "agent", db });
});
await listener.query("LISTEN controlled_browser_workspace");
registerDbShutdown(() => listener.end());
