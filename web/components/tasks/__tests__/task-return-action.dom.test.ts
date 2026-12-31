// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const { refreshMock } = vi.hoisted(() => ({
  refreshMock: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: refreshMock }),
}));

import { TaskReturnAction } from "@/components/tasks/task-return-action";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const labels = {
  refreshPreview: "Refresh preview",
  refreshRequired: "Refresh after edits",
  prAutomaticPush: "Automatically push PR branch",
  prManualPush: "Manually push PR branch",
  branchManualPush: "Manual branch push",
  newBranch: "New branch",
  integrationTarget: "Integration target",
  pushOnSuccess: "Push after merge",
  pushNever: "No merge push",
  branchReasons: { prior_head_changed: "Branch moved" },
  feedbackTooLong: "Shorten feedback",
  commentLimit: "Select up to 50 comments",
  deliveryLabel: "Delivery",
  automatic: "Automatic",
  manual: "Manual",
  branchUnavailable: "Branch unavailable",
  conflictingLaunch: "Competing launch",
  strategies: {
    merge: "Merge", pull_request: "PR", publish_branch: "Publish",
    ai_rebase_merge: "AI", rebase_merge: "Rebase",
  },
  button: "Return for corrections",
  dialogTitle: "Return for corrections",
  loadingPreview: "Loading…",
  responsibleAgent: "Responsible agent",
  seedLabel: "Verified seed",
  seedKinds: {
    retained_result: "Retained result",
    delivered_base: "Delivered base",
    verified_head: "Verified head",
    preserved_snapshot: "Preserved snapshot",
  },
  seedBlocked: "Blocked",
  feedbackHeading: "Feedback",
  feedbackEmpty: "No comments",
  instructionsLabel: "Instructions",
  instructionsPlaceholder: "Fix...",
  reopenConfirm: "Reopen",
  continueExistingBranch:
    "Continue existing branch ({branch}) instead of opening a new branch",
  continueExistingBranchPr: "Updates existing PR #{number} → {baseBranch}",
  continueExistingBranchUnavailable: "Unavailable ({reason})",
  cancel: "Cancel",
  submit: "Create correction attempt",
  submitting: "Creating…",
  submittedQueued: "Queued",
  errorPreview: "Preview failed",
  errorSubmit: "Submit failed",
};

function makePreview(overrides: Record<string, unknown> = {}) {
  return {
    runId: "run-1",
    taskId: "task-1",
    taskRevision: 3,
    targetRevision: 2,
    attachmentId: "link-1",
    agentId: "team:dev",
    agentName: "Developer",
    deliveryObligation: "code_delivery",
    destination: { strategy: "pull_request", trigger: "manual", push: "never", targetBranch: "main" },
    seedKind: "preserved_snapshot",
    seedReady: true,
    verifiedSeedSha: "a".repeat(40),
    blockers: [],
    availableActions: ["return", "inspect"],
    reopenRequired: false,
    existingBranchOption: {
      eligible: true,
      remote: "origin",
      remoteBranch: "feature/cart",
      prNumber: 42,
      prUrl: "https://github.com/example/repo/pull/42",
      baseBranch: "main",
      priorHeadSha: "a".repeat(40),
      unavailableReason: null,
    },
    availableComments: [],
    previewDigest: "b".repeat(64),
    ...overrides,
  };
}

describe("TaskReturnAction existing-branch continuation UI (F21)", () => {
  it("requests preview with continueExistingBranch=true when opted in and submits it on confirmation", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(makePreview({
          destination: { strategy: "publish_branch", trigger: "manual", push: "never", targetBranch: "main" },
        })), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify(
            makePreview({
              previewDigest: "c".repeat(64),
              branchContinuation: {
                witnessDigest: "d".repeat(64),
                preparation: {
                  commitSha: "a".repeat(40),
                  remote: "origin",
                  ref: "refs/heads/feature/cart",
                },
                published: {
                  remote: "origin",
                  branch: "feature/cart",
                  expectedPriorHead: "a".repeat(40),
                },
                target: { branch: "main", ref: "refs/heads/main" },
                predecessor: {
                  pr: {
                    number: 42,
                    url: "https://github.com/example/repo/pull/42",
                    baseBranch: "main",
                  },
                },
              },
            }),
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ kind: "transferred" }), {
          status: 201,
          headers: { "content-type": "application/json" },
        }),
      );

    vi.stubGlobal("fetch", fetchMock);

    const host = document.createElement("div");

    document.body.appendChild(host);
    const root = createRoot(host);

    roots.push(root);

    act(() => {
      root.render(createElement(TaskReturnAction, { runId: "run-1", labels }));
    });

    const openBtn = host.querySelector(
      '[data-testid="task-return-action"]',
    ) as HTMLButtonElement;

    act(() => {
      openBtn.click();
    });
    await act(async () => {
      vi.advanceTimersByTime(200);
      await Promise.resolve();
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const destination = () => host.querySelector('[data-testid="task-return-destination"]')?.textContent;

    expect(destination()).toContain("Publish → New branch · Integration target: main · Manual branch push");
    expect(
      host.querySelector('[data-testid="task-return-existing-pr"]')
        ?.textContent,
    ).toContain("PR #42");
    expect(
      host.querySelector('[data-testid="task-return-instructions"]'),
    ).toBeInstanceOf(HTMLTextAreaElement);

    const toggleWrap = host.querySelector(
      '[data-testid="task-return-continue-existing-branch"]',
    );
    const checkbox = (
      toggleWrap instanceof HTMLInputElement
        ? toggleWrap
        : toggleWrap?.querySelector('input[type="checkbox"]')
    ) as HTMLInputElement;

    act(() => {
      checkbox.click();
    });
    await act(async () => {
      vi.advanceTimersByTime(200);
      await Promise.resolve();
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const secondPreviewBody = JSON.parse(
      String(fetchMock.mock.calls[1]?.[1]?.body),
    );

    expect(secondPreviewBody).toEqual({ continueExistingBranch: true });
    expect(destination()).toContain("PR → main · Manually push PR branch");

    const confirmBtn = host.querySelector(
      '[data-testid="task-return-confirm"]',
    ) as HTMLButtonElement;

    expect(confirmBtn.disabled).toBe(false);
    await act(async () => {
      confirmBtn.click();
      await Promise.resolve();
    });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(String(fetchMock.mock.calls[2]?.[0])).toContain(
      "/api/runs/run-1/return",
    );
    const submitBody = JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body));

    expect(submitBody).toMatchObject({
      expectedPreviewDigest: "c".repeat(64),
      expectedTaskRevision: 3,
      expectedTargetRevision: 2,
      continueExistingBranch: true,
    });
  });
});
