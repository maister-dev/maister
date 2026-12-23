// ADR-072 Task 13 — RunHitlResponse review-gate wiring: the client container
// maps the run.* catalog keys for the new gate-panel labels and forwards the
// server-computed thread counts (optional prop) plus the loop fields that ride
// on the stored review schema into HitlDecisionControls.
//
// House pattern: renderToStaticMarkup (no jsdom), next-intl mocked as a
// namespace.key echo so the wiring is asserted through literal key paths.
// State/effects do not run under static render — the POST path is not the
// target here (covered by e2e), only the render wiring.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useTranslations: (namespace: string) => (key: string) =>
    `${namespace}.${key}`,
}));

// Render the interactive state so hydration cannot mask a missing claim lock.
vi.mock("@/lib/use-is-client", () => ({ useIsClient: () => true }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

import { RunHitlResponse } from "@/components/board/run-hitl-response";
import {
  ReworkPolicyPickers,
  resolveInitialSessionPolicyForPreview,
  shouldRefreshPreviewOnRespondError,
} from "@/components/board/rework-policy-pickers";
import type { ReworkTargetPreview } from "@/lib/runs/rework-session-types";

type ResponseProps = Parameters<typeof RunHitlResponse>[0];

const REVIEW_SCHEMA = {
  review: true,
  allowedDecisions: ["approve", "rework"],
  transitions: { approve: "done", rework: "implement" },
  reworkTargets: ["implement"],
  workspacePolicies: ["keep"],
};

const CONSENSUS_SCHEMA = {
  kind: "consensus_resolution",
  round: 1,
  allowedDecisions: [
    "pick-draft-1",
    "provide-resolution",
    "re-run-round",
    "abort",
  ],
  drafts: [{ participantLabel: "Planner A", excerpt: "Bounded draft." }],
  disagreements: [{ axis: "risk", summary: "Different rollout order." }],
};

const BUDGET_BREACH_SCHEMA = {
  kind: "budget_breach",
  scope: "run",
  meter: "tokens",
  current: 1200,
  limit: 1000,
};

function render(over: Partial<ResponseProps> = {}): string {
  const base: ResponseProps = {
    runId: "run-1",
    hitlRequestId: "hitl-1",
    kind: "human",
    answerState: "open",
    storedResponse: null,
    options: [],
    schema: REVIEW_SCHEMA,
    canAct: true,
  };

  return renderToStaticMarkup(
    createElement(RunHitlResponse, { ...base, ...over }),
  );
}

// The opening tag of the <button> whose text content contains `label`.
function buttonTagFor(html: string, label: string): string {
  const idx = html.indexOf(label);

  expect(idx).toBeGreaterThan(-1);
  const start = html.lastIndexOf("<button", idx);

  expect(start).toBeGreaterThan(-1);

  return html.slice(start, html.indexOf(">", start) + 1);
}

describe("RunHitlResponse — review gate panel wiring (ADR-072 Task 13)", () => {
  it("renders the loop chip from the schema's server-stamped loop fields", () => {
    const html = render({
      schema: { ...REVIEW_SCHEMA, maxLoops: 3, gateAttempt: 2 },
    });

    expect(html).toContain("run.reviewLoopChip");
  });

  it("renders no chip for a legacy schema without loop fields", () => {
    const html = render();

    expect(html).not.toContain("run.reviewLoopChip");
  });

  it("disables rework at the exhaustion boundary with the translated reason", () => {
    const html = render({
      schema: { ...REVIEW_SCHEMA, maxLoops: 1, gateAttempt: 2 },
    });

    expect(buttonTagFor(html, "run.decisionRework")).toContain(' disabled=""');
    expect(buttonTagFor(html, "run.sendBackWithComments")).toContain(
      ' disabled=""',
    );
    expect(buttonTagFor(html, "run.decisionApprove")).not.toContain(
      ' disabled=""',
    );
    expect(html).toContain("run.reviewReworkExhausted");
  });

  it("keeps rework enabled below the boundary", () => {
    const html = render({
      schema: { ...REVIEW_SCHEMA, maxLoops: 2, gateAttempt: 2 },
    });

    expect(buttonTagFor(html, "run.decisionRework")).not.toContain(
      ' disabled=""',
    );
    expect(html).not.toContain("run.reviewReworkExhausted");
  });

  it("renders count badges and the approve soft-warn from reviewCounts", () => {
    const html = render({
      reviewCounts: { openCount: 2, outdatedCount: 1 },
    });

    expect(html).toContain("run.reviewOpenCount");
    expect(html).toContain("run.reviewOutdatedCount");
    expect(html).toContain("run.reviewApproveOpenWarn");
    expect(buttonTagFor(html, "run.decisionApprove")).not.toContain(
      ' disabled=""',
    );
  });

  it("renders no badges and no warn without reviewCounts (board/inbox consumers)", () => {
    const html = render();

    expect(html).not.toContain("run.reviewOpenCount");
    expect(html).not.toContain("run.reviewOutdatedCount");
    expect(html).not.toContain("run.reviewApproveOpenWarn");
  });

  it("renders no badges and no warn when counts are zero", () => {
    const html = render({
      reviewCounts: { openCount: 0, outdatedCount: 0 },
    });

    expect(html).not.toContain("run.reviewOpenCount");
    expect(html).not.toContain("run.reviewOutdatedCount");
    expect(html).not.toContain("run.reviewApproveOpenWarn");
  });
});

describe("RunHitlResponse — budget breach staged controls", () => {
  it("disables budget actions while a composite claim is active", () => {
    const html = render({
      kind: "budget_breach",
      schema: BUDGET_BREACH_SCHEMA,
      claimStage: "preserving",
      availableOptions: [
        {
          optionId: "raise",
          label: "raise",
          helperText: "raise",
          destructive: false,
          dropAllowed: false,
          requiresBranchName: false,
          modes: [],
        },
        {
          optionId: "abandon",
          label: "abandon",
          helperText: "abandon",
          destructive: true,
          dropAllowed: false,
          requiresBranchName: false,
          modes: [],
        },
      ],
    });

    expect(buttonTagFor(html, "run.budgetRaiseResume")).toContain(
      ' disabled=""',
    );
    expect(buttonTagFor(html, "run.budgetAbandon")).toContain(' disabled=""');
    expect(html).toContain('data-testid="budget-claim-stage"');
  });
});

describe("RunHitlResponse — consensus resolution wiring (M41)", () => {
  it("routes a consensus human HITL to the purpose-built decision controls", () => {
    const html = render({ schema: CONSENSUS_SCHEMA });

    expect(html).toContain('data-testid="consensus-hitl-card"');
    expect(html).toContain("run.consensusTitle");
    expect(html).toContain("run.consensusRound");
    expect(html).toContain("run.consensusPickDraft");
    expect(html).toContain("run.consensusProvideResolution");
    expect(html).not.toContain("run.schemaLabel");
    expect(html).not.toContain("run.confidenceLabel");
  });
});

describe("RunHitlResponse — agent clarification wiring", () => {
  it("uses the schema form without confidence or a run-resume affordance", () => {
    const html = render({
      kind: "agent_question",
      schema: {
        schemaVersion: 1,
        fields: [{ name: "target", type: "string", required: true }],
      },
    });

    expect(html).toContain('data-testid="agent-question-response"');
    expect(html).toContain("run.agentQuestionInstructions");
    expect(html).toContain("run.answerClarification");
    expect(html).not.toContain("run.confidenceLabel");
  });
});

// ADR-161 finding-2 fence: before the shared branch existed, a `node_interrupt`
// row reaching the inbox or board card fell through to the raw JSON textarea —
// the operator had to hand-type `{"optionId":"restart_node"}` to answer an
// interrupt they had just raised. The four options must render wherever the
// server supplies the matrix, not only on run detail.
describe("RunHitlResponse — node interrupt wiring (ADR-161)", () => {
  const MATRIX = {
    interruptedNodeId: "implement",
    defaultOptionId: "restart_node" as const,
    options: [
      { optionId: "resume" as const, enabled: true, disabledReason: null },
      {
        optionId: "restart_node" as const,
        enabled: true,
        disabledReason: null,
      },
      {
        optionId: "restart_from" as const,
        enabled: true,
        disabledReason: null,
      },
      { optionId: "stop" as const, enabled: true, disabledReason: null },
    ],
    restartTargets: [{ nodeId: "plan", recommended: true }],
  };

  it("renders the interrupt options instead of the raw JSON fallback", () => {
    const html = render({
      kind: "node_interrupt",
      schema: null,
      nodeInterrupt: MATRIX,
    });

    expect(html).toContain("nodeInterrupt.restartNode");
    expect(html).toContain("nodeInterrupt.resume");
    expect(html).toContain("nodeInterrupt.stop");
    expect(html).toContain("nodeInterrupt.correctionLabel");
    // The JSON escape hatch must NOT be what an interrupt is answered through.
    expect(html).not.toContain("hitl-json-response");
  });

  it("names the interrupted node from the server matrix", () => {
    const html = render({
      kind: "node_interrupt",
      schema: null,
      nodeInterrupt: { ...MATRIX, interruptedNodeId: "judge-plan" },
    });

    expect(html).toContain("nodeInterrupt.interrupted");
  });

  // Degrade, never crash: a row whose matrix the server could not supply still
  // renders the generic responder rather than throwing.
  it("falls back to the JSON responder when no matrix is supplied", () => {
    const html = render({ kind: "node_interrupt", schema: null });

    expect(html).toContain("hitl-json-response");
    expect(html).not.toContain("nodeInterrupt.restartNode");
  });
});

describe("UT-RWS-06 — Human Gate rework workspace and session pickers", () => {
  const baseTarget: ReworkTargetPreview = {
    targetNodeId: "implement",
    allowedWorkspacePolicies: [
      "keep",
      "rewind-to-node-checkpoint",
      "fresh-attempt",
    ],
    resolvedSessionPolicy: "resume",
    policySource: "engine-default",
    sessionLocked: false,
    allowSessionOverride: false,
    defaultSessionPolicyByWorkspace: {
      keep: "resume",
      "rewind-to-node-checkpoint": "new_session",
      "fresh-attempt": "new_session",
    },
    eligibility: { eligible: true, reason: "ok", sourceNodeId: "implement" },
    hasVerifiedCheckpoint: true,
  };

  it("UT-RWS-06 resolves defaults per workspace policy and renders workspace picker only when multiple policies exist", () => {
    expect(resolveInitialSessionPolicyForPreview(baseTarget, "keep")).toBe(
      "resume",
    );
    expect(
      resolveInitialSessionPolicyForPreview(
        baseTarget,
        "rewind-to-node-checkpoint",
      ),
    ).toBe("new_session");
    expect(
      resolveInitialSessionPolicyForPreview(baseTarget, "fresh-attempt"),
    ).toBe("new_session");

    const singlePolicyHtml = render();
    expect(singlePolicyHtml).not.toContain("rework-policy-pickers");

    const multiPolicyHtml = render({
      schema: {
        ...REVIEW_SCHEMA,
        workspacePolicies: [
          "keep",
          "rewind-to-node-checkpoint",
          "fresh-attempt",
        ],
      },
    });
    expect(multiPolicyHtml).toContain("rework-workspace-policy-keep");
    expect(multiPolicyHtml).toContain(
      "rework-workspace-policy-rewind-to-node-checkpoint",
    );
    expect(multiPolicyHtml).toContain("rework-workspace-policy-fresh-attempt");
    expect(multiPolicyHtml).toContain("run.reworkWorkspaceFreshAttempt");

    // Multi-target review gate uses the generic full-rework label before a target is chosen.
    const multiTargetHtml = render({
      schema: {
        ...REVIEW_SCHEMA,
        reworkTargets: ["plan", "implement"],
        workspacePolicies: ["keep", "fresh-attempt"],
      },
    });
    expect(multiTargetHtml).toContain("run.reworkWorkspaceFreshAttemptGeneric");
  });

  it("UT-RWS-06 renders locked new_session, ineligible badge with aria-describedby, stale-context warning, and 409 refresh guard", () => {
    const lockedHtml = renderToStaticMarkup(
      createElement(ReworkPolicyPickers, {
        targetNodeId: "implement",
        allowedWorkspacePolicies: ["keep", "fresh-attempt"],
        workspacePolicy: "fresh-attempt",
        sessionPolicy: "new_session",
        targetPreview: baseTarget,
        onWorkspacePolicyChange: () => {},
        onSessionPolicyChange: () => {},
      }),
    );
    expect(lockedHtml).toContain('data-testid="rework-session-badge"');
    expect(lockedHtml).toContain("run.reworkSessionLockedFreshAttempt");
    expect(lockedHtml).toContain("aria-describedby=");
    expect(lockedHtml).toMatch(/rework-session-policy-resume[^>]*disabled=""/);

    const ineligibleHtml = renderToStaticMarkup(
      createElement(ReworkPolicyPickers, {
        targetNodeId: "implement",
        allowedWorkspacePolicies: ["keep"],
        workspacePolicy: "keep",
        sessionPolicy: "new_session",
        targetPreview: {
          ...baseTarget,
          eligibility: { eligible: false, reason: "context_exhausted" },
        },
        onWorkspacePolicyChange: () => {},
        onSessionPolicyChange: () => {},
      }),
    );
    expect(ineligibleHtml).toContain("run.reworkEligibilityContextExhausted");
    expect(ineligibleHtml).toMatch(
      /rework-session-policy-resume[^>]*disabled=""/,
    );

    const staleHtml = renderToStaticMarkup(
      createElement(ReworkPolicyPickers, {
        targetNodeId: "implement",
        allowedWorkspacePolicies: ["keep", "rewind-to-node-checkpoint"],
        workspacePolicy: "rewind-to-node-checkpoint",
        sessionPolicy: "resume",
        targetPreview: baseTarget,
        onWorkspacePolicyChange: () => {},
        onSessionPolicyChange: () => {},
      }),
    );
    expect(staleHtml).toContain('data-testid="rework-stale-context-warning"');
    expect(staleHtml).toContain("run.reworkStaleContextWarning");

    expect(
      shouldRefreshPreviewOnRespondError(
        409,
        "stale_review_preview_fingerprint",
        "CONFLICT",
        true,
      ),
    ).toBe(true);
    expect(
      shouldRefreshPreviewOnRespondError(
        409,
        "session_policy_locked",
        "CONFLICT",
        true,
      ),
    ).toBe(false);
    expect(
      shouldRefreshPreviewOnRespondError(
        409,
        "stale_review_preview_fingerprint",
        "CONFLICT",
        false,
      ),
    ).toBe(false);
  });
});
