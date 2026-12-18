import type { APIRequestContext } from "@playwright/test";

import { createHash, randomInt, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";

import { expect, test } from "@playwright/test";
import sharp from "sharp";

import { CAPABILITY_PROFILE_HEADER } from "../../runtime/execution-host-address";
import { parseExecutionHostCapabilities } from "../../runtime/structured-ask-capability";
import { git } from "../test-support/git-fixture";

import { singleValue } from "./_seed/db";
import { loadFixtures } from "./_seed/fixtures";
import { readLaunchResult } from "./_seed/launch-stream";

const supervisor = `http://127.0.0.1:${process.env.MAISTER_SUPERVISOR_PORT ?? 7777}`;
const configuredRunnerId = process.env.E2E_LIVE_RUNNER_ID ?? "claude-code";
const configuredAdapterModel =
  process.env.E2E_LIVE_ADAPTER_MODEL ?? "claude:claude-sonnet-4-6";

type LiveRecipient = Readonly<{
  sessionFingerprint: string;
  adapterModel: string;
  assignedHostId: string;
  runnerId: string;
}>;

type LiveProviderOutcome = LiveRecipient &
  Readonly<{
    fileOutcome: "passed" | "failed";
    visualFactOutcome: "passed" | "failed" | "skipped";
    nativeImageOutcome: "passed" | "unverified" | "skipped";
  }>;

async function readSupervisorIdentity(request: APIRequestContext) {
  const response = await request.get(`${supervisor}/capabilities`, {
    headers: { [CAPABILITY_PROFILE_HEADER]: "2" },
  });

  expect(response.status()).toBe(200);
  const parsed = parseExecutionHostCapabilities(await response.json());

  if (
    !parsed.ok ||
    !parsed.value.hostKey ||
    !parsed.value.storeId ||
    !parsed.value.bootId
  ) {
    throw new Error("The live supervisor supplied no verifiable identity");
  }

  return parsed.value;
}

/** Bind the observed direct endpoint to the actual default session and its frozen runner. */
async function verifyRecipient(
  runId: string,
  observed: Awaited<ReturnType<typeof readSupervisorIdentity>>,
): Promise<LiveRecipient> {
  const target = await singleValue<Omit<LiveRecipient, "sessionFingerprint"> & { acpSessionId: string }>(
    `SELECT json_build_object(
      'assignedHostId', h.id, 'runnerId', s.runner_id, 'acpSessionId', s.acp_session_id,
      'adapterModel', (s.runner_snapshot->>'adapter') || ':' || (s.runner_snapshot->>'model')
    ) AS value FROM runs r
    JOIN execution_assignments a ON a.id = r.execution_assignment_id AND a.run_id = r.id
    JOIN execution_hosts h ON h.id = a.execution_host_id
    JOIN run_sessions s ON s.run_id = r.id AND s.session_name = 'default'
    WHERE r.id = $1 AND h.host_key = $2 AND h.last_boot_id = $3
      AND h.capabilities->'capabilityEvidence'->>'bootId' = $3
      AND h.capabilities->'capabilityEvidence'->>'storeId' = $4
      AND h.capabilities->'capabilityEvidence'->>'sourceMode' = 'direct'
      AND s.runner_snapshot->>'id' = s.runner_id`,
    [runId, observed.hostKey, observed.bootId, observed.storeId],
  );

  if (!target?.assignedHostId || !target.acpSessionId)
    throw new Error(
      "Capability probe did not match the assigned supervisor and session",
    );
  expect(target.runnerId).toBe(configuredRunnerId);
  expect(target.adapterModel).toBe(configuredAdapterModel);

  const { acpSessionId, ...recipient } = target;

  return {
    ...recipient,
    sessionFingerprint: createHash("sha256").update(acpSessionId).digest("hex").slice(0, 16),
  };
}

async function allowFixtureRead(
  request: APIRequestContext,
  origin: string,
  runId: string,
  permissionId: string,
): Promise<void> {
  const optionId = await singleValue<string>(
    `SELECT option->>'optionId' AS value FROM hitl_requests p,
        jsonb_array_elements(p.schema->'options') AS option
      WHERE p.id = $1 AND p.run_id = $2 AND p.response IS NULL
        AND option->>'kind' = 'allow_once'`,
    [permissionId, runId],
  );

  expect(optionId).toBeTruthy();
  const permission = await request.post(
    `/api/runs/${runId}/hitl/${permissionId}/respond`,
    { headers: { Origin: origin }, data: { optionId } },
  );

  expect(permission.ok()).toBe(true);
}

async function liveSupervisorRoot(): Promise<string> {
  const root = process.env.MAISTER_WORKTREES_ROOT;

  if (!root) throw new Error("Missing live test worktrees root");

  return join(await realpath(root), "runtime", "supervisor");
}

async function fixtureObjectRoot(): Promise<string> {
  return join(await liveSupervisorRoot(), ".maister", "execution-host", "runtime-objects");
}

/** The PNG is the only source of the fact. A resource link alone cannot prove native image input. */
async function buildSyntheticVisualPng(visualToken: string): Promise<Buffer> {
  const svg = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="160">',
    '<rect width="480" height="160" fill="#ffffff"/>',
    '<rect x="12" y="12" width="456" height="136" fill="none" stroke="#111111" stroke-width="6"/>',
    `<text x="240" y="104" font-family="monospace" font-size="68" font-weight="bold" fill="#000000" text-anchor="middle">${visualToken}</text>`,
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
  const observed = await readSupervisorIdentity(request);

  expect(observed).toMatchObject({
    structuredAskMediaVersion: 2,
    structuredAskFileRunners: expect.arrayContaining([configuredAdapterModel]),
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

  const objectRoot = await fixtureObjectRoot();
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
                = $3 || '/' || m.object_id::text || '.' || m.generation::text
          )
        LIMIT 1
      ) END AS value`,
      [runId, challenge, objectRoot],
    );

  await expect.poll(readProof, { timeout: 80_000 }).toBeTruthy();
  const proof = await readProof();

  if (proof && proof !== "proved")
    await allowFixtureRead(request, new URL(page.url()).origin, runId, proof);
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

  const outcome: LiveProviderOutcome = {
    ...(await verifyRecipient(runId, observed)),
    fileOutcome: "passed",
    visualFactOutcome: "skipped",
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

  const observed = await readSupervisorIdentity(request);

  expect(observed.runtimeObjects).toBe(true);

  const projectId = loadFixtures().byKey.scratch.projectId;
  // Generate independent file-only secret and visual-only token; neither appears in prompt, filename, or repo.
  const fileSecret = `FILE-${randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase()}`;
  const visualFact = String(randomInt(10_000_000, 100_000_000));
  const visualPng = await buildSyntheticVisualPng(visualFact);
  const requestId = randomUUID();
  const origin = new URL(baseURL!).origin;
  const objectRoot = await fixtureObjectRoot();

  const form = new FormData();

  form.append(
    "payload",
    JSON.stringify({
      projectId,
      baseBranch: "main",
      requestId,
      name: `Live visual+file qualification ${randomUUID().slice(0, 8)}`,
      runnerId: configuredRunnerId,
      prompt: [
        "Use the Read tool exactly once, only on the attached JSON file.",
        "Inspect the inline image directly. Do not use any other tools, shell commands or OCR.",
        "Reply with exactly these two plain text lines. Keep the labels and use no Markdown:",
        "FILE_SECRET: <value of secret field from the JSON file>",
        "VISUAL_FACT: <exact eight digits rendered inside the image box, without spaces>",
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

  // The stream can remain open while the first prompt awaits a read decision.
  // Match that decision to this request and its exact host-owned objects.
  const pendingRead = () =>
    singleValue<{ runId: string; id: string }>(
      `SELECT json_build_object('runId', s.run_id, 'id', p.id) AS value
       FROM scratch_runs s
       JOIN hitl_requests p ON p.run_id=s.run_id
       JOIN scratch_attachments a ON a.run_id=s.run_id AND a.kind='uploaded_file'
       JOIN execution_runtime_objects o ON o.id=a.runtime_object_id AND o.run_id=s.run_id
       WHERE s.project_id=$1 AND s.launch_request_id=$2
         AND a.file_name='fixture-data.json' AND o.mime_type='application/json'
         AND p.kind='permission' AND p.response IS NULL
         AND p.schema->'toolCall'->>'kind'='read'
         AND p.schema->'toolCall'->'rawInput'->>'file_path'
           = $3 || '/' || o.id || '.' || o.generation::text
       LIMIT 1`,
      [projectId, requestId, objectRoot],
    );
  const readFacts = () =>
    singleValue<{ file: boolean; visual: boolean }>(
      `SELECT json_build_object(
      'file', coalesce(bool_or(strpos(m.content, $3) > 0), false),
      'visual', coalesce(bool_or(strpos(m.content, 'VISUAL_FACT: ' || $4) > 0), false)
    ) AS value FROM scratch_runs s
    JOIN run_messages m ON m.run_id=s.run_id AND m.role='assistant'
    WHERE s.project_id=$1 AND s.launch_request_id=$2`,
      [projectId, requestId, fileSecret, visualFact],
    );

  const launch = async () => {
    const response = await request.post("/api/scratch-runs", {
      headers: { Origin: origin },
      multipart: form,
      timeout: 160_000,
    });

    expect(response.status()).toBe(200);

    return readLaunchResult(response);
  };
  const allowed = new Set<string>();
  const [result] = await Promise.all([
    launch(),
    expect
      .poll(async () => {
        const read = await pendingRead();

        if (read && !allowed.has(read.id)) {
          await allowFixtureRead(request, origin, read.runId, read.id);
          allowed.add(read.id);
        }

        return singleValue<boolean>(
          `SELECT EXISTS (
             SELECT 1 FROM scratch_runs s JOIN run_messages m ON m.run_id=s.run_id
             WHERE s.project_id=$1 AND s.launch_request_id=$2
               AND s.dialog_status='WaitingForUser' AND m.role='assistant'
           ) AS value`,
          [projectId, requestId],
        );
      }, { timeout: 150_000 })
      .toBe(true),
  ]);
  const { runId } = result;

  expect(runId).toBe(await singleValue<string>(
    "SELECT run_id AS value FROM scratch_runs WHERE project_id=$1 AND launch_request_id=$2",
    [projectId, requestId],
  ));
  const recipient = await verifyRecipient(runId, observed);
  const evidence = await readFile(
    join(await liveSupervisorRoot(), `prompt-${recipient.sessionFingerprint}.jsonl`),
    "utf8",
  );
  const prompts = evidence.trim().split("\n").map((line): { images: number } => JSON.parse(line));
  const facts = await readFacts();
  const outcome: LiveProviderOutcome = {
    ...recipient,
    fileOutcome: facts?.file ? "passed" : "failed",
    visualFactOutcome: facts?.visual ? "passed" : "failed",
    nativeImageOutcome: prompts.length === 1 && prompts[0].images === 1 ? "passed" : "unverified",
  };

  test.info().annotations.push({
    type: "qualification",
    description: JSON.stringify({
      qualification: "QL-MQ-05-VISUAL",
      approvedReads: allowed.size,
      ...outcome,
    }),
  });

  // Score the image block and the pixel-only answer separately. The sole
  // authorized tool call must be the JSON read.
  expect(allowed.size).toBe(1);
  expect(await singleValue<number>(
    "SELECT count(*)::int AS value FROM run_messages WHERE run_id=$1 AND role='tool'",
    [runId],
  )).toBe(1);
  expect(outcome).toMatchObject({
    fileOutcome: "passed", visualFactOutcome: "passed", nativeImageOutcome: "passed",
  });
});
