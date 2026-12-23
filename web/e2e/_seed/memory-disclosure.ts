import type { Page, TestInfo } from "@playwright/test";

import { createHash, randomUUID } from "node:crypto";

import { expect } from "@playwright/test";
import { z } from "zod";

import { withE2EDb } from "./db";
import { loadBrowserBase, loadWorkbench } from "./fixtures";

type Fact = Readonly<{
  id: string;
  projectId: string;
  title: string;
  excerpt: string;
}>;
export type DisclosureSurface =
  "librarian" | "space_discussion" | "scratch" | "flow" | "agent";
const surfaces: readonly DisclosureSurface[] = [
  "librarian",
  "space_discussion",
  "scratch",
  "flow",
  "agent",
];

async function createFact(
  page: Page,
  projectId: string,
  label: string,
): Promise<Fact> {
  const marker = randomUUID();
  const title = `${label} ${marker}`;
  const excerpt = `Evidence for ${marker}`;
  const result = await page.request.post("/api/knowledge/records", {
    data: {
      owner: { kind: "project", projectId },
      kind: "lesson",
      title,
      content: excerpt,
      basis: "observed",
      idempotencyKey: marker,
    },
  });

  expect(result.status(), `Create fixture record in ${projectId}`).toBe(201);
  const { id } = z.object({ id: z.string().min(1) }).parse(await result.json());

  return { projectId, id, title, excerpt };
}

function snapshotItem(fact: Fact) {
  return {
    scope: "project",
    tier: "owned",
    itemId: fact.id,
    itemKey: `project:owned:${fact.id}`,
    ownerId: fact.projectId,
    recordId: fact.id,
    revision: 1,
    title: fact.title,
    excerpt: fact.excerpt,
    statusBadge: "note",
    kind: "lesson",
    sourceLabel: "Project",
    score: 1,
  };
}

