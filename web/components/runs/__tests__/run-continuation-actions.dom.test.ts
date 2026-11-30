// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const refreshMock = vi.fn();
const feedbackSuccessMock = vi.fn();
const feedbackErrorMock = vi.fn();

vi.mock("next-intl", () => ({
  useTranslations:
    (namespace: string) =>
    (key: string, values?: Record<string, string | number>) => {
      if (!values || Object.keys(values).length === 0) {
        return `${namespace}.${key}`;
      }
      const rendered = Object.entries(values)
        .map(([k, v]) => `${k}=${String(v)}`)
        .join(",");

      return `${namespace}.${key}(${rendered})`;
    },
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: refreshMock }),
}));

vi.mock("@/components/feedback/feedback-provider", () => ({
  useFeedback: () => ({
    success: feedbackSuccessMock,
    error: feedbackErrorMock,
  }),
}));

import {
  RunContinuationActions,
  type RunContinuationActionsProps,
} from "@/components/runs/run-continuation-actions";

const fetchMock = vi.fn<typeof fetch>();
let root: Root;
let container: HTMLDivElement;

const baseProps: RunContinuationActionsProps = {
  runId: "run-1",
  reworkClaimAvailable: true,
  disabledReason: null,
  disabledReasonCode: null,
  reentryNodeId: "verify",
  claimOwnerUserId: null,
  viewerUserId: "user-owner",
  worktreePath: "/repos/app/.maister/worktrees/run-1",
  displayWorktreePath: "<maister_worktrees>/run-1",
  branch: "maister/task-1-attempt-1",
  canAct: true,
};

function render(over: Partial<RunContinuationActionsProps> = {}): void {
  act(() => {
    root.render(
      createElement(RunContinuationActions, { ...baseProps, ...over }),
    );
  });
}

function setTextareaValue(el: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLTextAreaElement.prototype,
    "value",
  )?.set;

  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  fetchMock.mockReset();
  refreshMock.mockReset();
  feedbackSuccessMock.mockReset();
  feedbackErrorMock.mockReset();
  vi.unstubAllGlobals();
});

