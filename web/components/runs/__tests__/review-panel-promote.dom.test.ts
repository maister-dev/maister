// @vitest-environment jsdom

// ADR-181 (C): what the review panel shows when Promote is refused. A squashing
// PR promotion whose forced update would drop commits only the PR branch has is
// a CONFLICT too, but no merge conflict: the panel says what happened and links
// the git panel's Update — never the "resolve manually: git merge" card.

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useTranslations: (namespace: string) => (key: string) =>
    `${namespace}.${key}`,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/runs/run-1",
}));

vi.mock("@/components/workbench/diff-view", () => ({ DiffView: () => null }));

import { ReviewPanel } from "@/components/runs/review-panel";

type ReviewPanelProps = Parameters<typeof ReviewPanel>[0];

const UPDATE_HREF = "/runs/run-1?git=update";

const roots: Root[] = [];

it("offers every promotion policy in the portaled picker", async () => {
  render("merge");
  const trigger = document.querySelector<HTMLButtonElement>(
    'button[aria-haspopup="listbox"]',
  )!;

  await act(async () => trigger.click());
  const options = [...document.querySelectorAll('[role="option"]')];

  expect(options.map((option) => option.getAttribute("data-key"))).toEqual([
    "v:merge",
    "v:rebase_merge",
    "v:pull_request",
    "v:ai_rebase_merge",
  ]);
});

function render(
  promotionMode: ReviewPanelProps["promotionMode"],
  extra: Partial<ReviewPanelProps> = {},
): void {
  const container = document.createElement("div");
  const root = createRoot(container);

  document.body.appendChild(container);
  roots.push(root);

  const props = {
    runId: "run-1",
    baseBranch: "main",
    baseCommit: "abc1234def5678",
    runBranch: "maister/feature-x",
    targetBranch: "main",
    promotionMode,
    deliveryPolicy: {
      strategy: promotionMode,
      push: "on_success",
      trigger: "manual",
      targetBranch: "main",
    },
    reviewedTargetCommit: "deadbeefcafe0123",
    readiness: {
      readiness: "ready",
      externalGates: [],
      requiredArtifacts: [],
      reasons: [],
    },
    diff: { files: [], perFile: [], truncated: false },
    labels: {
      promoteTo: "run.promoteTo",
      promotionMode: "run.promotionMode",
      readinessReady: "run.readinessReady",
      readinessBlocked: "run.readinessBlocked",
      prLink: "run.prLink",
      targetDrift: "run.targetDrift",
      promoteAnyway: "run.promoteAnyway",
      diffTruncated: "run.diffTruncated",
      promoteTruncated: "run.promoteTruncated",
      promotionMerge: "run.promotionMerge",
      promotionRebaseMerge: "run.promotionRebaseMerge",
      promotionPullRequest: "run.promotionPullRequest",
      promotionAiRebaseMerge: "run.promotionAiRebaseMerge",
      behindAhead: "run.behindAhead",
      syncBranch: "run.syncBranch",
      syncInProgress: "run.syncInProgress",
      resolveWithAgent: "run.resolveWithAgent",
      autoFinalize: "run.autoFinalize",
      autoFinalizeHint: "run.autoFinalizeHint",
    },
    sync: { inProgress: null },
    updateHref: UPDATE_HREF,
    ...extra,
  } as unknown as ReviewPanelProps;

  act(() => {
    root.render(createElement(ReviewPanel, props));
  });
}

function refuseWith(body: Record<string, unknown>): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(JSON.stringify(body), {
          status: 409,
          headers: { "content-type": "application/json" },
        }),
    ),
  );
}

function byTestId(id: string): HTMLElement | null {
  return document.body.querySelector<HTMLElement>(`[data-testid="${id}"]`);
}

