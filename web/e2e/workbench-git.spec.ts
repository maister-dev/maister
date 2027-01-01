import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";

import { test, expect, type Page, type Response } from "@playwright/test";
import { drizzle } from "drizzle-orm/node-postgres";

import { insertAssignedTask } from "../test-support/assigned-task";
import { singleValue, withE2EDb } from "./_seed/db";
import { launchAssignedTask, readReturnLaunchReceipt, waitForTaskLaunchRun } from "./_seed/task-launch";
import { waitForTaskAgentPrompt } from "./_seed/task-agent-launch";
import { STUB_SESSIONS_DIR } from "./_seed/stub-supervisor";
import { readFakeGhState } from "./_seed/fake-gh";
import { loadRunFixture } from "./_seed/run-fixtures";

// ADR-181 T4.1 — the run git panel end to end against the seeded harness: a
// Failed run stays a reachable workbench, and its work goes commit → publish
// (under the public name) → open PR → finalize to Done without leaving the
// panel. The provider boundary is the fake `gh` the config puts on the dev
// server's PATH; every assertion waits on the specific response (no
// `networkidle`, which never settles against `next dev`).

// The run-detail route is among the heaviest to cold-compile under `next dev`.
test.describe.configure({ timeout: 120_000 });

function git(args: string[]): string {
  return execFileSync("git", args, {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
  }).trim();
}

async function deliverReviewCommit(runId: string, expectedBase: string, change: string): Promise<string> {
  const session = await waitForTaskAgentPrompt(runId);
  try {
    const worktree = await singleValue<string>(
      "SELECT worktree_path AS value FROM workspaces WHERE run_id=$1",
      [runId],
    );

    if (!worktree) throw new Error("Assigned Run has no local checkout");
    expect(git(["-C", worktree, "rev-parse", "HEAD"])).toBe(expectedBase);
    writeFileSync(path.join(worktree, "checkout.txt"), change, "utf8");
    git(["-C", worktree, "add", "checkout.txt"]);
    git(["-C", worktree, "commit", "-m", change]);
    const result = {
      schemaVersion: 1,
      outcome: "complete",
      summary: change,
      work: { summary: change, changedPaths: ["checkout.txt"] },
      verification: { reportedChecks: [{ name: "checkout", status: "passed" }], observedChecks: [] },
      limitations: [],
    };

    writeFileSync(
      path.join(STUB_SESSIONS_DIR, `${session.sessionId}.message.txt`),
      ["```json maister:output", JSON.stringify(result), "```"].join("\n"),
    );
    return git(["-C", worktree, "rev-parse", "HEAD"]);
  } finally {
    for (const marker of ["turn-release", "release"])
      writeFileSync(path.join(STUB_SESSIONS_DIR, `${session.sessionId}.${marker}`), "go");
  }
}

async function waitForReview(runId: string): Promise<void> {
  await expect.poll(
    () => singleValue<string>("SELECT status AS value FROM runs WHERE id = $1", [runId]),
    { timeout: 30_000 },
  ).toBe("Review");
}

function responseTo(page: Page, runId: string, path: string) {
  return page.waitForResponse(
    (r: Response) =>
      r.url().endsWith(`/api/runs/${runId}/${path}`) &&
      r.request().method() === "POST",
  );
}

