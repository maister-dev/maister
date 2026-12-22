// M16 Phase 8 (T8.1): the external-operations API, end-to-end through the real
// app + the dedicated e2e DB. The fixture (e2e/_seed/seed-e2e.ts →
// seedM16Fixture, fixtures.json byKey.m16) plants ONE project `e2e-m16`
// carrying:
//   • a launchable Flow with a real Git repository for token-auth task creation
//     and durable launch admission; and
//   • a review run parked at a `review` human node whose pre_finish declares a
//     BLOCKING external_check gate seeded `pending` (gate_results) plus a
//     pending human_review HITL — the supervisor-INDEPENDENT vehicle for the
//     readiness / gate-report / re-stale / evidence steps.
//
// Asserted, deterministic, supervisor-independent outcomes (in sequence):
//   1. session-auth token create → one-time secret captured (UI tab also loads);
//      scoped user token creation → metadata renders in the Integrations table;
//   2. Bearer task-create → 201 {taskId};
//   3. qualify and arm the new task, read launch options, then accept a keyed
//      Bearer launch and verify its durable receipt;
//   4. Bearer readiness on the seeded run → external gate pending, NOT ready;
//   5. Bearer gate-report {status:"passed",commitSha,...} → 200 {gateId,status,artifactId};
//   6. re-GET readiness → external gate passed, readiness clears (allow-list);
//   7. /runs/<id> evidence graph surfaces the test_report artifact from step 5;
//   8. re-report with a DIFFERENT commitSha → prior passed row superseded; the
//      latest representative governs (readiness still passed, fresh commit).
//   + auth-negative sanity: garbage Bearer → 401 on an ext route.
//
// SCOPE — what this e2e proxies vs. proves (the literal transitions are covered
// at the integration layer, which CAN drive the runner chokepoint):
//   • Steps 4/6 PROXY "review approval refused-while-pending → allowed-after-
//     passed" via the readiness DTO. The literal approve→refused/allowed
//     transition is NOT driven here: the stub-supervisor e2e cannot
//     synchronously observe the deferred runner refusal (assertEvidenceReady
//     runs inside runFlow, not on the HITL respond response). The literal
//     criterion is exercised in
//     web/lib/flows/graph/__tests__/external-check-loop.integration.test.ts.
//     Readiness "ready" (step 6) means evidence no longer blocks review — NOT
//     that the human-review HITL was approved (the rollup ignores pending HITL).
//   • Step 3 proves token-authenticated admission. The recovered intent may
//     still await execution capacity under the stub supervisor.
//   • Step 8 asserts the latest representative governs (readiness stays passed on
//     the new commit); the stale-prior + append supersede MECHANISM is proven in
//     external-check-supersede-readiness.integration.test.ts.
//
// Token creation goes through the reliable API path (POST
// /api/projects/{slug}/tokens, session-auth via the seeded admin storageState)
// — the secret is shown once and must be captured for the Bearer calls. The
// readiness and gate report steps use the separate parked review Run, which
// needs no worktree or agent.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

import { test, expect } from "@playwright/test";

import { browserStatePath } from "./_seed/state";
import { withE2EDb } from "./_seed/db";

import { qualificationFixture } from "@/test-support/task-qualification";

type M16Fixture = {
  projectSlug: string;
  launchFlowId: string;
  flowId: string;
  runId: string;
  hitlRequestId: string;
  gateId: string;
};

type TokenCreateBody = {
  id: string;
  token: string;
  kind: "project" | "user";
  ownerLabel: string | null;
  scopes: string[];
};

function loadM16Fixture(): M16Fixture {
  const all = JSON.parse(
    readFileSync(browserStatePath("auth/fixtures.json"), "utf8"),
  ) as { byKey: { m16: M16Fixture } };

  return all.byKey.m16;
}