export async function seedDisclosureHistory(page: Page, testInfo: TestInfo) {
  const { adminPassword, users } = loadBrowserBase();
  const workbench = loadWorkbench();
  const viewerId = randomUUID();
  const email = `disclosure-${viewerId}@example.test`;
  const visibleProjectId = randomUUID();
  const revokedProjectId = randomUUID();
  const ids = {
    viewerId,
    visibleProjectId,
    revokedProjectId,
    librarianTurn: randomUUID(),
    spaceTurn: randomUUID(),
    discussion: randomUUID(),
    scratch: randomUUID(),
    agent: randomUUID(),
    flow: randomUUID(),
    attempt: randomUUID(),
  };

  testInfo.annotations.push({
    type: "disclosure-fixture",
    description: JSON.stringify(ids),
  });

  const runProject = await withE2EDb(async (pool) => {
    const {
      rows: [run],
    } = await pool.query<{ project_id: string }>(
      "SELECT project_id FROM runs WHERE id=$1",
      [workbench.runId],
    );

    if (!run) throw new Error("Missing E2E m22 source run");
    await pool.query(
      `INSERT INTO users(id,name,email,password_hash,role,account_status,must_change_password)
       SELECT $1,'Memory reader',$2,password_hash,'member','active',false FROM users WHERE id=$3`,
      [viewerId, email, users.admin.id],
    );
    for (const id of [visibleProjectId, revokedProjectId]) {
      const slug = `disclosure-${id}`;

      await pool.query(
        "INSERT INTO projects(id,name,slug,repo_path,task_key,brain_enabled) VALUES($1,$2,$2,$3,$4,true)",
        [id, slug, `/tmp/${slug}`, `MC${id.slice(0, 7).toUpperCase()}`],
      );
    }
    for (const id of [visibleProjectId, revokedProjectId, run.project_id]) {
      await pool.query(
        "INSERT INTO project_members(id,project_id,user_id,role) VALUES($1,$2,$3,'member')",
        [randomUUID(), id, viewerId],
      );
    }

    return run.project_id;
  });

  const context = page.context();

  await context.clearCookies();
  const signIn = await context.newPage();

  try {
    await signIn.goto("/login");
    await signIn.locator('input[name="email"]').fill(email);
    await signIn.locator('input[name="password"]').fill(adminPassword);
    await signIn.locator('form button[type="submit"]').click();
    await expect(signIn).toHaveURL(/\/work$/, { timeout: 45_000 });
  } finally {
    await signIn.close();
  }
  const personalContent = `Personal preference ${viewerId}`;
  const personalResponse = await page.request.post("/api/librarian/memory", {
    data: { kind: "preference", scope: "general", content: personalContent },
  });

  expect(personalResponse.status()).toBe(201);
  const { item: personal } = z
    .object({ item: z.object({ id: z.string(), revision: z.number() }) })
    .parse(await personalResponse.json());
  const revoked = await createFact(page, revokedProjectId, "Restricted source");
  const facts = new Map<DisclosureSurface, Fact>();

  for (const surface of surfaces)
    facts.set(surface, await createFact(page, visibleProjectId, surface));
  const conversationResponse = await page.request.get(
    "/api/librarian/conversation",
  );

  expect(conversationResponse.ok()).toBe(true);
  const { conversation, segment } = z
    .object({
      conversation: z.object({ id: z.string() }),
      segment: z.object({ id: z.string() }),
    })
    .parse(await conversationResponse.json());

  await withE2EDb(async (pool) => {
    const client = await pool.connect();

    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO librarian_turns (id,conversation_id,segment_id,variant,status,ended_at)
        VALUES($1,$2,$3,'owner_message','completed',now())`,
        [ids.librarianTurn, conversation.id, segment.id],
      );
      await client.query(
        `WITH turn_seq AS (
        UPDATE librarian_conversations SET last_seq=last_seq+1 WHERE id=$2 RETURNING last_seq)
        INSERT INTO librarian_messages(id,conversation_id,segment_id,seq,author_kind,body,delivery_state,turn_id)
        SELECT $1,$2,$3,last_seq,'librarian','Librarian fixture reply','processed',$4 FROM turn_seq`,
        [randomUUID(), conversation.id, segment.id, ids.librarianTurn],
      );
      const space = randomUUID();
      const question = randomUUID();
      const answer = randomUUID();

      await client.query(
        "INSERT INTO spaces(id,slug,name,created_by_user_id) VALUES($1,$2,'Memory space',$3)",
        [space, `memory-${space}`, viewerId],
      );
      await client.query(
        "INSERT INTO space_members(space_id,user_id,role) VALUES($1,$2,'owner')",
        [space, viewerId],
      );
      await client.query(
        `INSERT INTO space_discussions(id,scope_kind,space_id,title,created_by_user_id)
        VALUES($1,'space',$2,'Workspace discussion',$3)`,
        [ids.discussion, space, viewerId],
      );
      await client.query(
        `INSERT INTO space_discussion_messages(id,discussion_id,seq,role,author_user_id,scope_generation,context_epoch,body)
        VALUES($1,$2,1,'user',$3,1,1,'Review workspace knowledge')`,
        [question, ids.discussion, viewerId],
      );
      await client.query(
        `INSERT INTO space_discussion_turns(id,discussion_id,attempt_seq,status,scope_generation,context_epoch,trigger_message_id)
        VALUES($1,$2,1,'completed',1,1,$3)`,
        [ids.spaceTurn, ids.discussion, question],
      );
      await client.query(
        `INSERT INTO space_discussion_messages(id,discussion_id,seq,role,turn_id,scope_generation,context_epoch,body)
        VALUES($1,$2,2,'assistant',$3,1,1,'Workspace reply')`,
        [answer, ids.discussion, ids.spaceTurn],
      );
      // SSR resumes SSE at last_event_seq. A cursor without its event forces
      // a cursor_expired reset and unmounts the message during interaction.
      await client.query(
        `WITH emitted AS (
           INSERT INTO space_discussion_events
             (discussion_id,seq,event_type,change_kind,entity_id,scope_generation,context_epoch)
           VALUES ($1,1,'discussion.changed','message_created',$2,1,1),
                  ($1,2,'discussion.changed','turn_started',$3,1,1),
                  ($1,3,'discussion.changed','message_created',$4,1,1),
                  ($1,4,'discussion.changed','turn_settled',$3,1,1)
           RETURNING seq
         )
         UPDATE space_discussions SET last_event_seq=(SELECT max(seq) FROM emitted)
         WHERE id=$1`,
        [ids.discussion, question, ids.spaceTurn, answer],
      );

      await client.query(
        `INSERT INTO runs(id,project_id,task_id,flow_id,run_kind,status,flow_version,flow_revision,current_step_id)
        SELECT $1,project_id,task_id,flow_id,'flow','Done',flow_version,flow_revision,'implement' FROM runs WHERE id=$2`,
        [ids.flow, workbench.runId],
      );
      await client.query(
        `INSERT INTO node_attempts(id,run_id,node_id,node_type,attempt,status,started_at)
        VALUES($1,$2,'implement','ai_coding',1,'Succeeded',now())`,
        [ids.attempt, ids.flow],
      );
      await client.query(
        `INSERT INTO runs(id,project_id,run_kind,status,flow_version,agent_workspace)
        VALUES($1,$2,'agent','Done','v1','none')`,
        [ids.agent, runProject],
      );
      await client.query(
        `INSERT INTO runs(id,project_id,run_kind,status,flow_version,created_by_user_id)
        VALUES($1,$2,'scratch','Done','scratch',$3)`,
        [ids.scratch, runProject, viewerId],
      );
      await client.query(
        `INSERT INTO scratch_runs(run_id,project_id,created_by_user_id,initial_prompt,base_branch,base_commit,dialog_status)
        VALUES($1,$2,$3,'Check the release','main','deadbeef','Done')`,
        [ids.scratch, runProject, viewerId],
      );
      const scratchMessage = randomUUID();
      const dispatchKeys = { flow: randomUUID(), agent: randomUUID() };

      await client.query(
        `INSERT INTO run_messages(id,run_id,node_attempt_id,sequence,role,content,prompt_dispatch_key)
        VALUES ($1,$2,$3,1,'user','Flow request',$8),($4,$5,NULL,1,'user','Agent request',$9),($6,$7,NULL,1,'user','Check the release',NULL)`,
        [
          randomUUID(),
          ids.flow,
          ids.attempt,
          randomUUID(),
          ids.agent,
          scratchMessage,
          ids.scratch,
          dispatchKeys.flow,
          dispatchKeys.agent,
        ],
      );
      for (const [surface, visible] of facts) {
        const items = [
          snapshotItem(visible),
          snapshotItem(revoked),
          ...(surface === "librarian"
            ? [
                {
                  scope: "personal",
                  tier: "personal",
                  ownerId: viewerId,
                  recordId: personal.id,
                  itemId: personal.id,
                  itemKey: `personal:${personal.id}`,
                  revision: personal.revision,
                  title: personalContent,
                  excerpt: personalContent,
                  statusBadge: "note",
                  kind: "preference",
                  score: 1,
                },
              ]
            : []),
        ];
        const runId =
          surface === "agent" || surface === "flow" || surface === "scratch"
            ? ids[surface]
            : null;

        const snapshotId = randomUUID();
        await client.query(
          `INSERT INTO brain_snapshots(id,project_id,run_id,node_attempt_id,librarian_turn_id,space_discussion_turn_id,scratch_message_id,scratch_turn_seq,
          surface,actor_type,actor_id,trigger,query,query_hash,retrieval_mode,embedding_model,returned_items,rendered_chars,scope_counts,ranker_version)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'user',$10,'ambient','fixture',$11,'lexical-only',NULL,$12,120,$13::jsonb,'hybrid-rrf-v2')`,
          [
            snapshotId,
            runId ? runProject : null,
            runId,
            surface === "flow" ? ids.attempt : null,
            surface === "librarian" ? ids.librarianTurn : null,
            surface === "space_discussion" ? ids.spaceTurn : null,
            surface === "scratch" ? scratchMessage : null,
            surface === "scratch" ? 1 : null,
            surface,
            viewerId,
            createHash("sha256").update("fixture").digest("hex"),
            JSON.stringify(items),
            JSON.stringify(
              surface === "librarian"
                ? { project: 2, personal: 1 }
                : { project: 2 },
            ),
          ],
        );
        if (surface === "agent" || surface === "flow") {
          await client.query(
            "INSERT INTO brain_snapshot_dispatches(snapshot_id,prompt_dispatch_key) VALUES ($1,$2)",
            [snapshotId, dispatchKeys[surface]],
          );
        }
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  });
  const before = await page.request.get(
    `/api/runs/${ids.agent}/memory-context`,
  );

  expect(before.status()).toBe(200);
  expect(
    (await before.text()).includes(revoked.title),
    "Initial source visibility",
  ).toBe(true);
  const removed = await withE2EDb((pool) =>
    pool.query(
      "DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",
      [revokedProjectId, viewerId],
    ),
  );

  expect(removed.rowCount).toBe(1);

  return { ids, revoked, facts, personal, personalContent };
}
