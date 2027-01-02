// ADR-252 (Phase 6 T27, E2E-RWS-06): End-to-end verification of Human Gate
// rework workspace/session pickers, confirmationFingerprint-bound submission,
// full rework (fresh-attempt) session lock, and Run UI output-repair visibility
// without leaking private snapshots or raw acpSessionId values.
import { expect, test } from "@playwright/test";

import { withE2EDb } from "./_seed/db";
import { loadBrowserBase } from "./_seed/fixtures";
import { seedOutputRepairReworkFixture } from "./_seed/output-repair";
import { scenarioNamespace } from "./_seed/scenario-namespace";

test("E2E-RWS-06 @flow-controls Human Gate rework workspace/session pickers, full rework lock, fingerprint submission, and repair summary visibility", async ({
  baseURL,
  page,
  context,
}, testInfo) => {
  const namespace = scenarioNamespace(testInfo);
  const fx = await withE2EDb((pool) =>
    seedOutputRepairReworkFixture(
      pool,
      loadBrowserBase().users.admin.id,
      namespace,
    ),
  );

  // First inspect the repaired node attempt in the Run view and verify private
  // snapshot text and raw acpSessionId never leak into the page.
  const attemptPage = await context.newPage();

  try {
    await attemptPage.goto(`/runs/${fx.runId}?node=implement`);
    const repairSummary = attemptPage
      .locator('[data-testid="output-repair-summary"]')
      .filter({ visible: true })
      .first();

    await expect(repairSummary).toBeVisible();
    await expect(repairSummary).toContainText("Output repaired (1 turn)");
    await expect(repairSummary).not.toContainText("sess-e2e-impl-secret-token");
    await expect(repairSummary).not.toContainText(
      "PRIVATE_SNAPSHOT_DO_NOT_LEAK",
    );

    const runPageHtml = await attemptPage.content();

    expect(runPageHtml).not.toContain("PRIVATE_SNAPSHOT_DO_NOT_LEAK");
  } finally {
    await attemptPage.close();
  }

  await page.goto(`/runs/${fx.runId}?wb=review&scope=review`);

  const reviewRegion = page.getByRole("region", { name: "Review workspace" });

  await expect(reviewRegion).toBeVisible();

  // Never leak private snapshot text into the page or raw acpSessionId into review pickers.
  const initialContent = await page.content();

  expect(initialContent).not.toContain("PRIVATE_SNAPSHOT_DO_NOT_LEAK");
  await expect(reviewRegion).not.toContainText("sess-e2e-impl-secret-token");

  // Inline workspace picker exposes all declared policies including Full rework.
  const inlinePicker = reviewRegion.locator(
    '[data-testid="rework-workspace-policy"]',
  );

  await expect(inlinePicker).toBeVisible();
  await expect(
    inlinePicker.getByText(
      "Full rework — discards changes since the last attempt of implement",
    ),
  ).toBeVisible();

  const comments = reviewRegion.locator("#hitl-review-comments");

  await comments.fill("Rebuild cleanly with the missing summary field.");

  const initialPreviewPromise = page.waitForResponse(
    (r) =>
      r.url().includes(`/api/runs/${fx.runId}/hitl/${fx.hitlRequestId}`) &&
      r.url().endsWith("/review-feedback-preview") &&
      r.request().method() === "POST",
  );

  await page
    .getByRole("button", { name: "Request rework", exact: true })
    .click();

  const initialPreview = await initialPreviewPromise;

  expect(initialPreview.status()).toBe(200);
  const initialPreviewBody = (await initialPreview.json()) as {
    confirmationFingerprint?: string;
    reworkTargets?: Array<{
      targetNodeId: string;
      eligibility: { eligible: boolean };
    }>;
  };

  expect(initialPreviewBody.confirmationFingerprint).toMatch(/^[a-f0-9]{64}$/);
  expect(initialPreviewBody.reworkTargets?.[0]?.targetNodeId).toBe("implement");
  expect(initialPreviewBody.reworkTargets?.[0]?.eligibility.eligible).toBe(
    true,
  );
  expect(JSON.stringify(initialPreviewBody)).not.toContain(
    "sess-e2e-impl-secret-token",
  );

  const dialog = page.locator('[data-testid="review-feedback-preview"]');

  await expect(dialog).toBeVisible();

  // Default for keep + eligible session is resume.
  const resumeRadio = dialog.locator(
    '[data-testid="rework-session-policy-resume"]',
  );
  const newSessionRadio = dialog.locator(
    '[data-testid="rework-session-policy-new_session"]',
  );

  await expect(resumeRadio).toBeChecked();
  await expect(resumeRadio).toBeEnabled();

  // Switching to rewind-to-node-checkpoint refreshes preview & defaults to new_session.
  const rewindPreviewPromise = page.waitForResponse(
    (r) =>
      r.url().endsWith("/review-feedback-preview") &&
      r.request().method() === "POST",
  );

  await dialog
    .locator(
      '[data-testid="rework-workspace-policy-rewind-to-node-checkpoint"]',
    )
    .click();
  expect((await rewindPreviewPromise).status()).toBe(200);
  await expect(newSessionRadio).toBeChecked();

  // Opting into resume on rewind displays the stale-context warning.
  const rewindResumePreviewPromise = page.waitForResponse(
    (r) =>
      r.url().endsWith("/review-feedback-preview") &&
      r.request().method() === "POST",
  );

  await resumeRadio.click();
  expect((await rewindResumePreviewPromise).status()).toBe(200);
  await expect(
    dialog.locator('[data-testid="rework-stale-context-warning"]'),
  ).toBeVisible();

  // Switching to fresh-attempt ("Full rework") locks sessionPolicy to new_session.
  const freshPreviewPromise = page.waitForResponse(
    (r) =>
      r.url().endsWith("/review-feedback-preview") &&
      r.request().method() === "POST",
  );

  await dialog
    .locator('[data-testid="rework-workspace-policy-fresh-attempt"]')
    .click();

  const freshPreview = await freshPreviewPromise;

  expect(freshPreview.status()).toBe(200);
  const freshPreviewBody = (await freshPreview.json()) as {
    confirmationFingerprint?: string;
    reviewSource?: { fingerprint?: string };
    feedback?: { fingerprint?: string };
  };

  expect(freshPreviewBody.confirmationFingerprint).toMatch(/^[a-f0-9]{64}$/);
  expect(freshPreviewBody.confirmationFingerprint).not.toBe(
    initialPreviewBody.confirmationFingerprint,
  );
  await expect(dialog).not.toContainText(
    freshPreviewBody.confirmationFingerprint!,
  );
  await expect(newSessionRadio).toBeChecked();
  await expect(resumeRadio).toBeDisabled();
  await expect(
    dialog.locator('[data-testid="rework-session-badge"]'),
  ).toBeVisible();

  // Submitting a stale confirmationFingerprint is refused with 409 before
  // changing the pending gate, so the subsequent UI confirmation still succeeds.
  const staleRespond = await page.request.post(
    `/api/runs/${fx.runId}/hitl/${fx.hitlRequestId}/respond`,
    {
      headers: { Origin: new URL(baseURL!).origin },
      data: {
        response: {
          decision: "rework",
          comments: "Rebuild cleanly with the missing summary field.",
          workspacePolicy: "fresh-attempt",
          sessionPolicy: "new_session",
          confirmationFingerprint: "0".repeat(64),
        },
        reviewSourceFingerprint: freshPreviewBody.reviewSource?.fingerprint,
        reviewFeedbackFingerprint: freshPreviewBody.feedback?.fingerprint,
      },
    },
  );

  expect(staleRespond.status()).toBe(409);
  expect(await staleRespond.json()).toMatchObject({
    code: "CONFLICT",
    details: { reason: "stale_review_preview_fingerprint" },
  });

  // Confirming submits explicit workspacePolicy, sessionPolicy, and confirmationFingerprint.
  const respondPromise = page.waitForResponse(
    (r) =>
      r.url().includes(`/api/runs/${fx.runId}/hitl/${fx.hitlRequestId}`) &&
      r.url().endsWith("/respond") &&
      r.request().method() === "POST",
  );

  await page.locator('[data-testid="review-feedback-preview-confirm"]').click();

  const respond = await respondPromise;

  expect(respond.status()).toBe(200);

  const submittedPayload = respond.request().postDataJSON() as {
    response?: {
      workspacePolicy?: string;
      sessionPolicy?: string;
      confirmationFingerprint?: string;
    };
  };

  expect(submittedPayload.response?.workspacePolicy).toBe("fresh-attempt");
  expect(submittedPayload.response?.sessionPolicy).toBe("new_session");
  expect(submittedPayload.response?.confirmationFingerprint).toBe(
    freshPreviewBody.confirmationFingerprint,
  );

  const respondBody = (await respond.json()) as {
    ok?: boolean;
    workspacePolicy?: string;
    sessionPolicy?: string;
  };

  expect(respondBody.ok).toBe(true);
  expect(respondBody.workspacePolicy).toBe("fresh-attempt");
  expect(respondBody.sessionPolicy).toBe("new_session");

  // Same-payload replay succeeds idempotently, while changed-payload replay is 409.
  const replayRespond = await page.request.post(
    `/api/runs/${fx.runId}/hitl/${fx.hitlRequestId}/respond`,
    {
      headers: { Origin: new URL(baseURL!).origin },
      data: respond.request().postDataJSON(),
    },
  );

  expect(replayRespond.status()).toBe(200);
  expect(await replayRespond.json()).toMatchObject({
    ok: true,
    workspacePolicy: "fresh-attempt",
    sessionPolicy: "new_session",
  });

  const changedReplay = await page.request.post(
    `/api/runs/${fx.runId}/hitl/${fx.hitlRequestId}/respond`,
    {
      headers: { Origin: new URL(baseURL!).origin },
      data: {
        response: {
          decision: "rework",
          comments: "Changed payload after authorization.",
          workspacePolicy: "fresh-attempt",
          sessionPolicy: "new_session",
        },
      },
    },
  );

  expect(changedReplay.status()).toBe(409);
  expect(await changedReplay.json()).toMatchObject({
    code: "CONFLICT",
    details: { reason: "already_delivered" },
  });
});