for (const locale of ["en", "ru"] as const) {
  test(`E2E-EXTI-07 keyboard consent in ${locale}`, async ({
    page,
    baseURL,
  }) => {
    const en = locale === "en";

    await page
      .context()
      .addCookies([{ name: "NEXT_LOCALE", value: locale, url: baseURL! }]);
    await page.goto("/account");
    const open = page.getByRole("button", {
      name: en ? "New token" : "Новый токен",
      exact: true,
    });

    await open.press("Enter");
    const dialog = page.getByRole("dialog");
    const submit = dialog.getByRole("button", {
      name: en ? "Create token" : "Создать токен",
      exact: true,
    });
    const grant = (name: string) =>
      dialog.getByRole("checkbox", { name, exact: true });

    await grant(
      en ? "Allow human HITL responses" : "Разрешить ответы на human HITL",
    ).press("Space");
    for (const label of en
      ? ["Read run HITL", "Read personal HITL inbox"]
      : ["Чтение HITL прогона", "Чтение личного HITL-инбокса"]) {
      await expect(grant(label)).toBeChecked();
      await grant(label).press("Space");
    }
    await expect(submit).toBeDisabled();
    await expect(dialog.locator('[aria-live="polite"]')).toContainText(
      en ? "Pick at least one" : "Выберите хотя бы одно",
    );
    await grant(
      en
        ? "Report verified Space release observations"
        : "Сообщать о подтверждённой установке в пространстве",
    ).press("Space");
    await expect(submit).toBeEnabled();
    await page.keyboard.press("Escape");
    await expect(open).toBeFocused();
  });
}

