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
  authorKinds: { former_user: "Former member", system: "System", agent: "Agent" },
  refusalReasons: { feedback_source_unavailable: "Review the remaining feedback", return_preview_changed: "Updated preview needed", EXECUTOR_UNAVAILABLE: "Host unavailable" },
  commentLimit: "Select up to 50 comments",
  deliveryLabel: "Delivery",
  automatic: "Automatic",
  manual: "Manual",
  branchUnavailable: "Branch unavailable",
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

  it("retains selected feedback across refusals and requires fresh reopen consent after stale input", async () => {
    const preview = {
      reopenRequired: true,
      availableComments: [{ id: "abc", kind: "task_comment", excerpt: "Check retries", authorLabel: "Avery" }],
    };
    const refusal = (reason: string, status: number) =>
      Response.json({ code: "CONFLICT", details: { reason } }, { status });
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(makePreview(preview)))
      .mockResolvedValueOnce(refusal("feedback_too_large", 422))
      .mockResolvedValueOnce(Response.json(makePreview(preview)))
      .mockResolvedValueOnce(refusal("return_preview_changed", 409))
      .mockResolvedValueOnce(Response.json(makePreview({ ...preview, previewDigest: "d".repeat(64) })))
      .mockResolvedValueOnce(Response.json({ kind: "transferred" }));
    const host = document.createElement("div");
    const root = createRoot(host);
    const render = (runId: string) =>
      act(async () => root.render(createElement(TaskReturnAction, {
        runId, labels: { ...labels },
      })));
    const element = (id: string) => host.querySelector<HTMLElement>(`[data-testid="task-return-${id}"]`)!;
    const checkbox = (id: string) => element(id).querySelector<HTMLInputElement>("input")!;
    const confirm = () => element("confirm") as HTMLButtonElement;
    const click = (button: HTMLElement) => act(async () => button.click());

    roots.push(root);
    document.body.appendChild(host);
    vi.stubGlobal("fetch", fetchMock);
    await render("run-1");
    await click(element("action"));
    expect(confirm().disabled).toBe(true);
    await click(checkbox("reopen-confirm"));
    expect(confirm().disabled).toBe(false);
    // A page refresh recreates the serializable labels while the form is open.
    await render("run-1");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await click(checkbox("comment-abc"));
    expect(confirm().disabled).toBe(true);
    expect(checkbox("reopen-confirm").checked).toBe(false);
    await click(element("refresh"));
    expect(element("error").textContent).toBe("Shorten feedback");
    expect(checkbox("comment-abc").checked).toBe(true);
    await click(element("refresh"));
    expect(JSON.parse(String(fetchMock.mock.calls[2][1]?.body))).toEqual({ feedbackCommentIds: ["abc"] });
    await click(checkbox("reopen-confirm"));
    await click(confirm());
    expect(element("error").textContent).toBe("Updated preview needed");
    expect(confirm().disabled).toBe(true);
    await click(element("refresh"));
    expect(checkbox("reopen-confirm").checked).toBe(false);
    await click(checkbox("reopen-confirm"));
    await click(confirm());
    expect(JSON.parse(String(fetchMock.mock.calls[5][1]?.body))).toMatchObject({
      feedbackCommentIds: ["abc"], expectedPreviewDigest: "d".repeat(64), reopenCompletedTask: true,
    });
    expect(element("submitted").textContent).toBe("Queued");
    await render("run-2");
    expect(element("submitted")).toBeNull();
    await click(element("action"));
    await render("run-3");
    expect(element("dialog")).toBeNull();
  });

  it("A3: typing instructions preserves reopen consent without requiring preview refresh and renders $-pattern branch names verbatim", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json(
          makePreview({
            reopenRequired: true,
            existingBranchOption: {
              eligible: true,
              remote: "origin",
              remoteBranch: "feature/cost-$&-$$-$1",
              prNumber: 77,
              prUrl: "https://github.com/example/repo/pull/77",
              baseBranch: "release/$&-base",
              priorHeadSha: "a".repeat(40),
              unavailableReason: null,
            },
          }),
        ),
      )
      .mockResolvedValueOnce(Response.json({ kind: "transferred" }, { status: 201 }));

    vi.stubGlobal("fetch", fetchMock);

    const host = document.createElement("div");
    const root = createRoot(host);

    roots.push(root);
    document.body.appendChild(host);

    await act(async () => {
      root.render(createElement(TaskReturnAction, { runId: "run-1", labels }));
    });

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="task-return-action"]')!.click();
    });

    // $-patterns in branch/base names must not trigger String.prototype.replace substitutions.
    expect(
      host.querySelector('[data-testid="task-return-existing-branch-section"]')
        ?.textContent,
    ).toContain("origin/feature/cost-$&-$$-$1");
    expect(
      host.querySelector('[data-testid="task-return-existing-pr"]')
        ?.textContent,
    ).toContain("release/$&-base");

    const reopenCheckbox = host.querySelector<HTMLInputElement>(
      '[data-testid="task-return-reopen-confirm"] input[type="checkbox"]',
    )!;
    const confirmBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="task-return-confirm"]',
    )!;

    await act(async () => {
      reopenCheckbox.click();
    });
    expect(reopenCheckbox.checked).toBe(true);
    expect(confirmBtn.disabled).toBe(false);

    // Typing instructions must NOT wipe reopen consent or require a preview refresh.
    const textarea = host.querySelector<HTMLTextAreaElement>(
      '[data-testid="task-return-instructions"]',
    )!;
    const setter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )?.set;

    await act(async () => {
      setter?.call(textarea, "Also fix edge-case retry logging");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });

    expect(reopenCheckbox.checked).toBe(true);
    expect(
      host.querySelector('[data-testid="task-return-refresh-required"]'),
    ).toBeNull();
    expect(confirmBtn.disabled).toBe(false);

    // Over-limit (>10,000 chars) still disables Submit immediately.
    await act(async () => {
      setter?.call(textarea, "x".repeat(10_001));
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(confirmBtn.disabled).toBe(true);

    await act(async () => {
      setter?.call(textarea, "Also fix edge-case retry logging");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(confirmBtn.disabled).toBe(false);

    await act(async () => {
      confirmBtn.click();
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toMatchObject({
      instructions: "Also fix edge-case retry logging",
      reopenCompletedTask: true,
    });
  });

  it("reopens with a clean baseline so an invalid draft and withdrawn comment can be repaired before a fresh preview", async () => {
    const kept = { id: "keep", kind: "task_comment", excerpt: "Update instructions", authorLabel: "Avery" };
    const previous = { ...kept, id: "withdrawn", excerpt: "No longer available" };
    const refreshed = makePreview({ availableComments: [kept] });
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(makePreview({ availableComments: [kept, previous] })))
      .mockImplementationOnce(async (_, options) =>
        options?.body === "{}"
          ? Response.json(refreshed)
          : Response.json({ code: "CONFIG" }, { status: 422 }),
      )
      .mockResolvedValueOnce(Response.json({ ...refreshed, previewDigest: "f".repeat(64) }))
      .mockResolvedValueOnce(Response.json({ kind: "transferred" }, { status: 201 }));

    vi.stubGlobal("fetch", request);
    const host = document.createElement("div");
    const root = createRoot(host);
    const control = (id: string) => host.querySelector<HTMLElement>(`[data-testid="task-return-${id}"]`)!;
    const click = (node: HTMLElement) => act(async () => node.click());
    const type = (text: string) => act(() => {
      const textarea = control("instructions");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, text);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });

    roots.push(root);
    document.body.appendChild(host);
    act(() => root.render(createElement(TaskReturnAction, { runId: "run-1", labels })));
    await click(control("action"));
    await click(control("comment-keep").querySelector("input")!);
    await click(control("comment-withdrawn").querySelector("input")!);
    const draft = "я".repeat(10_001);
    type(draft);
    await act(async () => {
      control("instructions").dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Escape" }));
    });
    await click(control("action"));
    expect(request.mock.calls[1][1]?.body).toBe("{}");
    expect((control("instructions") as HTMLTextAreaElement).value).toBe(draft);
    expect(control("error").textContent).toBe(labels.feedbackTooLong);
    expect(control("comment-keep").querySelector("input")?.checked).toBe(true);
    expect(control("comment-withdrawn")).toBeNull();
    type("Updated feedback");
    expect((control("confirm") as HTMLButtonElement).disabled).toBe(true);
    await click(control("refresh"));
    expect(JSON.parse(String(request.mock.calls[2][1]?.body))).toEqual({
      instructions: "Updated feedback", feedbackCommentIds: ["keep"],
    });
    await click(control("confirm"));
    expect(JSON.parse(String(request.mock.calls[3][1]?.body))).toMatchObject({
      expectedPreviewDigest: "f".repeat(64), feedbackCommentIds: ["keep"],
    });
    expect(control("submitted").textContent).toBe("Queued");
  });

  it("intercepts Escape via native keydown, restores focus on Escape and submit, and preserves draft instructions across reopen", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(makePreview()))
      .mockResolvedValueOnce(Response.json(makePreview()))
      .mockResolvedValueOnce(Response.json({ kind: "transferred" }, { status: 201 }));

    vi.stubGlobal("fetch", fetchMock);

    const host = document.createElement("div");
    const root = createRoot(host);

    roots.push(root);
    document.body.appendChild(host);

    await act(async () => {
      root.render(createElement(TaskReturnAction, { runId: "run-1", labels }));
    });

    const trigger = host.querySelector<HTMLButtonElement>(
      '[data-testid="task-return-action"]',
    )!;

    await act(async () => {
      trigger.click();
    });

    const textarea = host.querySelector<HTMLTextAreaElement>(
      '[data-testid="task-return-instructions"]',
    )!;
    const setter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )?.set;

    await act(async () => {
      textarea.focus();
      setter?.call(textarea, "Keep this draft across dismiss");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });

    // Escape closes the dialog, marks defaultPrevented, and restores focus to trigger.
    const esc = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });

    await act(async () => {
      textarea.dispatchEvent(esc);
    });
    expect(esc.defaultPrevented).toBe(true);
    expect(host.querySelector('[data-testid="task-return-dialog"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // Reopening for the same run preserves the typed draft instructions.
    await act(async () => {
      trigger.click();
    });
    expect(
      host.querySelector<HTMLTextAreaElement>(
        '[data-testid="task-return-instructions"]',
      )?.value,
    ).toBe("Keep this draft across dismiss");

    // Successful submit closes the dialog and restores focus to the trigger button.
    const confirmBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="task-return-confirm"]',
    )!;

    await act(async () => {
      confirmBtn.click();
    });
    expect(host.querySelector('[data-testid="task-return-dialog"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});
