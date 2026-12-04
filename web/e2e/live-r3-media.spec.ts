import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";

import { expect, test } from "@playwright/test";

import { singleValue } from "./_seed/db";
import { loadFixtures } from "./_seed/fixtures";
import { readLaunchResult } from "./_seed/launch-stream";
import { git } from "../test-support/git-fixture";

const supervisor = `http://127.0.0.1:${process.env.MAISTER_SUPERVISOR_PORT ?? 7777}`;

test.skip(
  process.env.E2E_LIVE_SUPERVISOR !== "1" ||
    process.env.E2E_R3_MEDIA_QUALIFICATION !== "1",
  "Requires the opt-in real supervisor and R3 adapter qualification",
);

test("QL-MQ-05 an actual adapter reads a fact supplied only through the accepted file", async ({
  page,
  request,
}) => {
  test.setTimeout(240_000);
  const expectedRunner = "claude:claude-sonnet-4-6";
  const capabilities = await request.get(`${supervisor}/capabilities`);
  expect(capabilities.status()).toBe(200);
  expect(await capabilities.json()).toMatchObject({
    structuredAskMediaVersion: 2,
    structuredAskFileRunners: expect.arrayContaining([expectedRunner]),
  });
  const prompt = "R3 qualification: ask for a correction file.";
  const declaration = {
    requestKey: "r3-file-qualification",
    question: prompt,
    schema: {
      kind: "structured_ask",
      version: 2,
      sections: [
        {
          title: "Review",
          questions: [
            {
              id: "approve",
              type: "boolean",
              label: "Approve?",
              required: true,
            },
            {
              id: "sample",
              type: "file",
              label: "Sample JSON",
              required: true,
            },
          ],
        },
      ],
    },
  };
  const instructions = [
    "Call mcp__maister-ask__ask_human once with exactly these arguments.",
    JSON.stringify(declaration),
    "Finish this turn immediately after the tool returns so the reviewer can reply.",
    "The next human response includes an ACP file resource for sample. Read its bytes using your file read tool.",
    "Then respond FILE_PROOF: followed by the value of the JSON property challenge.",
  ].join("\n");
  const projectId = loadFixtures().byKey.scratch.projectId;
  const repo = await singleValue<string>(
    "SELECT repo_path AS value FROM projects WHERE id = $1",
    [projectId],
  );
  const root = process.env.MAISTER_WORKTREES_ROOT;
  const withinFixture = root && repo ? relative(root, repo) : "";
  if (
    !repo ||
    !withinFixture ||
    withinFixture.startsWith("..") ||
    isAbsolute(withinFixture)
  )
    throw new Error(
      "The live qualification requires its owned fixture checkout",
    );
  await mkdir(join(repo, ".claude"), { recursive: true });
  await writeFile(
    join(repo, ".claude", "settings.json"),
    JSON.stringify({
      permissions: {
        defaultMode: "default",
        allow: ["mcp__maister-ask__ask_human"],
      },
    }),
  );
  await git(repo, "add", "-f", "--", ".claude/settings.json");
  await git(
    repo,
    "commit",
    "-m",
    "Set the qualification checkout permission mode",
  );
  const form = new FormData();
  form.append(
    "payload",
    JSON.stringify({
      projectId,
      baseBranch: "main",
      name: `Live R3 file qualification ${randomUUID().slice(0, 8)}`,
      runnerId: "claude-code",
      prompt: instructions,
      attachments: [],
    }),
  );
  const launched = await request.post("/api/scratch-runs", {
    multipart: form,
    timeout: 45_000,
  });
  expect([200, 201, 202]).toContain(launched.status());
  const { runId } = await readLaunchResult(launched);
  expect(runId).toMatch(/^[0-9a-f-]{36}$/);
  await expect
    .poll(
      () =>
        singleValue<string>(
          `SELECT id AS value FROM hitl_requests
      WHERE run_id = $1 AND scratch_question_ready_at IS NOT NULL AND response IS NULL`,
          [runId],
        ),
      { timeout: 110_000 },
    )
    .toBeTruthy();

  // Generate the challenge after the originating adapter turn. Its first
  // occurrence is in the uploaded fixture.
  const challenge = randomUUID();
  await page.goto(`/scratch-runs/${runId}`);
  const ask = page
    .getByTestId("structured-ask-card")
    .filter({ hasText: prompt });
  await expect(ask).toBeVisible();
  await ask.getByTestId("structured-ask-approve-yes").click();
  await ask.locator('input[type="file"]').setInputFiles({
    name: "sample.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ challenge })),
  });
  const submit = ask.getByRole("button", { name: "Submit answer" });
  await expect(submit).toBeEnabled();
  await submit.click();

  const readProof = () => singleValue<string>(
    `SELECT CASE WHEN EXISTS (
      SELECT 1 FROM run_messages WHERE run_id = $1 AND role = 'assistant'
        AND strpos(content, $2) > 0
      ) THEN 'proved' ELSE (
        SELECT p.id::text FROM hitl_requests p
        WHERE p.run_id = $1 AND p.kind = 'permission' AND p.response IS NULL
          AND p.schema->'toolCall'->>'kind' = 'read'
          AND EXISTS (
            SELECT 1 FROM hitl_requests q
            JOIN hitl_media_uses u ON u.request_id=q.id AND u.role='answer'
            JOIN media_publications m ON m.id=u.publication_id AND m.run_id=q.run_id
            WHERE q.run_id=p.run_id AND m.state='available'
              AND p.schema->'toolCall'->'rawInput'->>'file_path'
                LIKE '%/' || m.object_id::text || '.' || m.generation::text
          )
        LIMIT 1
      ) END AS value`,
    [runId, challenge],
  );
  await expect.poll(readProof, { timeout: 80_000 }).toBeTruthy();
  const proof = await readProof();
  if (proof && proof !== "proved") {
    const optionId = await singleValue<string>(
      `SELECT option->>'optionId' AS value FROM hitl_requests p,
        jsonb_array_elements(p.schema->'options') AS option
      WHERE p.id = $1 AND option->>'kind' = 'allow_once'`,
      [proof],
    );
    expect(optionId).toBeTruthy();
    const permission = await request.post(`/api/runs/${runId}/hitl/${proof}/respond`, {
      headers: { Origin: new URL(page.url()).origin },
      data: { optionId },
    });
    expect(permission.ok()).toBe(true);
  }
  await expect
    .poll(
      () =>
        singleValue<boolean>(
          `SELECT EXISTS (
        SELECT 1 FROM run_messages WHERE run_id = $1 AND role = 'assistant'
          AND strpos(content, $2) > 0
      ) AS value`,
          [runId, challenge],
        ),
      { timeout: 110_000 },
    )
    .toBe(true);
  await expect.poll(
    () => singleValue<number>(
      `SELECT count(*)::int AS value FROM hitl_requests q
      JOIN hitl_media_uses u ON u.request_id = q.id AND u.role = 'answer'
      WHERE q.run_id = $1 AND q.responded_at IS NOT NULL`,
      [runId],
    ),
  ).toBe(1);
});
