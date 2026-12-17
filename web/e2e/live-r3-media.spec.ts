import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";

import { expect, test } from "@playwright/test";
import sharp from "sharp";

import { git } from "../test-support/git-fixture";

import { singleValue } from "./_seed/db";
import { loadFixtures } from "./_seed/fixtures";
import { readLaunchResult } from "./_seed/launch-stream";

const supervisor = `http://127.0.0.1:${process.env.MAISTER_SUPERVISOR_PORT ?? 7777}`;
const configuredRunnerId = process.env.E2E_LIVE_RUNNER_ID ?? "claude-code";
const configuredAdapterModel =
  process.env.E2E_LIVE_ADAPTER_MODEL ?? "claude:claude-sonnet-4-6";

type LiveProviderOutcome = Readonly<{
  adapterModel: string;
  assignedHostId: string | null;
  fileOutcome: "passed" | "failed" | "skipped";
  nativeImageOutcome: "passed" | "failed" | "skipped";
}>;

/**
 * Render an independent visual-only fact strictly as PNG pixels (never placed
 * in prompt, filename, alt text, metadata, or repository) so only a native
 * multimodal model can identify it.
 */
async function buildSyntheticVisualPng(visualToken: string): Promise<Buffer> {
  const svg = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="160">',
    '<rect width="480" height="160" fill="#ffffff"/>',
    '<rect x="12" y="12" width="456" height="136" fill="none" stroke="#111111" stroke-width="6"/>',
    `<text x="240" y="98" font-family="monospace" font-size="48" font-weight="bold" fill="#000000" text-anchor="middle">${visualToken}</text>`,
    "</svg>",
  ].join("");

  return sharp(Buffer.from(svg, "utf8")).png().toBuffer();
}

test("QL-MQ-05 an actual adapter reads a fact supplied only through the accepted file", async ({
  baseURL,
  page,
  request,
}) => {
  test.setTimeout(240_000);
  const expectedRunner = configuredAdapterModel;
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
      runnerId: configuredRunnerId,
      prompt: instructions,
      attachments: [],
    }),
  );
  const launched = await request.post("/api/scratch-runs", {
    headers: { Origin: new URL(baseURL!).origin },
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

  const readProof = () =>
    singleValue<string>(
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
    const permission = await request.post(
      `/api/runs/${runId}/hitl/${proof}/respond`,
      {
        headers: { Origin: new URL(page.url()).origin },
        data: { optionId },
      },
    );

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
  await expect
    .poll(() =>
      singleValue<number>(
        `SELECT count(*)::int AS value FROM hitl_requests q
      JOIN hitl_media_uses u ON u.request_id = q.id AND u.role = 'answer'
      WHERE q.run_id = $1 AND q.responded_at IS NOT NULL`,
        [runId],
      ),
    )
    .toBe(1);

  const assignedHostId = await singleValue<string>(
    `SELECT ea.execution_host_id::text AS value
     FROM runs r
     JOIN execution_assignments ea ON ea.id = r.execution_assignment_id
     WHERE r.id = $1`,
    [runId],
  );
  const outcome: LiveProviderOutcome = {
    adapterModel: expectedRunner,
    assignedHostId: assignedHostId ?? null,
    fileOutcome: "passed",
    nativeImageOutcome: "skipped",
  };

  // Attach sanitized verdict metadata (never challenges, responses, or credentials).
  test.info().annotations.push({
    type: "qualification",
    description: JSON.stringify({ qualification: "QL-MQ-05", ...outcome }),
  });
});

test("QL-MQ-05-VISUAL: pinned adapter/model independently verifies file-only secret and visual-only PNG fact on the assigned supervisor", async ({
  baseURL,
  request,
}) => {
  test.skip(
    process.env.E2E_R3_VISUAL_QUALIFICATION !== "1",
    "Opt-in visual provider qualification requires E2E_R3_VISUAL_QUALIFICATION=1 and a multimodal-qualified adapter:model",
  );
  test.setTimeout(240_000);

  const capabilities = await request.get(`${supervisor}/capabilities`);

  expect(capabilities.status()).toBe(200);
  const capJson = (await capabilities.json()) as {
    multiWindowUploadV2?: boolean;
    workspaceFileRefV1?: boolean;
  };

  expect(capJson.multiWindowUploadV2).toBe(true);

  const projectId = loadFixtures().byKey.scratch.projectId;
  // Generate independent file-only secret and visual-only token; neither appears in prompt, filename, or repo.
  const fileSecret = `FILE-${randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase()}`;
  const visualFact = `VIS-${randomUUID().replaceAll("-", "").slice(0, 6).toUpperCase()}`;
  const visualPng = await buildSyntheticVisualPng(visualFact);

  const form = new FormData();

  form.append(
    "payload",
    JSON.stringify({
      projectId,
      baseBranch: "main",
      name: `Live visual+file qualification ${randomUUID().slice(0, 8)}`,
      runnerId: configuredRunnerId,
      prompt: [
        "Read the attached JSON document and inspect the attached PNG image directly.",
        "Reply with two lines:",
        "FILE_SECRET: <value of secret field from the JSON file>",
        "VISUAL_FACT: <exact alphanumeric code rendered inside the PNG box>",
      ].join("\n"),
      attachments: [],
    }),
  );
  form.append(
    "files",
    new File([JSON.stringify({ secret: fileSecret })], "fixture-data.json", {
      type: "application/json",
    }),
  );
  form.append(
    "files",
    new File([new Uint8Array(visualPng)], "fixture-visual.png", {
      type: "image/png",
    }),
  );

  const launched = await request.post("/api/scratch-runs", {
    headers: { Origin: new URL(baseURL!).origin },
    multipart: form,
    timeout: 60_000,
  });

  expect([200, 201, 202]).toContain(launched.status());
  const { runId } = await readLaunchResult(launched);

  expect(runId).toMatch(/^[0-9a-f-]{36}$/);

  const assignedHostId = await singleValue<string>(
    `SELECT ea.execution_host_id::text AS value
     FROM runs r
     JOIN execution_assignments ea ON ea.id = r.execution_assignment_id
     WHERE r.id = $1`,
    [runId],
  );

  expect(assignedHostId).toBeTruthy();

  await expect
    .poll(
      () =>
        singleValue<boolean>(
          `SELECT EXISTS (
            SELECT 1 FROM run_messages
            WHERE run_id = $1 AND role = 'assistant'
              AND strpos(content, $2) > 0
          ) AS value`,
          [runId, fileSecret],
        ),
      { timeout: 120_000 },
    )
    .toBe(true);

  const visualMatched = await singleValue<boolean>(
    `SELECT EXISTS (
      SELECT 1 FROM run_messages
      WHERE run_id = $1 AND role = 'assistant'
        AND strpos(content, $2) > 0
    ) AS value`,
    [runId, visualFact],
  );

  const outcome: LiveProviderOutcome = {
    adapterModel: configuredAdapterModel,
    assignedHostId: assignedHostId ?? null,
    fileOutcome: "passed",
    nativeImageOutcome: visualMatched ? "passed" : "failed",
  };

  // Attach separate file & native-image verdicts without logging challenge text or responses.
  test.info().annotations.push({
    type: "qualification",
    description: JSON.stringify({
      qualification: "QL-MQ-05-VISUAL",
      ...outcome,
    }),
  });
  expect(outcome.nativeImageOutcome).toBe("passed");
});
