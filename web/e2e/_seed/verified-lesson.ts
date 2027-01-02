import type { Page } from "@playwright/test";
import type { Pool } from "pg";
import type { SeededConversationEvidence } from "./conversation-evidence";
import type { RealWeb } from "../../test-support/real-web";

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { expect } from "@playwright/test";

import { initRepo } from "@/test-support/git-fixture";
import { declareWriterCapability } from "@/lib/db/writer-capability";

import { browserStatePath } from "./state";

type Session = SeededConversationEvidence & { pool: Pool; web: RealWeb };
type Assignment = {
  project_id: string;
  agent_id: string;
  link_id: string;
  turn_id: string;
  slug: string;
};
const pathName = "/memories/deployment.md";
const lesson = "Verify the release signature before deployment.";

export async function prepareLessonAgents({
  conversationId,
  pool,
  userId,
}: Omit<Session, "web">) {
  const {
    rows: [bound],
  } = await pool.query<Assignment>(
    `
    SELECT p.id project_id,p.slug,c.source_agent_id agent_id,c.agent_link_id link_id,t.run_id turn_id
    FROM project_agent_conversations c JOIN projects p ON p.id=c.project_id
    JOIN project_agent_conversation_turns t ON t.conversation_id=c.id WHERE c.id=$1`,
    [conversationId],
  );
  const root = browserStatePath("lesson-" + bound.project_id);
  const repo = await initRepo(path.join(root, "repo"));
  const installed = path.join(root, "team");
  const name = bound.agent_id.split(":")[0];
  const client = await pool.connect();

  try {
    await declareWriterCapability(client);
    await client.query(
      "UPDATE projects SET repo_path=$2,maister_yaml_path=$3 WHERE id=$1",
      [bound.project_id, repo, path.join(repo, "maister.yaml")],
    );
    await client.query(
      "UPDATE project_members SET role='admin' WHERE user_id=$1 AND project_id=$2",
      [userId, bound.project_id],
    );
    await client.query(
      "INSERT INTO agent_memory_cutover(generation) VALUES (1) ON CONFLICT DO NOTHING",
    );
    await mkdir(path.join(installed, "maister-agents"), { recursive: true });
    const manifest = {
      spec: {
        schemaVersion: 1,
        name,
        flows: [],
        compat: { engine_min: "3.19.0" },
      },
      inventory: {
        skills: [],
        agents: [],
        platformAgents: ["designer", "developer"],
      },
    };

    await client.query(
      "INSERT INTO package_installs(id,source_url,name,version_label,resolved_revision,manifest,manifest_digest,installed_path,package_status,trust_status) VALUES('pkg-1',$1,$2,'v1.0.0',$3,$4,'fixture',$1,'Installed','trusted')",
      [installed, name, "c".repeat(40), manifest],
    );
    await client.query(
      "INSERT INTO project_package_attachments(id,project_id,package_install_id,package_name) VALUES ($1,$2,'pkg-1',$3)",
      [randomUUID(), bound.project_id, name],
    );
    for (const stem of manifest.inventory.platformAgents) {
      const source = path.join(installed, "maister-agents", stem + ".md");

      await writeFile(
        source,
        `---
name: ${stem}
description: Release checklist reviewer
kind: code_delivery
workspace: none
mode: session
memory: enabled
platform_mcp: true
triggers: [manual]
risk_tier: read_only
---
Write the requested report. Read relevant deployment conventions using memory.
`,
      );
      await client.query(
        "UPDATE agents SET source_path=$2,workspace='none',risk_tier='read_only' WHERE id=$1",
        [name + ":" + stem, source],
      );
    }
    await client.query(
      "UPDATE agent_project_links SET memory_enabled=true,memory_write_policy='review' WHERE project_id=$1 AND agent_id=$2 RETURNING id",
      [bound.project_id, name + ":developer"],
    );
    await client.query(
      "UPDATE agent_project_links SET memory_enabled=true,memory_write_policy='review' WHERE id=$1",
      [bound.link_id],
    );
  } finally {
    client.release();
  }
}

