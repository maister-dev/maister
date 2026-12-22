// M18 Phase 4 (T4.1): the base→run→target review surface + branch-targeted
// promotion + conflict handoff, end-to-end through the real UI + the shared
// promote route. ONE seeded project (`e2e-m18`) with a REAL parent git repo (a
// `release` target + a base commit) and THREE flow runs parked at
// `status='Review'`, each on its OWN run branch + worktree carrying a committed
// change (e2e/_seed/seed-e2e.ts seedM18Fixture):
//
//   • merge    — run branch off `release` with a non-conflicting commit. The
//     ReviewPanel shows the diff + "Promote to release"; clicking promote
//     (local_merge) runs the real `git merge --no-ff` and the run reaches `Done`.
//   • conflict — run branch + `release` edit the SAME line, so the `--no-ff`
//     merge aborts → the conflict/assignment card surfaces (parent repo path,
//     target, run branch, failing command). The run stays `Review`.
//   • pr       — promotion_mode `pull_request` with a PRE-SEEDED `pr_url`/
//     `pr_number`. PR exec is NOT run in CI — the panel renders the PR link /
//     `PR #N` for display only.
//
// RED until: (a) `getRunDetail` returns `runKind` + branch fields, (b) the
// run-detail page renders `components/runs/review-panel.tsx` for flow `Review`
// runs, and (c) `playwright.config.ts` AUTHED_SPEC matches `m18-.*` (the
// Implementor must add it — see the QA report).
import { readFileSync } from "node:fs";

import { test, expect } from "@playwright/test";

import { browserStatePath } from "./_seed/state";
import { withE2EDb } from "./_seed/db";

type M18Fixture = {
  projectSlug: string;
  repoPath: string;
  mergeRunId: string;
  mergeBranch: string;
  mergeTargetBranch: string;
  conflictRunId: string;
  conflictBranch: string;
  conflictTargetBranch: string;
  prRunId: string;
  prBranch: string;
  prUrl: string;
  prNumber: number;
};

function loadFixture(): M18Fixture {
  const all = JSON.parse(
    readFileSync(browserStatePath("auth/fixtures.json"), "utf8"),
  ) as { byKey: { m18: M18Fixture } };

  return all.byKey.m18;
}

test("merge scenario — ReviewPanel shows the diff and promotes (local_merge) to Done", async ({
  page,
}) => {
  const fx = loadFixture();
  const original = await withE2EDb(async (pool) => {
    const {
      rows: [row],
    } = await pool.query<{ flow_id: string; flow_revision_id: string | null }>(
      "SELECT flow_id, flow_revision_id FROM runs WHERE id=$1",
      [fx.mergeRunId],
    );

    await pool.query(
      "UPDATE runs SET run_kind='agent',agent_kind='code_delivery',agent_workspace='worktree',flow_id=NULL,flow_revision_id=NULL WHERE id=$1",
      [fx.mergeRunId],
    );

    return row;
  });

  try {
    await page.goto(`/runs/${fx.mergeRunId}`);
    await expect(
      page.getByTestId("run-header-promote").filter({ visible: true }),
    ).toBeEnabled();
    await expect(page.getByTestId("flow-verification")).toHaveCount(0);
  } finally {
    await withE2EDb((pool) =>
      pool.query(
        "UPDATE runs SET run_kind='flow',agent_kind=NULL,agent_workspace=NULL,flow_id=$2,flow_revision_id=$3 WHERE id=$1",
        [fx.mergeRunId, original.flow_id, original.flow_revision_id],
      ),
    );
  }

  await page.goto(`/runs/${fx.mergeRunId}`);

  // The base→run→target review surface renders for the flow Review run: all
  // three branch names appear, and the diff is shown in the ADR-066 diff-view
  // (git-diff-view), not a raw <pre>.
  await expect(
    page.getByText(fx.mergeBranch, { exact: false }).first(),
  ).toBeVisible();
  await expect(
    page.getByText(fx.mergeTargetBranch, { exact: false }).first(),
  ).toBeVisible();
  const diffView = page
    .getByTestId("review-panel")
    .filter({ visible: true })
    .getByTestId("diff-view");

  await expect(diffView).toBeVisible();
  await expect(diffView).toContainText("clean merge change");

  // An immediately promotable review exposes the shared operation in the
  // header, not a weaker route or a duplicate request shape.
  const promote = page
    .getByTestId("run-header-promote")
    .filter({ visible: true });

  await expect(promote).toBeVisible();

  // Click promote: the shared route runs the real `git merge --no-ff` against
  // `release` and finalizes the run to `Done`.
  const promoteResponse = page.waitForResponse(
    (r) =>
      r.url().includes(`/api/runs/${fx.mergeRunId}/promote`) &&
      r.request().method() === "POST",
  );

  await promote.click();

  const res = await promoteResponse;

  expect(res.status()).toBe(200);
  expect(res.request().postDataJSON()).toMatchObject({
    targetBranch: fx.mergeTargetBranch,
    deliveryPolicyOverride: {
      targetBranch: fx.mergeTargetBranch,
      trigger: "manual",
    },
  });

  // The run reaches `Done` — reload the run-detail page and assert THIS run's
  // status badge. Deliberately not a page-wide `getByText("Done")`: the
  // active-workspaces rail is shared chrome on every page and renders a
  // hover-only `status-tooltip` span per sibling run, so a text match resolves
  // a hidden element (or another run's status) instead of this run's badge.
  await page.goto(`/runs/${fx.mergeRunId}`);
  await expect(
    page.getByTestId("run-header-status").filter({ visible: true }),
  ).toHaveText("Run: Done");
});

test("conflict scenario — a failed local_merge surfaces the conflict/assignment card", async ({
  page,
}) => {
  const fx = loadFixture();

  await page.goto(`/runs/${fx.conflictRunId}`);

  const promote = page.getByRole("button", {
    name: new RegExp(fx.conflictTargetBranch),
  });

  await expect(promote).toBeVisible();

  const promoteResponse = page.waitForResponse(
    (r) =>
      r.url().includes(`/api/runs/${fx.conflictRunId}/promote`) &&
      r.request().method() === "POST",
  );

  await promote.click();

  const res = await promoteResponse;

  // The `--no-ff` merge aborts → CONFLICT (409); the run stays `Review`.
  expect(res.status()).toBe(409);

  const body = (await res.json()) as { code?: string };

  expect(body.code).toBe("CONFLICT");

  // The conflict handoff card surfaces the manual-resolution context: the
  // parent repo path, the run branch, and the target branch are named so the
  // operator can resolve by hand.
  await expect(
    page.getByText(fx.repoPath, { exact: false }).first(),
  ).toBeVisible();
  await expect(
    page.getByText(fx.conflictBranch, { exact: false }).first(),
  ).toBeVisible();

  // The run did NOT advance to Done — read THIS run's badge rather than
  // counting page-wide "Done" text, which the shared active-workspaces rail
  // supplies for sibling runs.
  await expect(
    page.getByTestId("run-header-status").filter({ visible: true }),
  ).toHaveText("Run: Review");
});

test("pr scenario — pull_request promotion mode renders the pre-seeded PR link (display only)", async ({
  page,
}) => {
  const fx = loadFixture();

  await page.goto(`/runs/${fx.prRunId}`);

  // The PR-mode run carries a pre-seeded pr_url/pr_number; the panel renders the
  // PR link / `PR #N`. No promote exec is performed in CI.
  const review = page.getByTestId("review-panel").filter({ visible: true });
  const link = review.getByRole("link", {
    name: `Pull request #${fx.prNumber}`,
  });

  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute("href", fx.prUrl);
});