async function promote(): Promise<void> {
  const button = byTestId("review-promote");

  if (!button) throw new Error("missing the Promote button");

  await act(async () => {
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  for (const root of roots) act(() => root.unmount());
  roots.length = 0;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe("ReviewPanel — a refused Promote", () => {
  it("says the PR branch keeps commits the run lacks and links Update, not the merge-conflict card", async () => {
    refuseWith({
      code: "CONFLICT",
      message: "server text",
      details: { reason: "publication_diverged" },
    });
    render("pull_request");

    await promote();

    const notice = byTestId("review-publication-diverged");

    expect(notice?.textContent).toContain("run.publicationDiverged");
    expect(
      byTestId("review-publication-diverged-update")?.getAttribute("href"),
    ).toBe(UPDATE_HREF);
    expect(byTestId("review-conflict")).toBeNull();
    expect(document.body.textContent).not.toContain("server text");
  });

  it("says the merged PR lacks the run's later commits, not a generic refusal", async () => {
    refuseWith({
      code: "PRECONDITION",
      message: "server text",
      details: { reason: "merged_pr_behind" },
    });
    render("pull_request");

    await promote();

    expect(document.body.textContent).toContain("run.mergedPrBehind");
    expect(document.body.textContent).not.toContain("server text");
    expect(byTestId("review-conflict")).toBeNull();
  });

  it("offers branch synchronization when Git rejects a PR push", async () => {
    refuseWith({ code: "CONFLICT", details: { reason: "non_fast_forward" } });
    render("pull_request");

    await promote();

    const [, request] = vi.mocked(fetch).mock.calls[0]!;

    expect(JSON.parse(request?.body as string)).toMatchObject({
      deliveryPolicyOverride: { strategy: "pull_request" },
    });
    expect(document.body.textContent).toContain("run.publicationPushRejected");
    expect(byTestId("review-publication-diverged-update")).not.toBeNull();
    expect(byTestId("review-conflict")).toBeNull();
  });

  it("reports an unclassified conflict as a run-state conflict", async () => {
    refuseWith({ code: "CONFLICT", message: "another promotion is active" });
    render("pull_request");

    await promote();

    expect(document.body.textContent).toContain("run.error.CONFLICT");
    expect(byTestId("review-conflict")).toBeNull();
  });

  it("shows the sanitized GitHub CLI diagnostic for a refused PR", async () => {
    const message = "gh pr create failed: HTTP 403: Resource not accessible";

    refuseWith({
      code: "EXECUTOR_UNAVAILABLE",
      message,
      details: { reason: "github_cli_failed" },
    });
    render("pull_request");

    await promote();

    expect(document.body.textContent).toContain(message);
    expect(byTestId("review-conflict")).toBeNull();
  });

  it.each([
    ["merge", "merge_conflict", "git merge --no-ff maister/feature-x"],
    ["rebase_merge", "rebase_conflict", "git rebase main"],
  ] as const)(
    "shows the actual Git operation for %s conflicts",
    async (mode, reason, command) => {
      refuseWith({ code: "CONFLICT", details: { reason } });
      render(mode);

      await promote();

      expect(byTestId("review-conflict")?.textContent).toContain(command);
      expect(byTestId("review-publication-diverged")).toBeNull();
    },
  );

  it("renders the conflict recovery card with the update link for addressed sync_conflict refusals without local repo commands", async () => {
    refuseWith({ code: "CONFLICT", details: { reason: "sync_conflict" } });
    render("merge", {
      parentRepoPath: null,
      displayParentRepoPath: null,
    });

    await promote();

    const conflict = byTestId("review-conflict");

    expect(conflict).not.toBeNull();
    expect(conflict?.textContent).toContain("workbenchGit.errors.sync_conflict");
    expect(conflict?.textContent).toContain("main");
    expect(conflict?.textContent).toContain("maister/feature-x");
    expect(conflict?.textContent).not.toContain("run.conflictRepo");
    expect(conflict?.textContent).not.toContain("run.conflictCommand");
    expect(conflict?.textContent).not.toContain("git merge");
    expect(conflict?.textContent).not.toContain("git rebase");
    expect(
      byTestId("review-conflict-resolve-agent")?.getAttribute("href"),
    ).toBe(UPDATE_HREF);
  });
});

// ADR-207: partial work is recorded on the Run before the promotion opens the PR.
describe("ReviewPanel — partial work on a pull-request promotion", () => {
  it("records resolvesTask=false before promoting when the box is checked", async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init: RequestInit) =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    vi.stubGlobal("fetch", fetchMock);
    render("pull_request", { taskResolutionEditable: true });

    const partial = byTestId("review-partial-work")?.querySelector("input");

    if (!partial) throw new Error("missing the partial-work checkbox");
    await act(async () => {
      partial.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await promote();

    const requests = fetchMock.mock.calls.map(([url, init]) => [
      url,
      init.method,
      JSON.parse(String(init.body)),
    ]);

    expect(requests[0]).toEqual([
      "/api/runs/run-1/delivery-policy",
      "PATCH",
      { action: "set_task_resolution", resolvesTask: false },
    ]);
    expect(requests[1].slice(0, 2)).toEqual([
      "/api/runs/run-1/promote",
      "POST",
    ]);
  });

  it.each([
    ["a merge promotion", "merge" as const, true],
    ["a run whose resolution is not editable", "pull_request" as const, false],
  ])("offers no partial choice for %s", (_name, mode, editable) => {
    render(mode, { taskResolutionEditable: editable });

    expect(byTestId("review-partial-work")).toBeNull();
  });
});

describe("Supervisor delivery from a local-only run", () => {
  it("explains dirty worktrees before offering delivery", () => {
    render("merge", { addressedDirty: true });
    expect(byTestId("review-readiness")?.textContent).toContain(
      "run.addressedDirty",
    );
    expect(byTestId("review-promote")).toBeNull();
  });

  const reviewedSource = {
    head: "a".repeat(40),
    fingerprint: "sha256:" + "b".repeat(64),
  };

  it.each(["publish_branch", "pull_request"] as const)(
    "requires a newly confirmed public name after a refused addressed %s creation",
    async (mode) => {
      refuseWith({ code: "CONFLICT", details: { reason: "fresh_branch_required" } });
      render(mode, { reviewedSource });
      await promote();
      const branch = byTestId("review-fresh-branch");
      const consent = byTestId("review-push-consent")?.querySelector("input");

      expect(document.body.textContent).toContain("workbenchGit.errors.fresh_branch_required");
      if (!(branch instanceof HTMLInputElement) || !consent) throw new Error("Missing branch review");
      const edit = async (value: string) => act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(branch, value);
        branch.dispatchEvent(new Event("input", { bubbles: true }));
      });

      await edit("main");
      await promote();
      await edit("review/alternate");
      await act(async () => consent.click());
      await edit("review/final");
      expect(consent.checked).toBe(false);
      await promote();
      expect(fetch).toHaveBeenCalledOnce();
      await act(async () => consent.click());
      await promote();
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(JSON.parse(String(vi.mocked(fetch).mock.calls[1]?.[1]?.body))).toMatchObject({
        freshBranchName: "review/final", reviewedSource,
        ...(mode === "pull_request" ? { reviewedTargetCommit: "deadbeefcafe0123" } : {}),
      });
      expect(consent.checked).toBe(false);
    },
  );

  it.each(["publish_branch", "pull_request"] as const)(
    "binds addressed %s to fresh source and explicit existing-branch consent",
    async (mode) => {
      const continuation = {
        predecessorRunId: "previous",
        remote: "origin",
        remoteBranch: "feature/cart",
        expectedPriorHead: "c".repeat(40),
        expectedPrNumber: mode === "pull_request" ? 42 : null,
      };

      refuseWith({ code: "PRECONDITION" });
      render(mode, { reviewedSource, continuation });
      if (mode === "pull_request") {
        expect(byTestId("review-promote")?.textContent).toContain(
          "workbenchGit.continuation.confirmPrAction",
        );
      }
      await promote();
      expect(fetch).not.toHaveBeenCalled();
      expect(document.querySelector('button[aria-haspopup="listbox"]')).toBeNull();
      const consent = byTestId("review-push-consent")?.querySelector("input");

      if (!consent) throw new Error("Missing existing-branch consent");
      await act(async () => consent.click());
      await promote();
      expect(fetch).toHaveBeenCalledTimes(1);
      const request = vi.mocked(fetch).mock.calls[0]![1];
      const body = JSON.parse(String(request?.body));

      expect(body).toMatchObject({
        deliveryPolicyOverride: { strategy: mode, trigger: "manual" },
        confirmExistingBranchUpdate: continuation,
        reviewedSource,
      });
      expect(body.reviewedTargetCommit).toBe("deadbeefcafe0123");
      expect(body.allowTargetDrift).toBeUndefined();
    },
  );

  it.each(["merge", "pull_request"] as const)(
    "requires explicit push consent and sends both review guards for %s",
    async (mode) => {
      refuseWith({
        code: "PRECONDITION",
        details: { reason: "workspace_protocol_unsupported" },
      });
      render(mode, {
        reviewedSource,
        deliveryPolicy: {
          strategy: mode,
          trigger: "manual",
          targetBranch: "main",
          push: "never",
        },
      });
      await promote();
      expect(fetch).not.toHaveBeenCalled();
      const consent = byTestId("review-push-consent")?.querySelector("input");

      if (!consent) throw new Error("Missing push consent");
      await act(async () => consent.click());
      await promote();
      expect(fetch).toHaveBeenCalledTimes(1);
      const request = vi.mocked(fetch).mock.calls[0]![1];

      expect(JSON.parse(String(request?.body))).toMatchObject({
        deliveryPolicyOverride: {
          strategy: mode,
          trigger: "manual",
          push: "on_success",
        },
        reviewedTargetCommit: "deadbeefcafe0123",
        reviewedSource,
      });
      expect(document.body.textContent).toContain(
        "run.addressedDeliveryUnsupported",
      );
    },
  );
});