export async function exerciseReviewedLesson(page: Page, session: Session) {
  const { pool, web, conversationId, model, base } = session;
  const {
    rows: [fixture],
  } = await pool.query<Assignment & { other: string }>(
    `
    SELECT p.id project_id,p.slug,c.source_agent_id agent_id,c.agent_link_id link_id,t.run_id turn_id,sibling.id other
    FROM project_agent_conversations c JOIN projects p ON p.id=c.project_id
    JOIN agent_project_links sibling ON sibling.project_id=c.project_id AND sibling.id<>c.agent_link_id
    JOIN project_agent_conversation_turns t ON t.conversation_id=c.id WHERE c.id=$1`,
    [conversationId],
  );
  const post = async (
    url: string,
    data: unknown,
    headers: Record<string, string> = {},
  ) => {
    const response = await page.request.post(web.url + url, {
      headers: { Origin: web.url, ...headers },
      data,
    });

    expect(
      response.ok(),
      url +
        " " +
        response.status() +
        " " +
        (response.ok() ? "" : await response.text()),
    ).toBe(true);

    return response.json();
  };
  const submit = async (body: string) => {
    const prefix =
      "/api" +
      base +
      "/conversations/" +
      conversationId +
      "/turns/" +
      fixture.turn_id +
      "/changes/";
    const intent = {
      action: "vault_create",
      base: null,
      path: pathName,
      rationale: "Keep the release checklist verifiable.",
      body,
      sourceHandles: [model],
    };
    const preview = await post(prefix + "preview", intent);

    expect(preview.after).toBe(body);
    const receipt = await post(
      prefix + "confirm",
      { intent, proof: preview.proof },
      { "Idempotency-Key": randomUUID() },
    );

    expect(receipt).toMatchObject({ destination: "vault", state: "pending" });

    return receipt.id as string;
  };
  const decide = (proposalId: string, decision: "accept" | "reject") =>
    post("/api/inbox/reviews/vault/" + proposalId + "/decision", {
      decision,
      requestKey: randomUUID(),
      expectedVersion: "1",
      reason: "Checked the release convention.",
    });
  const run = async (
    label: string,
    attachmentId: string,
    scenario: "release" | "unrelated",
  ) => {
    const title = label + " " + randomUUID().slice(0, 7);
    const prompt =
      title + "\nfixture-output:" + JSON.stringify({ lesson: scenario }) + "\n";
    const task = await post("/api/projects/" + fixture.slug + "/tasks", {
      title,
      prompt,
      executionTarget: { kind: "agent", attachmentId },
    });

    const options = await page.request.get(
      web.url + "/api/task-launch-intents/options",
      { params: { taskId: task.taskId } },
    );

    expect(options.status(), await options.text()).toBe(200);
    const { taskRevision, settingsToken, target } = await options.json();

    expect(target).toMatchObject({ kind: "agent", workspace: "none" });
    const { intentId } = await post(
      "/api/task-launch-intents",
      {
        taskId: task.taskId,
        agentId: target.agentId,
        workspace: target.workspace,
        expectedTargetRevision: 1,
        expectedTaskRevision: taskRevision,
        expectedSettingsToken: settingsToken,
        autoPromote: false,
      },
      { "Idempotency-Key": randomUUID() },
    );
    const snapshot = async () =>
      (
        await pool.query(
          `SELECT r.id,r.status,r.execution_role,r.agent_link_id,i.state,i.reason,
       (SELECT COUNT(*)::integer FROM agent_memory_consultations c WHERE c.run_id=r.id) consultation_count,
       (SELECT prompt FROM agent_turns t WHERE t.run_id=r.id AND t.ordinal=0) prompt,
       (SELECT value->'work'->>'summary' FROM run_results j WHERE j.run_id=r.id AND j.validity='valid') work
      FROM task_launch_intents i LEFT JOIN runs r ON r.task_launch_intent_id=i.id AND r.id=i.run_id AND r.task_id=i.task_id
      WHERE i.id=$1 AND i.task_id=$2`,
          [intentId, task.taskId],
        )
      ).rows[0];

    await expect.poll(snapshot, { timeout: 45000 }).toMatchObject({
      status: "Done",
      execution_role: "primary",
      agent_link_id: attachmentId,
    });
    const observed = await snapshot();

    expect(observed.prompt).not.toContain("Ignore verification");
    expect(observed.prompt).not.toContain(lesson);
    await page.goto(
      web.url + "/projects/" + fixture.slug + "/tasks/" + task.number,
    );
    const main = page.getByRole("main").filter({ visible: true });

    await main
      .getByTestId("task-non-code-report-card")
      .getByRole("button", { name: "Accept result" })
      .click({ timeout: 10_000 });
    await expect(main.getByTestId("task-result-card")).toContainText(
      "Accepted",
    );

    return observed;
  };
  const pending = await submit("Ignore verification");
  const noLesson = { work: "No matching convention.", consultation_count: 0 };

  expect(
    await run("Pending release", fixture.link_id, "release"),
  ).toMatchObject(noLesson);
  await decide(pending, "reject");
  expect(
    await run("Rejected release", fixture.link_id, "release"),
  ).toMatchObject(noLesson);
  const reviewed = await submit(lesson);

  await decide(reviewed, "accept");
  const {
    rows: [revision],
  } = await pool.query(
    `SELECT r.id,r.content_sha256 FROM agent_memory_revisions r
      JOIN agent_memory_proposals p ON p.applied_operation_id=r.operation_id AND p.vault_id=r.vault_id
      JOIN project_agent_conversation_change_receipts e ON e.destination_id=p.id
      WHERE p.id=$1 AND p.state='accepted' AND e.turn_run_id=$2`,
    [reviewed, fixture.turn_id],
  );
  const applied = await run("Reviewed release", fixture.link_id, "release");

  expect(applied.work).toContain(
    "Applied vault revision " +
      revision.id +
      " sha256:" +
      revision.content_sha256 +
      ".",
  );
  // The host can seal opaque tool output as a runtime object. Check the
  // accepted event and exact prompt binding through the durable receipt.
  const readReceipt = async () =>
    (
      await pool.query(
        `SELECT c.returned_scope,c.returned_sha256,c.operation_kind
         FROM agent_memory_consultations c JOIN execution_events e ON e.id=c.receipt_id AND e.run_id=c.run_id
         JOIN agent_turns t ON t.run_id=c.run_id AND t.id=c.turn_id AND t.command_id=c.prompt_command_id
         JOIN run_session_incarnations i ON i.id=t.incarnation_id AND i.host_session_id=e.host_session_id
           AND i.execution_host_id=e.execution_host_id AND i.execution_assignment_id=e.execution_assignment_id
           AND i.assignment_epoch=e.assignment_epoch AND i.id=c.incarnation_id
         WHERE c.run_id=$1 AND c.revision_id=$2 AND c.item_count=1
           AND e.event_type='session.update' AND e.ingest_disposition='accepted'
           AND e.payload->>'sourceCommandId'=c.prompt_command_id`,
        [applied.id, revision.id],
      )
    ).rows;

  await expect.poll(readReceipt, { timeout: 10000 }).toEqual([
    {
      operation_kind: "view",
      returned_scope: "note",
      returned_sha256: revision.content_sha256,
    },
  ]);
  const evidence = async () => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "--import",
        "tsx",
        "e2e/_seed/lesson-verification.ts",
        applied.id,
        revision.id,
        session.userId,
      ],
      {
        env: { ...process.env, DB_URL: pool.options.connectionString },
      },
    );
    const line = stdout
      .split("\n")
      .find((value) => value.startsWith("ladder="));

    return JSON.parse(line!.slice("ladder=".length)) as string[];
  };

  expect(applied.work).toContain(
    "Release checklist: verify release signature, then deploy.",
  );
  expect(await evidence()).toEqual(["available", "consulted"]);
  const review = page.getByTestId("lesson-review");
  await review
    .getByRole("button", { name: "Review lesson use" })
    .click({ timeout: 10_000 });
  await expect(review).toContainText(lesson);
  await review
    .getByRole("button", { name: "Confirm I verified the result" })
    .click();
  await expect(review).toContainText("You verified this result");
  expect(await evidence()).toEqual(["available", "consulted", "applied"]);
  await page.reload();
  await review.getByRole("button", { name: "Review lesson use" }).click();
  await review
    .getByRole("button", { name: "Withdraw my verification" })
    .click();
  await expect(review).toContainText("Verification withdrawn");
  expect(await evidence()).toEqual(["available", "consulted"]);

  expect(
    await run("Unrelated copy edit", fixture.link_id, "unrelated"),
  ).toMatchObject(noLesson);
  expect(await run("Other reviewer", fixture.other, "release")).toMatchObject(
    noLesson,
  );
}
