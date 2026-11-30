import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useTranslations: (namespace: string) => (key: string) =>
    `${namespace}.${key}`,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

vi.mock("@/components/feedback/feedback-provider", () => ({
  useFeedback: () => ({ success: vi.fn(), error: vi.fn() }),
}));

import {
  buildReworkReturnPayload,
  classifyReworkApiError,
  RunContinuationActions,
  type RunContinuationActionsProps,
} from "@/components/runs/run-continuation-actions";

// ADR-160 UI: availability is SERVER-OWNED — the component renders what it is
// given and never re-derives eligibility. These assert the five states an
// operator can land in.

const base: RunContinuationActionsProps = {
  runId: "run-1",
  reworkClaimAvailable: true,
  disabledReason: null,
  reentryNodeId: "checks",
  claimOwnerUserId: null,
  viewerUserId: "user-owner",
  worktreePath: "/repos/app/.maister/app/runs/r1/worktree",
  branch: "maister/task-42-attempt-1",
  canAct: true,
};

function render(over: Partial<RunContinuationActionsProps> = {}): string {
  return renderToStaticMarkup(
    createElement(RunContinuationActions, { ...base, ...over }),
  );
}

describe("RunContinuationActions", () => {
  it("offers Take for rework when the server says it is available", () => {
    const html = render();

    expect(html).toContain("runContinuation.takeForRework");
    expect(html).not.toContain("disabled=");
    // The resolved re-entry node is surfaced so the operator knows where the
    // run will come back in.
    expect(html).toContain("runContinuation.reentryAt");
  });

  it("disables the claim and shows the localized reason from disabledReasonCode (never raw server English prose)", () => {
    const html = render({
      reworkClaimAvailable: false,
      disabledReason: "an orchestrator child run cannot be taken for rework",
      disabledReasonCode: "orchestrator_child",
      reentryNodeId: null,
    });

    expect(html).toContain("disabled=");
    expect(html).toContain("runContinuation.disabledOrchestratorChild");
    expect(html).not.toContain("orchestrator child run cannot be taken");
  });

  it("shows Return and Release to the claim owner", () => {
    const html = render({
      claimOwnerUserId: "user-owner",
      viewerUserId: "user-owner",
      reworkClaimAvailable: false,
    });

    expect(html).toContain("runContinuation.returnToFlow");
    expect(html).toContain("runContinuation.release");
    expect(html).toContain("checkoutContext.title");
    expect(html).not.toContain("runContinuation.notOwner");
  });

  // The display path and the clipboard path are DIFFERENT values. Rendering the
  // real absolute path leaks the host layout; copying the abbreviated one hands
  // the operator a string that cannot be `cd`-ed into. Both halves have to hold
  // at once — passing one value for both is the regression this fences.
  it("renders the abbreviated worktree path but keeps the real one for copy", () => {
    const html = render({
      claimOwnerUserId: "user-owner",
      viewerUserId: "user-owner",
      reworkClaimAvailable: false,
      worktreePath: "/Users/developer/.maister/worktrees/app/run-1",
      displayWorktreePath: "<maister_worktrees>/app/run-1",
    });

    expect(html).toContain("&lt;maister_worktrees&gt;/app/run-1");
    expect(html).not.toContain("/Users/developer/.maister/worktrees/app/run-1");
  });

  // Without a display form the real path is what the field shows — the takeover
  // surface relies on the same defaulting.
  it("falls back to the real path when no display form is given", () => {
    const html = render({
      claimOwnerUserId: "user-owner",
      viewerUserId: "user-owner",
      reworkClaimAvailable: false,
    });

    expect(html).toContain("/repos/app/.maister/app/runs/r1/worktree");
  });

  it("hides Return, Release, and CheckoutContext worktree path from a non-owner", () => {
    const html = render({
      claimOwnerUserId: "user-owner",
      viewerUserId: "user-other",
      reworkClaimAvailable: false,
    });

    expect(html).toContain("runContinuation.notOwner");
    expect(html).not.toContain("runContinuation.returnToFlow");
    expect(html).not.toContain("runContinuation.release");
    expect(html).not.toContain("checkoutContext.title");
    expect(html).not.toContain("/repos/app/.maister/app/runs/r1/worktree");
  });

  it("renders handoff source selector and summary input for Review rework claims too", () => {
    const html = render({
      claimOwnerUserId: "user-owner",
      viewerUserId: "user-owner",
      reworkClaimAvailable: false,
      originStatus: "Review",
      reentryNodeId: "checks",
      handoffSource: { remote: "origin", branch: "maister/handoff/run-1" },
    });

    expect(html).toContain("runContinuation.sourceHandoff");
    expect(html).toContain("runContinuation.summaryLabel");
    expect(html).not.toContain("runContinuation.modeCompleteNode");
  });

  it("disables the owner's actions when the viewer cannot act", () => {
    const html = render({
      claimOwnerUserId: "user-owner",
      viewerUserId: "user-owner",
      reworkClaimAvailable: false,
      canAct: false,
    });

    expect(html).toContain("runContinuation.returnToFlow");
    expect(html).toContain("disabled=");
  });

  it("T-FC20: renders Claim with anchor context on unclaimed Failed/Crashed runs", () => {
    const html = render({
      reworkClaimAvailable: true,
      reentryNodeId: null,
      originStatus: "Failed",
      anchorNodeId: "implement",
      anchorNodeType: "ai_coding",
    });

    expect(html).toContain("runContinuation.takeForRework");
    expect(html).toContain("runContinuation.claimAnchorContext");
    expect(html).not.toContain("disabled=");
  });

  it("T-FC20: renders Git panel deep links, ai_coding mode radio, handoff source selector, summary input, and originStatus release button for Failed/Crashed owner", () => {
    const html = render({
      claimOwnerUserId: "user-owner",
      viewerUserId: "user-owner",
      reworkClaimAvailable: false,
      reentryNodeId: null,
      originStatus: "Failed",
      anchorNodeId: "implement",
      anchorNodeType: "ai_coding",
      allowedReturnModes: ["complete_node", "restart_node"],
      defaultReturnMode: "complete_node",
      completeNodeDisabledReason: null,
      publishedSource: { remote: "origin", branch: "feature/fix" },
      handoffSource: { remote: "origin", branch: "maister/handoff/run-1" },
      gitPanelPublishHref: "/runs/run-1?git=publish",
      gitPanelTreeHref: "/runs/run-1?git=tree",
    });

    expect(html).toContain('href="/runs/run-1?git=tree"');
    expect(html).toContain('href="/runs/run-1?git=publish"');
    expect(html).toContain("runContinuation.modeCompleteNode");
    expect(html).toContain("runContinuation.modeRestartNode");
    expect(html).toContain("runContinuation.sourceHandoff");
    expect(html).toContain("runContinuation.summaryLabel");
    expect(html).toContain("runContinuation.releaseToStatus");
  });

  it("T-FC20: disables complete_node with localized preflight reason when completeNodeDisabledReason is set, renders restart-only notice for cli/check, and omits handoff selector when handoffSource is null", () => {
    const structuredHtml = render({
      claimOwnerUserId: "user-owner",
      viewerUserId: "user-owner",
      reworkClaimAvailable: false,
      reentryNodeId: null,
      originStatus: "Crashed",
      anchorNodeId: "implement",
      anchorNodeType: "ai_coding",
      allowedReturnModes: ["restart_node"],
      defaultReturnMode: "restart_node",
      completeNodeDisabledReason: "complete_node_requires_structured_output",
      handoffSource: null,
    });

    expect(structuredHtml).toContain(
      "runContinuation.completeNodeDisabledStructuredOutput",
    );
    expect(structuredHtml).not.toContain("runContinuation.sourceHandoff");

    const checkHtml = render({
      claimOwnerUserId: "user-owner",
      viewerUserId: "user-owner",
      reworkClaimAvailable: false,
      reentryNodeId: null,
      originStatus: "Failed",
      anchorNodeId: "verify",
      anchorNodeType: "check",
      allowedReturnModes: ["restart_node"],
      defaultReturnMode: "restart_node",
      completeNodeDisabledReason: "complete_node_unsupported_for_node_type",
      handoffSource: null,
    });

    expect(checkHtml).toContain("runContinuation.restartOnlyNotice");
    expect(checkHtml).not.toContain("runContinuation.modeCompleteNode");
  });

  it("T-FC20: builds typed return payload (mode, handoff source, trimmed summary, allowEmptyCommits) and classifies errors strictly via code/details.reason", () => {
    expect(
      buildReworkReturnPayload({
        originStatus: "Failed",
        mode: "complete_node",
        sourceKind: "handoff",
        handoffRemote: "origin",
        summary: "  Fixed bug  ",
        allowEmptyCommits: true,
      }),
    ).toEqual({
      mode: "complete_node",
      source: { kind: "handoff", remote: "origin" },
      summary: "Fixed bug",
      allowEmptyCommits: true,
    });

    // Review origin never sends mode or allowEmptyCommits.
    expect(
      buildReworkReturnPayload({
        originStatus: "Review",
        mode: "complete_node",
        sourceKind: "published",
        handoffRemote: null,
        summary: "",
        allowEmptyCommits: true,
      }),
    ).toEqual({});

    expect(
      classifyReworkApiError({
        code: "CONFLICT",
        details: {
          reason: "empty_commits_confirmation_required",
          claimHeadSha: "abc123",
          operatorCommitCount: 0,
        },
      }),
    ).toEqual({ kind: "empty_commits_confirmation", claimHeadSha: "abc123" });

    expect(
      classifyReworkApiError({
        code: "PRECONDITION",
        details: {
          reason: "missing_produced_file",
          artifactId: "fix_report",
          path: "reports/fix.md",
        },
      }),
    ).toEqual({
      kind: "typed_reason",
      reason: "missing_produced_file",
      path: "reports/fix.md",
      artifactId: "fix_report",
    });

    expect(
      classifyReworkApiError({
        code: "CONFLICT",
        details: { reason: "dirty_worktree" },
      }),
    ).toEqual({
      kind: "typed_reason",
      reason: "dirty_worktree",
      path: undefined,
      artifactId: undefined,
    });

    expect(
      classifyReworkApiError({
        code: "PRECONDITION",
        details: {
          command: "git merge --ff-only origin/branch",
          localSha: "111",
          remoteSha: "222",
          aheadBy: 1,
          behindBy: 2,
          instructions: ["git rebase origin/branch"],
        },
      }),
    ).toMatchObject({ kind: "non_fast_forward" });
  });
});