describe("RunContinuationActions — interactive DOM flows (ADR-160 / ADR-228)", () => {
  it("submits Claim, fires localized success toast, and refreshes router", async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({ ok: true }, { status: 200 }),
    );
    render({
      originStatus: "Failed",
      anchorNodeId: "implement",
      anchorNodeType: "ai_coding",
      reentryNodeId: null,
    });

    expect(container.textContent).toContain(
      "runContinuation.claimAnchorContext(node=implement,nodeType=runContinuation.nodeTypeAiCoding)",
    );

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="rework-claim-btn"]')
        ?.click();
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/runs/run-1/rework-claim/claim",
      expect.objectContaining({ method: "POST" }),
    );
    expect(feedbackSuccessMock).toHaveBeenCalledWith(
      expect.objectContaining({ message: "runContinuation.toastClaimed" }),
    );
    expect(refreshMock).toHaveBeenCalledTimes(1);
  });

  it("lets a Review claim owner pick the handoff source and omits mode/allowEmptyCommits", async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({ ok: true, runStatus: "Running" }, { status: 200 }),
    );
    render({
      reworkClaimAvailable: false,
      claimOwnerUserId: "user-owner",
      viewerUserId: "user-owner",
      originStatus: "Review",
      reentryNodeId: "verify",
      handoffSource: { remote: "origin", branch: "maister/handoff/run-1" },
    });

    const handoffRadio = container.querySelector<HTMLInputElement>(
      'input[type="radio"][value="handoff"]',
    );

    expect(handoffRadio).not.toBeNull();
    act(() => {
      handoffRadio?.click();
    });

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="rework-return-btn"]')
        ?.click();
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;

    expect(url).toBe("/api/runs/run-1/rework-claim/return");
    expect(JSON.parse(String(init?.body))).toEqual({
      source: { kind: "handoff", remote: "origin" },
    });
    expect(feedbackSuccessMock).toHaveBeenCalledWith(
      expect.objectContaining({ message: "runContinuation.toastReturned" }),
    );
  });

  it("handles 409 empty_commits_confirmation_required, resets confirmation on form edit, and resends allowEmptyCommits: true on confirm", async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json(
        {
          code: "CONFLICT",
          message: "no new commits",
          details: {
            reason: "empty_commits_confirmation_required",
            claimHeadSha: "abc123",
            operatorCommitCount: 0,
          },
        },
        { status: 409 },
      ),
    );

    render({
      reworkClaimAvailable: false,
      claimOwnerUserId: "user-owner",
      viewerUserId: "user-owner",
      originStatus: "Failed",
      anchorNodeId: "implement",
      anchorNodeType: "ai_coding",
      allowedReturnModes: ["complete_node", "restart_node"],
      defaultReturnMode: "complete_node",
      reentryNodeId: null,
    });

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="rework-return-btn"]')
        ?.click();
    });

    const banner = container.querySelector(
      '[data-testid="rework-empty-commits-banner"]',
    );

    expect(banner).not.toBeNull();
    expect(banner?.getAttribute("role")).toBe("alertdialog");
    expect(
      container.querySelector('[data-testid="rework-error-banner"]'),
    ).toBeNull();

    // Editing summary must clear the stale empty-commit confirmation dialog.
    const textarea = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="rework-summary-input"] textarea',
    )!;

    act(() => {
      setTextareaValue(textarea, "Fixed locally");
    });

    expect(
      container.querySelector('[data-testid="rework-empty-commits-banner"]'),
    ).toBeNull();

    // Re-trigger empty-commit confirmation and confirm.
    fetchMock.mockResolvedValueOnce(
      Response.json(
        {
          code: "CONFLICT",
          message: "no new commits",
          details: {
            reason: "empty_commits_confirmation_required",
            claimHeadSha: "abc123",
            operatorCommitCount: 0,
          },
        },
        { status: 409 },
      ),
    );
    fetchMock.mockResolvedValueOnce(
      Response.json({ ok: true, runStatus: "Running" }, { status: 200 }),
    );

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="rework-return-btn"]')
        ?.click();
    });

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="rework-empty-commits-confirm-btn"]',
        )
        ?.click();
    });

    const lastInit = fetchMock.mock.calls.at(-1)?.[1];

    expect(JSON.parse(String(lastInit?.body))).toEqual({
      mode: "complete_node",
      summary: "Fixed locally",
      allowEmptyCommits: true,
    });
    expect(feedbackSuccessMock).toHaveBeenCalledWith(
      expect.objectContaining({ message: "runContinuation.toastReturned" }),
    );
  });

  it("renders non_fast_forward remediation banner WITHOUT a duplicate generic error banner", async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json(
        {
          code: "PRECONDITION",
          message: "cannot fast-forward",
          details: {
            command: "git merge --ff-only origin/maister/handoff/run-1",
            localSha: "111",
            remoteSha: "222",
            aheadBy: 1,
            behindBy: 2,
            instructions: ["git rebase origin/maister/handoff/run-1"],
          },
        },
        { status: 409 },
      ),
    );

    render({
      reworkClaimAvailable: false,
      claimOwnerUserId: "user-owner",
      viewerUserId: "user-owner",
      originStatus: "Failed",
      anchorNodeId: "implement",
      anchorNodeType: "ai_coding",
      allowedReturnModes: ["complete_node", "restart_node"],
      defaultReturnMode: "complete_node",
    });

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="rework-return-btn"]')
        ?.click();
    });

    expect(
      container.querySelector('[data-testid="rework-non-ff-banner"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="rework-error-banner"]'),
    ).toBeNull();
  });

  it("confirms Release through ConfirmDialog with localized originStatus before POSTing release", async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({ ok: true, runStatus: "Crashed" }, { status: 200 }),
    );
    render({
      reworkClaimAvailable: false,
      claimOwnerUserId: "user-owner",
      viewerUserId: "user-owner",
      originStatus: "Crashed",
      anchorNodeId: "implement",
      anchorNodeType: "ai_coding",
      allowedReturnModes: ["complete_node", "restart_node"],
      defaultReturnMode: "complete_node",
    });

    const releaseBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="rework-release-btn"]',
    );

    expect(releaseBtn?.textContent).toContain(
      "runContinuation.releaseToStatus(status=runContinuation.originStatusCrashed)",
    );

    act(() => {
      releaseBtn?.click();
    });

    // Release must NOT fire until confirmed in the dialog.
    expect(fetchMock).not.toHaveBeenCalled();
    expect(
      document.querySelector('[data-testid="rework-release-confirm"]'),
    ).not.toBeNull();

    await act(async () => {
      document
        .querySelector<HTMLButtonElement>(
          '[data-testid="rework-release-confirm-btn"]',
        )
        ?.click();
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/runs/run-1/rework-claim/release",
      expect.objectContaining({ method: "POST" }),
    );
    expect(feedbackSuccessMock).toHaveBeenCalledWith(
      expect.objectContaining({ message: "runContinuation.toastReleased" }),
    );
  });

  it("omits CheckoutContext and worktreePath from the DOM for non-owners", () => {
    render({
      reworkClaimAvailable: false,
      claimOwnerUserId: "user-owner",
      viewerUserId: "user-other",
      originStatus: "Failed",
      anchorNodeId: "implement",
      anchorNodeType: "ai_coding",
    });

    expect(container.textContent).toContain("runContinuation.notOwner");
    expect(container.textContent).not.toContain("<maister_worktrees>/run-1");
    expect(container.textContent).not.toContain(
      "/repos/app/.maister/worktrees/run-1",
    );
  });
});