test("external-operations API: token → task → qualified launch receipt → readiness gate report → re-stale", async ({
  page,
  request,
}) => {
  const fx = loadM16Fixture();
  const tokenSuffix = randomUUID();
  const userTokenName = `e2e-personal-webhook-${tokenSuffix}`;

  // (auth-negative) A garbage Bearer is unauthenticated on an ext route.
  const noAuth = await request.get(`/api/v1/ext/runs/${fx.runId}/readiness`, {
    headers: { authorization: "Bearer totally-invalid" },
  });

  expect(noAuth.status()).toBe(401);

  // (1a) The Integrations tab renders for the seeded admin (nice-to-have UI
  // touch): the "API tokens" panel + the admin-only create affordance.
  await page.goto(
    `/projects/${fx.projectSlug}?tab=integrations&audit_token=retired-token&audit_page=9`,
  );
  const audit = page.getByRole("region", { name: "Token activity" });

  await expect(
    audit.getByRole("button", { name: /Unavailable token/ }),
  ).toBeVisible();
  await audit.getByRole("button", { name: "Clear filters" }).click();
  await expect(page).toHaveURL(`/projects/${fx.projectSlug}?tab=integrations`);
  await expect(
    page.getByRole("heading", { name: "API tokens", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Create token", exact: true }),
  ).toBeVisible();

  // (1b) Create a project token via the session-authed API. The plaintext
  // secret is returned exactly once — capture it for the Bearer calls.
  const tokenRes = await request.post(
    `/api/projects/${fx.projectSlug}/tokens`,
    { data: { name: `e2e-m16-ci-${tokenSuffix}`, scopes: ["*"] } },
  );

  expect(tokenRes.status()).toBe(201);

  const tokenBody = (await tokenRes.json()) as TokenCreateBody;

  expect(typeof tokenBody.token).toBe("string");
  expect(tokenBody.token.length).toBeGreaterThan(0);

  const auth = { authorization: `Bearer ${tokenBody.token}` };

  // (1c) Create a user-owned token with only tasks:create. Its owner/scope
  // metadata must be visible in the Integrations table, and the scope must be
  // enforced by the external API.
  const userTokenRes = await request.post(
    `/api/projects/${fx.projectSlug}/tokens`,
    {
      data: {
        name: userTokenName,
        kind: "user",
        scopes: ["tasks:create"],
      },
    },
  );

  expect(userTokenRes.status()).toBe(201);

  const userTokenBody = (await userTokenRes.json()) as TokenCreateBody;

  expect(userTokenBody).toMatchObject({
    kind: "user",
    ownerLabel: "E2E Admin",
    scopes: ["tasks:create"],
  });

  await page.goto(`/projects/${fx.projectSlug}?tab=integrations`);
  // Scope to the tokens table. The token-audit table on the same tab renders a
  // row per API call, each carrying `token:<name>`, so a page-wide row filter
  // matches those too once this token has been used.
  const userTokenRow = page
    .locator("section")
    .filter({
      has: page.getByRole("heading", { name: "API tokens", exact: true }),
    })
    .getByRole("row")
    .filter({ hasText: userTokenName });

  await expect(userTokenRow).toBeVisible();
  await expect(userTokenRow).toContainText("User token");
  await expect(userTokenRow).toContainText("E2E Admin");
  await expect(userTokenRow).toContainText("Create tasks");

  const userAuth = { authorization: `Bearer ${userTokenBody.token}` };

  const scopedTaskRes = await request.post(
    `/api/v1/ext/projects/${fx.projectSlug}/tasks`,
    {
      headers: userAuth,
      data: {
        title: "External user token task",
        prompt: "Created by a user-owned webhook token.",
        flowId: fx.flowId,
      },
    },
  );

  expect(scopedTaskRes.status()).toBe(201);

  const deniedRead = await request.get(
    `/api/v1/ext/projects/${fx.projectSlug}/tasks`,
    { headers: userAuth },
  );

  expect(deniedRead.status()).toBe(403);

  // (2) Token-auth task create against the launchable flow.
  const taskRes = await request.post(
    `/api/v1/ext/projects/${fx.projectSlug}/tasks`,
    {
      headers: auth,
      data: {
        title: "External task",
        prompt: "Do the external thing.",
        flowId: fx.launchFlowId,
      },
    },
  );

  expect(taskRes.status()).toBe(201);

  const taskBody = (await taskRes.json()) as { taskId: string };

  expect(typeof taskBody.taskId).toBe("string");

  // (3) Publish a current human qualification. Arm the fixture without
  // enqueueing it, so the external request is the producer of the intent.
  const inputRevision = await withE2EDb(async (pool) => {
    const { rows } = await pool.query<{ qualification_input_revision: number }>(
      "SELECT qualification_input_revision FROM tasks WHERE id = $1",
      [taskBody.taskId],
    );

    return rows[0]!.qualification_input_revision;
  });
  const qualified = await request.post(
    `/api/projects/${fx.projectSlug}/tasks/${taskBody.taskId}/qualification`,
    {
      data: {
        requestKey: randomUUID(),
        expectedInputRevision: inputRevision,
        expectedQualificationRevision: null,
        qualification: qualificationFixture(),
        enqueue: false,
      },
    },
  );

  expect(qualified.status(), await qualified.text()).toBe(200);
  await withE2EDb((pool) =>
    pool.query(
      "UPDATE tasks SET launch_intent = 'triage_then_launch', launch_mode = 'auto' WHERE id = $1",
      [taskBody.taskId],
    ),
  );
  const options = await request.get(
    `/api/v1/ext/task-launch-intents/options?${new URLSearchParams({ taskId: taskBody.taskId })}`,
    { headers: auth },
  );

  expect(options.status(), await options.text()).toBe(200);
  const { taskRevision, settingsToken } = (await options.json()) as {
    taskRevision: number;
    settingsToken: string;
  };
  const launchRes = await request.post(`/api/v1/ext/runs`, {
    headers: { ...auth, "Idempotency-Key": randomUUID() },
    data: {
      taskId: taskBody.taskId,
      expectedTaskRevision: taskRevision,
      expectedSettingsToken: settingsToken,
    },
  });

  expect(launchRes.status(), await launchRes.text()).toBe(202);

  const { intentId } = (await launchRes.json()) as { intentId: string };
  const receiptPath = `/api/v1/ext/task-launch-intents/${intentId}`;

  expect(launchRes.headers().location).toBe(receiptPath);
  const receipt = await request.get(receiptPath, { headers: auth });

  expect(receipt.status()).toBe(200);
  expect(await receipt.json()).toMatchObject({
    intentId,
    taskId: taskBody.taskId,
    basis: "automatic",
  });

  // (4) Readiness on the SEEDED review run is BLOCKED while the external gate is
  // pending: the gate appears pending in externalGates[] and readiness is not
  // "ready" (the blocking external_check gate gates review by allow-list).
  const r1 = await request.get(`/api/v1/ext/runs/${fx.runId}/readiness`, {
    headers: auth,
  });

  expect(r1.status()).toBe(200);

  const ready1 = (await r1.json()) as {
    readiness: string;
    externalGates: { gateId: string; status: string }[];
  };

  expect(ready1.readiness).not.toBe("ready");

  const gate1 = ready1.externalGates.find((g) => g.gateId === fx.gateId);

  expect(gate1?.status).toBe("pending");

  // (5) Report the external gate PASSED. 200 with the gate id, status, and the
  // recorded test_report artifact id.
  const report1 = await request.post(
    `/api/v1/ext/runs/${fx.runId}/gates/${fx.gateId}/report`,
    {
      headers: auth,
      data: {
        status: "passed",
        commitSha: "commit-aaa",
        externalRunUrl: "https://ci.example/run/1",
        summary: "42 passed, 0 failed",
      },
    },
  );

  expect(report1.status()).toBe(200);

  const reportBody = (await report1.json()) as {
    gateId: string;
    status: string;
    artifactId: string;
  };

  expect(reportBody).toMatchObject({ gateId: fx.gateId, status: "passed" });
  expect(typeof reportBody.artifactId).toBe("string");

  // (6) Re-GET readiness → the external gate now reads `passed` and readiness
  // clears (allow-list: passed/overridden satisfy the blocking gate).
  const r2 = await request.get(`/api/v1/ext/runs/${fx.runId}/readiness`, {
    headers: auth,
  });

  expect(r2.status()).toBe(200);

  const ready2 = (await r2.json()) as {
    readiness: string;
    externalGates: { gateId: string; status: string; commitSha?: string }[];
  };

  const gate2 = ready2.externalGates.find((g) => g.gateId === fx.gateId);

  expect(gate2?.status).toBe("passed");
  expect(gate2?.commitSha).toBe("commit-aaa");
  expect(ready2.readiness).toBe("ready");

  // (7) The evidence graph surfaces the test_report artifact from the report.
  // React Flow only mounts nodes inside the fitView viewport; scope the graph to
  // artifact nodes (URL filter) and assert on the artifact node by its id.
  // `wb=evidence` is required: the workbench keeps every pane mounted and only
  // toggles `hidden`, defaulting to the FIRST regular tab (timeline). Without
  // it the evidence graph resolves in the DOM but is hidden, never absent.
  await page.goto(`/runs/${fx.runId}?wb=evidence&kind=artifact`);
  await expect(page.locator('[data-testid="evidence-graph"]')).toBeVisible();

  const reportNode = page.locator(
    `[data-testid="evidence-node"][data-artifact-id="${reportBody.artifactId}"]`,
  );

  await expect(reportNode).toBeVisible();
  await expect(reportNode).toHaveAttribute("data-kind", "artifact");
  await expect(reportNode).toContainText("test_report");

  // (8) Re-stale on a NEW commit: report PASSED again with a DIFFERENT commitSha.
  // The prior passed row is re-staled and a fresh row appended; the LATEST
  // representative governs, so readiness stays `passed` on the new commit.
  const report2 = await request.post(
    `/api/v1/ext/runs/${fx.runId}/gates/${fx.gateId}/report`,
    {
      headers: auth,
      data: {
        status: "passed",
        commitSha: "commit-bbb",
        externalRunUrl: "https://ci.example/run/2",
        summary: "43 passed, 0 failed",
      },
    },
  );

  expect(report2.status()).toBe(200);

  const r3 = await request.get(`/api/v1/ext/runs/${fx.runId}/readiness`, {
    headers: auth,
  });

  expect(r3.status()).toBe(200);

  const ready3 = (await r3.json()) as {
    readiness: string;
    externalGates: { gateId: string; status: string; commitSha?: string }[];
  };

  const gate3 = ready3.externalGates.find((g) => g.gateId === fx.gateId);

  // The latest report governs: still passed, but now on the new commit (the
  // superseded prior `passed` row is collapsed out of the projection).
  expect(gate3?.status).toBe("passed");
  expect(gate3?.commitSha).toBe("commit-bbb");
  expect(ready3.readiness).toBe("ready");
});