test.describe("run git panel (ADR-181)", () => {
  // These cases publish from one fixture repository. A sibling push changes
  // its refs and tracking config between preparation and the dispatch check.
  test.describe.configure({ mode: "default" });

  test("a Failed run: commit, publish under its public name, open a PR, finalize to Done", async ({
    page,
  }) => {
    const fx = loadRunFixture("workbenchGit");
    const runShell = page.locator('[data-testid="run-shell"]:visible');

    // (1) D14: a Failed run is a workbench — listed in the portfolio, and its
    // Backlog card keeps the git actions while the worktree is usable.
    await page.goto("/projects");
    await expect(
      page.locator(`a[href="/runs/${fx.runId}"]`).first(),
    ).toBeVisible();
    await page.goto(`/projects/${fx.projectSlug}`);
    await expect(
      page.getByTestId("task-card-latest-run-actions").first(),
    ).toBeVisible();

    // (2) The run's git panel, from the detail host.
    await page.goto(`/runs/${fx.runId}?inspector=closed`);
    await expect(runShell.getByTestId("run-header-status")).toContainText(
      "Failed",
    );
    await runShell.getByTestId("workbench-git-open").click();
    await expect(page.getByTestId("git-panel")).toBeVisible();
    await expect(page).toHaveURL(/\bgit=open\b/);
    await expect(page).toHaveURL(/\binspector=closed\b/);

    // (3) Commit the uncommitted change.
    await page.getByTestId("git-panel-action-snapshotCommit").click();
    await page
      .getByTestId("git-panel-commit-message")
      .fill("e2e: commit from the git panel");

    const committed = responseTo(page, fx.runId, "snapshot-commit");

    await page.getByTestId("git-panel-commit-submit").click();
    expect((await committed).status()).toBe(200);

    // (4) Publish under the template's public name, pre-filled by the server.
    await expect(page.getByTestId("git-panel-name")).toHaveValue(
      fx.publicBranch,
    );

    const published = responseTo(page, fx.runId, "export-branch");

    await page.getByTestId("git-panel-action-exportBranch").click();
    expect((await published).status()).toBe(200);
    expect(
      git([
        "--git-dir",
        fx.remotePath,
        "rev-parse",
        `refs/heads/${fx.publicBranch}`,
      ]),
    ).toBe(git(["-C", fx.worktreePath, "rev-parse", "HEAD"]));

    // (5) Open the PR as a draft, from the public name to the target.
    await expect(page.getByTestId("git-panel-pr-title")).toHaveValue(
      `${fx.taskKey}: Fix the widget`,
    );
    await page.getByTestId("git-panel-pr-draft").check();

    const opened = responseTo(page, fx.runId, "pr");

    await page.getByTestId("git-panel-action-openPr").click();
    expect((await opened).status()).toBe(200);
    await page.reload();
    await expect(page.getByTestId("git-panel-pr-chip")).toContainText("open");
    expect(
      readFakeGhState().creates.filter(
        (request) => request.head === fx.publicBranch,
      ),
    ).toEqual([
      {
        head: fx.publicBranch,
        base: "main",
        title: `${fx.taskKey}: Fix the widget`,
        draft: true,
      },
    ]);
    const ownedPrs = readFakeGhState().prs.filter(
      (pr) => pr.head === fx.publicBranch,
    );

    expect(ownedPrs).toHaveLength(1);
    const [ownedPr] = ownedPrs;

    if (!ownedPr)
      throw new Error("Workbench PR was not recorded by the provider");
    expect(ownedPr.repository).toBe("workbench.invalid/maister-e2e/workbench-git");

    // (6) Finalize: outside Review the click is confirmed first (no readiness
    // is asserted), then the run is Done at the head the operator published.
    await page.getByTestId("git-panel-action-finalizePr").click();
    await expect(
      page.getByTestId("git-panel-pr-finalize-dialog"),
    ).toBeVisible();

    const finalized = responseTo(page, fx.runId, "pr/finalize");

    await page.getByTestId("git-panel-pr-finalize-confirm").click();
    expect((await finalized).status()).toBe(200);
    await expect(runShell.getByTestId("run-header-status")).toContainText(
      "Done",
      {
        timeout: 30_000,
      },
    );

    // The provider was asked to create exactly one PR — a finalize opens none —
    // and the finalize read the PR it declared delivered (Codex F5).
    expect(
      readFakeGhState().creates.filter(
        (request) => request.head === fx.publicBranch,
      ),
    ).toHaveLength(1);
    expect(readFakeGhState().views).toContain(ownedPr.number);

    // The board follows the run: a Done run whose worktree is still present is
    // in its shipping window, the In Delivery column (lib/board.ts).
    await page.goto(`/projects/${fx.projectSlug}`);
    await expect(
      page
        .getByRole("main")
        .locator('[data-stage="delivery"]')
        .getByText("Fix the widget"),
    ).toBeVisible();
  });

  test("reviews a fresh correction snapshot and rechecks its head before archive", async ({ page }) => {
    const fx = loadRunFixture("workbenchGit");
    const taskId = randomUUID();

    await withE2EDb(async (pool) => {
      const { rows: [source] } = await pool.query<{
        projectId: string;
        prompt: string;
        assignedAgentLinkId: string;
      }>(
        `SELECT project_id AS "projectId", prompt, assigned_agent_link_id AS "assignedAgentLinkId"
         FROM tasks WHERE id=$1 AND assigned_agent_link_id IS NOT NULL`,
        [fx.continuation.taskId],
      );
      if (!source) throw new Error("Missing assigned task for workbench archive");
      await insertAssignedTask(drizzle(pool), {
        ...source,
        id: taskId,
        number: 3,
        title: "Archive the reviewed checkout",
        status: "Backlog",
        stage: "Backlog",
        targetRevision: 1,
        targetSource: "explicit",
      });
    });
    const first = await launchAssignedTask(page, taskId);
    const base = await deliverReviewCommit(first, fx.continuation.mainBaseSha, "Checkout for archive");

    await waitForReview(first);
    await page.goto(`/projects/${fx.projectSlug}/tasks/3`);
    const preview = responseTo(page, first, "return-preview");

    await page.getByRole("main").getByTestId("task-return-action").click();
    expect((await preview).status()).toBe(200);
    const returned = responseTo(page, first, "return");

    await page.getByTestId("task-return-confirm").click();
    const receipt = await readReturnLaunchReceipt(page, await returned);
    const runId = await waitForTaskLaunchRun(receipt);

    await deliverReviewCommit(runId, base, "Resolve the review");
    await waitForReview(runId);
    const checkout = await singleValue<string>(
      "SELECT worktree_path AS value FROM workspaces WHERE run_id=$1", [runId],
    );

    if (!checkout) throw new Error("Missing correction checkout");
    writeFileSync(path.join(checkout, "checkout.txt"), "Additional edit", "utf8");
    await page.goto(`/runs/${runId}?inspector=closed`);
    const actions = page.getByTestId("run-shell-main").getByTestId("workbench-lifecycle-actions").filter({ visible: true });

    await actions.getByRole("button", { name: "Archive", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Archive workbench" });
    const publish = dialog.getByTestId("lifecycle-publish-then-remove");
    const review = dialog.getByTestId("lifecycle-publication-review");
    const snapshot = responseTo(page, runId, "snapshot-commit");

    await expect(dialog.getByTestId("lifecycle-review-snapshot")).toBeVisible();
    await expect(publish).toHaveCount(0);
    await dialog.getByTestId("lifecycle-review-snapshot").click();
    expect((await snapshot).status()).toBe(200);
    const snapHead = git(["-C", checkout, "rev-parse", "HEAD"]);

    await expect(review).toContainText(snapHead.slice(0, 12));
    git(["-C", checkout, "commit", "--allow-empty", "-m", "Later private work"]);
    const latest = git(["-C", checkout, "rev-parse", "HEAD"]);
    const stale = responseTo(page, runId, "export-branch");

    await publish.click();
    const refused = await stale;

    expect(refused.status()).toBe(409);
    expect((await refused.json()).details.reason).toBe("review_source_changed");
    await expect(review).toContainText(latest.slice(0, 12));
    const destination = await review.locator("code").innerText();
    const exported = responseTo(page, runId, "export-branch");
    const archived = responseTo(page, runId, "archive");

    await publish.click();
    const response = await exported;

    expect(response.status(), await response.text()).toBe(200);
    const { branchName, publicationReview } = response.request().postDataJSON();

    expect(destination).toBe(`origin/${branchName} @ ${latest.slice(0, 12)}`);
    expect(publicationReview).toMatch(/^[a-f0-9]{64}$/);
    expect((await archived).status()).toBe(200);
    expect(git(["--git-dir", fx.remotePath, "rev-parse", `refs/heads/${branchName}`])).toBe(latest);
  });

  test("E2E-XRB-05 traverses return-for-corrections existing-branch continuation, blocks bypasses, detects drift, and updates the original PR without duplicating it", async ({
    page,
    baseURL,
  }) => {
    if (!baseURL) throw new Error("Workbench delivery requires a configured browser base URL");
    const headers = { origin: new URL(baseURL).origin };
    const fx = loadRunFixture("workbenchGit");
    const { taskId, taskNumber, mainBaseSha } = fx.continuation;
    const runShell = page.locator('[data-testid="run-shell"]:visible');
    const predecessorRunId = await launchAssignedTask(page, taskId);
    const priorHead = await deliverReviewCommit(predecessorRunId, mainBaseSha, "Initial checkout");

    await waitForReview(predecessorRunId);
    const remoteBranch = "feature/checkout-fix";
    const exported = await page.request.post(`/api/runs/${predecessorRunId}/export-branch`, {
      headers,
      data: { remote: "origin", branchName: remoteBranch, force: false },
    });

    expect(exported.status(), await exported.text()).toBe(200);
    // A branch-only continuation publishes the reviewed ref, not the integration base.
    for (const [locale, strategy, target, manualPr] of [
      ["ru", "Опубликовать ветку", "Целевая ветка", "При создании или обновлении пул-реквеста вручную"],
      ["en", "Publish branch", "Integration target", "Creating or updating the pull request manually"],
    ] as const) {
      await page.context().addCookies([{ name: "NEXT_LOCALE", value: locale, url: baseURL }]);
      await page.goto(`/projects/${fx.projectSlug}/tasks/${taskNumber}`);
      const fresh = responseTo(page, predecessorRunId, "return-preview");

      await page.getByRole("main").getByTestId("task-return-action").click();
      expect((await fresh).status()).toBe(200);
      await expect(page.getByTestId("task-return-destination")).toContainText(`Pull request → main · ${manualPr}`);
      const branchOnly = responseTo(page, predecessorRunId, "return-preview");

      await page.getByTestId("task-return-continue-existing-branch").click();
      expect((await branchOnly).status()).toBe(200);
      await expect(page.getByTestId("task-return-destination"))
        .toContainText(`${strategy} → origin/${remoteBranch} · ${target}: main`);
    }
    const opened = await page.request.post(`/api/runs/${predecessorRunId}/pr`, {
      headers,
      data: { title: "Checkout", targetBranch: "main" },
    });

    expect(opened.status(), await opened.text()).toBe(200);
    const original = readFakeGhState().prs.find((pr) => pr.head === remoteBranch);

    if (!original) throw new Error("Provider did not create the predecessor PR");
    const { number: prNumber, url: prUrl } = original;

    await page.goto(`/projects/${fx.projectSlug}/tasks/${taskNumber}`);
    const review = page
      .getByRole("main")
      .getByTestId("task-agent-review-return-bar");

    await expect(review).toBeVisible();

    const initialPreview = responseTo(
      page,
      predecessorRunId,
      "return-preview",
    );

    await review.getByTestId("task-return-action").click();
    expect((await initialPreview).status()).toBe(200);
    await expect(
      review.getByTestId("task-return-existing-branch-section"),
    ).toBeVisible();
    await expect(
      review.getByTestId("task-return-existing-pr"),
    ).toContainText(`#${prNumber}`);

    const continuationPreviewPromise = responseTo(
      page,
      predecessorRunId,
      "return-preview",
    );

    await review
      .getByTestId("task-return-continue-existing-branch")
      .click();
    const continuationPreviewRes = await continuationPreviewPromise;

    expect(continuationPreviewRes.status()).toBe(200);
    await expect(page.getByTestId("task-return-destination")).toContainText("Pull request → main");
    const continuationPreviewBody = (await continuationPreviewRes.json()) as {
      branchContinuation?: {
        witnessDigest?: string;
        published?: { branch?: string; expectedPriorHead?: string };
        predecessor?: { pr?: { number?: number } | null };
      } | null;
    };

    expect(continuationPreviewBody.branchContinuation?.witnessDigest).toMatch(
      /^[a-f0-9]{64}$/,
    );
    expect(
      continuationPreviewBody.branchContinuation?.published?.branch,
    ).toBe(remoteBranch);
    expect(
      continuationPreviewBody.branchContinuation?.published?.expectedPriorHead,
    ).toBe(priorHead);
    expect(
      continuationPreviewBody.branchContinuation?.predecessor?.pr?.number,
    ).toBe(prNumber);

    await review
      .getByTestId("task-return-instructions")
      .fill("Apply review fixes on existing PR branch");
    const checkout = await singleValue<string>(
      "SELECT worktree_path AS value FROM workspaces WHERE run_id=$1", [predecessorRunId],
    );

    if (!checkout) throw new Error("Predecessor checkout is missing");
    git(["-C", checkout, "commit", "--allow-empty", "-m", "Private review correction"]);
    const privateHead = git(["-C", checkout, "rev-parse", "HEAD"]);
    const drift = responseTo(page, predecessorRunId, "return-preview");

    await page.getByTestId("task-return-refresh").click();
    const driftPreview = await (await drift).json();

    expect(driftPreview.existingBranchOption).toMatchObject({ eligible: false, unavailableReason: "seed_unpreserved" });
    await expect(page.getByTestId("task-return-confirm")).toBeDisabled();
    const branch = page.getByTestId("task-return-continue-existing-branch");
    const fresh = responseTo(page, predecessorRunId, "return-preview");

    await branch.click();
    const freshResponse = await fresh;

    expect(freshResponse.request().postDataJSON()).toEqual({ instructions: "Apply review fixes on existing PR branch" });
    expect(await freshResponse.json()).toMatchObject({
      seedReady: true, verifiedSeedSha: privateHead, previewDigest: expect.not.stringMatching(driftPreview.previewDigest),
    });
    await expect(page.getByTestId("task-return-confirm")).toBeEnabled();
    await expect(page.getByTestId("task-return-instructions")).toHaveValue("Apply review fixes on existing PR branch");

    // Restore the fixture only if the disposable checkout still has our commit.
    git(["-C", checkout, "update-ref", "HEAD", priorHead, privateHead]);
    const restored = responseTo(page, predecessorRunId, "return-preview");

    await page.getByTestId("task-return-refresh").click();
    expect((await restored).status()).toBe(200);
    await branch.click();

    const submittedReturn = responseTo(
      page,
      predecessorRunId,
      "return",
    );

    await review.getByTestId("task-return-confirm").click();
    const receipt = await readReturnLaunchReceipt(page, await submittedReturn);

    expect(receipt.taskId).toBe(taskId);
    const runId = await waitForTaskLaunchRun(receipt);

    expect(runId).not.toBe(predecessorRunId);
    const newHead = await deliverReviewCommit(runId, priorHead, "Address review feedback");

    await waitForReview(runId);
    const c = { runId, predecessorRunId, mainBaseSha, priorHead, newHead, remoteBranch, prNumber, prUrl };

    // (1) Open the successor Run's Git panel and verify the four-ref
    // continuation summary + original open PR link.
    await page.goto(`/runs/${c.runId}?inspector=closed`);
    await expect(runShell.getByTestId("run-header-status")).toContainText(
      "Review",
    );
    await runShell.getByTestId("workbench-git-open").click();
    await expect(page.getByTestId("git-panel")).toBeVisible();

    const contBox = page.getByTestId("git-panel-branch-continuation");

    await expect(contBox).toBeVisible();
    await expect(contBox).toContainText(`refs/heads/${c.remoteBranch}`);
    await expect(contBox).toContainText(c.priorHead.slice(0, 12));
    await expect(contBox).toContainText(`origin/${c.remoteBranch}`);
    await expect(contBox).toContainText("main");
    await expect(
      page.getByTestId("git-panel-continuation-pr-link"),
    ).toHaveAttribute("href", c.prUrl);
    await expect(
      page.getByTestId("git-panel-continuation-pr-link"),
    ).toContainText(`#${c.prNumber}`);

    // (2) Verify every independent bypass route fails closed before confirmation.
    const exportBypass = await page.request.post(
      `/api/runs/${c.runId}/export-branch`,
      {
        headers,
        data: { remote: "origin", branchName: c.remoteBranch, force: false },
      },
    );

    expect(exportBypass.status()).toBe(409);
    expect((await exportBypass.json()).details?.reason).toBe(
      "existing_branch_confirmation_required",
    );

    const syncBypass = await page.request.post(`/api/runs/${c.runId}/sync`, {
      headers,
      data: { onto: "target", strategy: "rebase", push: true },
    });

    expect(syncBypass.status()).toBe(409);
    expect((await syncBypass.json()).details?.reason).toBe(
      "existing_branch_confirmation_required",
    );

    const prBypass = await page.request.post(`/api/runs/${c.runId}/pr`, {
      headers,
      data: { title: "Duplicate PR", targetBranch: "main" },
    });

    expect(prBypass.status()).toBe(409);
    expect((await prBypass.json()).details?.reason).toBe(
      "duplicate_pr_forbidden",
    );

    const unconfirmedPromote = await page.request.post(
      `/api/runs/${c.runId}/promote`,
      {
        headers,
        data: {
          deliveryPolicyOverride: {
            strategy: "pull_request",
            targetBranch: "main",
          },
          reviewedTargetCommit: c.mainBaseSha,
        },
      },
    );

    expect(unconfirmedPromote.status()).toBe(409);
    expect((await unconfirmedPromote.json()).details?.reason).toBe(
      "existing_branch_confirmation_required",
    );

    const driftOverrideAttempt = await page.request.post(
      `/api/runs/${c.runId}/promote`,
      {
        headers,
        data: {
          deliveryPolicyOverride: {
            strategy: "pull_request",
            targetBranch: "main",
          },
          reviewedTargetCommit: c.mainBaseSha,
          allowTargetDrift: true,
          confirmExistingBranchUpdate: {
            predecessorRunId: c.predecessorRunId,
            remote: "origin",
            remoteBranch: c.remoteBranch,
            expectedPriorHead: c.priorHead,
            expectedPrNumber: c.prNumber,
          },
        },
      },
    );

    expect(driftOverrideAttempt.status()).toBe(409);
    expect((await driftOverrideAttempt.json()).details?.reason).toBe(
      "allow_target_drift_forbidden",
    );

    // A second Git writer advances the checkout after consent. Forward
    // the original POST unchanged and require a fresh review.
    const worktree = await singleValue<string>(
      "SELECT worktree_path AS value FROM workspaces WHERE run_id=$1",
      [c.runId],
    );

    if (!worktree) throw new Error("Missing successor checkout");
    await page.getByTestId("git-panel-continuation-confirm").click();
    await expect(page.getByTestId("git-panel-continuation-dialog")).toContainText(
      c.newHead.slice(0, 12),
    );
    await page.route(`**/api/runs/${c.runId}/promote`, async (route) => {
      writeFileSync(path.join(worktree, "checkout.txt"), "A later edit", "utf8");
      git(["-C", worktree, "commit", "-am", "Commit after consent"]);
      await route.continue();
    }, { times: 1 });

    const stale = responseTo(page, c.runId, "promote");

    await page.getByTestId("git-panel-continuation-submit").click();
    const refused = await stale;

    expect(refused.status()).toBe(409);
    expect((await refused.json()).details?.reason).toBe("review_source_changed");
    expect(git(["--git-dir", fx.remotePath, "rev-parse", `refs/heads/${c.remoteBranch}`])).toBe(c.priorHead);
    const reviewedHead = git(["-C", worktree, "rev-parse", "HEAD"]);

    expect(reviewedHead).not.toBe(c.newHead);

    // (3) Simulate remote drift: move origin/feature/cart to a different commit
    // (mainBaseSha) and verify the UI surfaces the conflict banner and disables
    // confirmation without any false update or history rewrite.
    git([
      "--git-dir",
      fx.remotePath,
      "update-ref",
      `refs/heads/${c.remoteBranch}`,
      c.mainBaseSha,
    ]);
    try {
      await page.reload();
      await expect(
        page.getByTestId("git-panel-continuation-conflict"),
      ).toBeVisible();
      await expect(
        page.getByTestId("git-panel-continuation-confirm"),
      ).toBeDisabled();
    } finally {
      // Restore expected prior head for the authorized update check.
      git([
        "--git-dir",
        fx.remotePath,
        "update-ref",
        `refs/heads/${c.remoteBranch}`,
        c.priorHead,
      ]);
    }

    // (4) Reload cleanly, confirm the existing-branch update in the UI dialog,
    // and verify the remote branch advances to `reviewedHead`, `main` stays untouched,
    // zero duplicate PRs are created, and the original PR is verified.
    await page.reload();
    await expect(
      page.getByTestId("git-panel-continuation-conflict"),
    ).toHaveCount(0);
    await expect(
      page.getByTestId("git-panel-continuation-confirm"),
    ).toBeEnabled();
    await page.getByTestId("git-panel-continuation-confirm").click();
    await expect(
      page.getByTestId("git-panel-continuation-dialog"),
    ).toContainText(reviewedHead.slice(0, 12));

    const promoted = responseTo(page, c.runId, "promote");

    await page.getByTestId("git-panel-continuation-submit").click();
    expect((await promoted).status()).toBe(200);

    await expect(runShell.getByTestId("run-header-status")).toContainText(
      "Done",
      { timeout: 30_000 },
    );
    await expect(
      page.getByTestId("git-panel-continuation-verified"),
    ).toBeVisible();

    expect(
      git([
        "--git-dir",
        fx.remotePath,
        "rev-parse",
        `refs/heads/${c.remoteBranch}`,
      ]),
    ).toBe(reviewedHead);
    expect(
      git(["--git-dir", fx.remotePath, "rev-parse", "refs/heads/main"]),
    ).toBe(c.mainBaseSha);

    const ghState = readFakeGhState();

    expect(
      ghState.creates.filter((req) => req.head === c.remoteBranch),
    ).toHaveLength(1);
    expect(ghState.views).toContain(c.prNumber);

    // A published PR leaves the task in flight. Only the latest attempt
    // may offer a correction, even if the predecessor's PR remains open.
    await page.goto(`/runs/${c.runId}`);
    // The inactive responsive layout can remain mounted during hydration.
    // Exercise the action in the same visible Run shell as the status.
    await expect(runShell.getByTestId("run-header-status")).toContainText("Done");
    const runCorrection = responseTo(page, c.runId, "return-preview");

    await runShell.getByRole("button", { name: "Return for corrections", exact: true }).click();
    expect((await runCorrection).status()).toBe(200);
    await expect(runShell.getByTestId("task-return-destination")).toContainText("Pull request → main");
    await page.goto(`/projects/${fx.projectSlug}/tasks/${taskNumber}`);
    const pendingCorrection = responseTo(page, c.runId, "return-preview");

    await page.getByRole("main").getByTestId("task-return-action").click();
    expect((await pendingCorrection).status()).toBe(200);
    await expect(page.getByTestId("task-return-reopen-confirm")).toHaveCount(0);
    await page.goto(`/runs/${c.predecessorRunId}`);
    await expect(runShell.getByTestId("run-header-status")).toBeVisible();
    await expect(runShell.getByTestId("task-return-action")).toHaveCount(0);
  });
});

for (const [locale, label, expected] of [
  [
    "en",
    "Pull from origin",
    "The repository is busy with another operation. Try again shortly.",
  ],
  [
    "ru",
    "Обновить из origin",
    "В репозитории выполняется другая операция. Повторите попытку чуть позже.",
  ],
] as const) {
  test(`E2E-APR-10 shows repository contention on project Files in ${locale}`, async ({
    page,
    baseURL,
  }) => {
    const { projectSlug } = loadRunFixture("workbenchGit");

    await page
      .context()
      .addCookies([{ name: "NEXT_LOCALE", value: locale, url: baseURL! }]);
    await page.route(
      `**/api/projects/${projectSlug}/remotes`,
      async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        await route.fulfill({
          status: 409,
          json: {
            code: "CONFLICT",
            details: { reason: "operation_busy" },
          },
        });
      },
    );
    await page.goto(`/projects/${projectSlug}?tab=repo`);
    await page.getByRole("button", { name: label }).click();
    await expect(
      page.getByRole("alert").filter({ hasText: expected }).first(),
    ).toBeVisible();
  });
}
