import type { HitlOption } from "@/lib/queries/hitl";
import type { BudgetBreachAvailableOption } from "@/lib/runs/budget-breach-fork";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// ---------------------------------------------------------------------------
// CONTRACT under test — `components/board/hitl-decision-controls.tsx` (M17 P4).
//
// RED until the Implementor builds the pure presentational subcomponent.
// The component is PURE (no hooks, no state, no "use client" directive needed
// for renderToStaticMarkup compatibility). It receives typed props covering
// three HITL kinds: "permission", "form", and "human" (review). The signature
// is HitlDecisionControlsProps (defined below) with controlled input values,
// no-op handlers, and a labels bundle.
//
// The component renders:
// - criticality badge at top when criticality is set (low/medium/high/critical
//   with i18n labels run.criticalityLabel + run.criticality.{level}).
// - review branch (when reviewSchema present): comments textarea + decision
//   buttons (one per allowedDecisions) + dedicated "send back with comments"
//   button.
// - permission branch: option buttons (from options[]).
// - form/human branch: raw-JSON textarea + schema <details> + submit button.
// - `compact` class adds tighter spacing (e.g. textarea min-h-[60px] vs [90/120px]).
// - error line when error is set.
//
// NOTE ON FILE EXTENSION (.ts, not .tsx): vitest unit glob is
// components/**/__tests__/**/*.test.ts (NO .tsx). Collection is guaranteed
// by the workspace config in vitest.workspace.ts.
//
// This harness mocks next-intl (namespace.key echo) so i18n keys are asserted
// literally in the markup.
// ---------------------------------------------------------------------------

vi.mock("next-intl", () => ({
  useTranslations: (namespace: string) => (key: string) =>
    `${namespace}.${key}`,
}));

import {
  HitlDecisionControls,
  budgetBreachFromSchema,
  coerceFormFieldValue,
  consensusHitlFromSchema,
  hookTripFromSchema,
  isJsonText,
  planReviewDecisionFromSchema,
  reviewLoopInfo,
} from "@/components/board/hitl-decision-controls";

const LABELS = {
  criticalityLabel: "run.criticalityLabel",
  "criticality.low": "run.criticality.low",
  "criticality.medium": "run.criticality.medium",
  "criticality.high": "run.criticality.high",
  "criticality.critical": "run.criticality.critical",
  reviewComments: "run.reviewComments",
  decisionApprove: "run.decisionApprove",
  decisionRework: "run.decisionRework",
  permissionAllowOnce: "Разрешить один раз",
  permissionAllowWithUpdates: "Разрешить и запомнить",
  permissionAllowAlways: "Разрешать всегда",
  permissionReject: "Отклонить",
  sendBackWithComments: "run.sendBackWithComments",
  responseLabel: "run.responseLabel",
  responseHint: "run.responseHint",
  schemaLabel: "run.schemaLabel",
  submit: "run.submit",
  reviewCommentsPlaceholder: "run.reviewCommentsPlaceholder",
  formInstructions: "run.formInstructions",
  formCustomPlaceholder: "run.formCustomPlaceholder",
  jsonFieldParsed: "run.jsonFieldParsed",
  jsonFieldPlainText: "run.jsonFieldPlainText",
};

const BUDGET_LABELS = {
  ...LABELS,
  budgetBreachTitle: "Budget breach",
  budgetNewCeiling: "New ceiling",
  budgetRaiseResume: "Raise & resume",
  budgetRestart: "Restart fresh",
  budgetPark: "Park result",
  budgetAbandon: "Discard",
  budgetDropWorkspace: "Drop workspace now",
  budgetParkModeSnapshot: "Snapshot",
  budgetParkModeExport: "Export branch",
  budgetParkBranchName: "Branch name",
  budgetParkBranchPlaceholder: "maister/budget-parked",
  budgetProgressLabel: "Progress",
  budgetProgressBudget: "Budget",
  budgetProgressNodes: "Nodes",
  budgetProgressDiff: "Diff",
  budgetProgressGates: "Gates",
  budgetProgressWallclock: "Wall-clock",
  budgetProgressResumes: "Resumes",
  budgetProgressNoData: "No data",
  budgetClaimStage: "$stage",
  budgetBreachSummary: "$scope $meter reached $current of $limit.",
  "budgetScope.run": "Run",
  "budgetScope.task": "Task",
  "budgetScope.tree": "Tree",
  "budgetMeter.tokens": "tokens",
  "budgetMeter.failures": "failures",
  "budgetMeter.wallclock": "wall-clock",
};

const CONSENSUS_LABELS = {
  ...LABELS,
  consensusTitle: "Consensus resolution",
  consensusRound: "Round $n",
  consensusDrafts: "Drafts",
  consensusDisagreements: "Disagreements",
  consensusNoDisagreements: "No material disagreements",
  consensusDebateLog: "Debate log",
  consensusDraftFallback: "Draft $n",
  consensusPickDraft: "Use draft $n",
  consensusResolutionLabel: "Human resolution",
  consensusResolutionPlaceholder: "Write the trusted resolution.",
  consensusProvideResolution: "Use resolution",
  consensusRerunRound: "Run another round",
  consensusAbort: "Abort",
};

type ControlsProps = Parameters<typeof HitlDecisionControls>[0];

function render(over: Partial<ControlsProps> = {}): string {
  const base: ControlsProps = {
    kind: "form",
    reviewSchema: null,
    options: [],
    schema: null,
    criticality: null,
    comments: "",
    jsonValue: "{}",
    formValues: {},
    disabled: false,
    error: null,
    labels: LABELS,
    onCommentsChange: vi.fn(),
    onJsonChange: vi.fn(),
    onFormFieldChange: vi.fn(),
    onDecision: vi.fn(),
    onSendBack: vi.fn(),
    onOption: vi.fn(),
    onSubmitJson: vi.fn(),
    onSubmitForm: vi.fn(),
  };

  return renderToStaticMarkup(
    createElement(HitlDecisionControls, { ...base, ...over }),
  );
}

describe("HitlDecisionControls — pure HITL response rendering (M17 P4)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders typed plan-decision options without exposing a raw JSON editor", () => {
    const schema = {
      version: 1,
      decisionId: "runtime",
      question:
        "Which runtime should the plan target? The CI image pins `node@22`.",
      options: [
        {
          id: "node",
          label: "Node",
          consequences:
            "Pros: no new runtime; matches CI. Cons: slower cold start.",
        },
        { id: "bun", label: "Bun", consequences: "Add a runtime dependency." },
      ],
      recommendation: "node",
    };
    const html = render({
      kind: "decision_request",
      schema,
      planDecisionPosition: { index: 2, total: 5 },
      labels: {
        ...LABELS,
        planDecisionTitle: "Plan decision",
        planDecisionRecommendation: "Recommended",
        planDecisionPosition: "$n of $m",
        planDecisionPros: "Pros",
        planDecisionCons: "Cons",
        planDecisionSubmit: "Answer",
        planDecisionSelected: "Your choice:",
      },
    });
    const radio = (id: string): string =>
      html.match(new RegExp(`<input[^>]*value="${id}"[^>]*>`))?.[0] ?? "";

    expect(planReviewDecisionFromSchema(schema)).toMatchObject({
      decisionId: "runtime",
      recommendation: "node",
    });
    expect(html).toContain('id="plan-decision-runtime"');
    expect(html).toContain("2 of 5");
    expect(html).toContain("Which runtime should the plan target?");
    expect(html).toMatch(/<code[^>]*>node@22<\/code>/);
    expect(html).toContain('role="radiogroup"');
    expect(radio("node")).toContain('type="radio"');
    expect(radio("node")).toContain('checked=""');
    expect(radio("bun")).not.toContain('checked=""');
    expect(html).toContain("no new runtime");
    expect(html).toContain("matches CI");
    expect(html).toContain("slower cold start");
    expect(html).toContain("Add a runtime dependency.");
    expect(html).toContain('data-testid="plan-decision-recommended"');
    expect(html).toMatch(
      /<button(?![^>]*\sdisabled="")[^>]*data-testid="plan-decision-submit"[^>]*>Answer<\/button>/,
    );
    expect(html).toContain("Your choice:");
    expect(html).not.toContain('id="hitl-json-response"');
  });

  it("starts a plan decision without a recommendation unselected", () => {
    const html = render({
      kind: "decision_request",
      schema: {
        version: 1,
        question: "Pick one",
        options: [
          { id: "a", label: "A", consequences: "First." },
          { id: "b", label: "B", consequences: "Second." },
        ],
        recommendation: "missing",
      },
      labels: { ...LABELS, planDecisionChoose: "Choose an option" },
    });

    expect(html).not.toContain('checked=""');
    expect(html).not.toContain('data-testid="plan-decision-recommended"');
    expect(
      html.match(/<button[^>]*data-testid="plan-decision-submit"[^>]*>/)?.[0],
    ).toContain('disabled=""');
    expect(html).toContain("Choose an option");
  });

  describe("criticality badge", () => {
    it("renders the criticality badge when criticality is set to 'low'", () => {
      const html = render({ criticality: "low" });

      expect(html).toContain("run.criticalityLabel");
      expect(html).toContain("run.criticality.low");
    });

    it("renders the criticality badge when criticality is set to 'medium'", () => {
      const html = render({ criticality: "medium" });

      expect(html).toContain("run.criticality.medium");
    });

    it("renders the criticality badge when criticality is set to 'high'", () => {
      const html = render({ criticality: "high" });

      expect(html).toContain("run.criticality.high");
    });

    it("renders the criticality badge when criticality is set to 'critical'", () => {
      const html = render({ criticality: "critical" });

      expect(html).toContain("run.criticality.critical");
    });

    it("does not render the criticality badge when criticality is null", () => {
      const html = render({ criticality: null });

      // The criticalityLabel should not appear if there's no criticality.
      expect(html).not.toContain("run.criticalityLabel");
    });
  });

  describe("review branch (human review HITL)", () => {
    it("shows assumptions and disables approval while blocking decisions remain", () => {
      const reviewSchema = {
        allowedDecisions: ["approve", "rework"],
        transitions: { approve: "implement", rework: "improve" },
        reworkTargets: ["improve"],
        workspacePolicies: ["keep"],
        planReview: {
          assumptions: [
            {
              id: "scope",
              statement: "Keep the current scope.",
              defaultDecision: { label: "Keep scope" },
              impact: "Avoids expanding the implementation work.",
            },
          ],
          decisions: [{ id: "database" }],
        },
      };

      const html = render({
        kind: "human",
        reviewSchema,
        labels: {
          ...LABELS,
          planReviewAssumptions: "Assumptions",
          planReviewAssumptionImpact: "Impact",
          planReviewApprovalBlocked: "Answer blockers first",
          planReviewNextStepTitle: "Answer the decisions first",
          planReviewDecisionsProgress: "$n of $m answered",
        },
      });

      expect(html).toContain("Keep the current scope.");
      expect(html).toContain("Keep scope");
      expect(html).toContain("Avoids expanding the implementation work.");
      expect(html).toContain("Answer blockers first");
      expect(html).toContain("Answer the decisions first");
      expect(html).toContain("0 of 1 answered");
      expect(html).toMatch(
        /<button[^>]*\sdisabled=""[^>]*>run\.decisionApprove<\/button>/,
      );
      expect(html).toMatch(
        /<button(?![^>]*\sdisabled="")[^>]*>run\.decisionRework<\/button>/,
      );
    });

    it("enables approval once every plan decision is answered or kept", () => {
      const reviewSchema = {
        allowedDecisions: ["approve", "rework"],
        transitions: { approve: "implement", rework: "improve" },
        reworkTargets: ["improve"],
        workspacePolicies: ["keep"],
        planReview: {
          assumptions: [],
          decisions: [
            { id: "database", question: "Which database?" },
            { id: "cache", question: "Which cache?" },
          ],
          carriedAnswers: [{ decisionId: "database", optionId: "postgres" }],
        },
      };
      const approve = (pendingPlanDecisionIds: readonly string[]) =>
        render({
          kind: "human",
          reviewSchema,
          pendingPlanDecisionIds,
          labels: {
            ...LABELS,
            planReviewApprovalBlocked: "Answer blockers first",
          },
        }).match(/<button[^>]*>run\.decisionApprove<\/button>/)?.[0];

      expect(approve([])).toBeDefined();
      expect(approve([])).not.toContain('disabled=""');
      expect(approve([])).not.toContain("Answer blockers first");
      expect(approve(["cache"])).toContain('disabled=""');
      expect(approve(["cache"])).toContain("Answer blockers first");
    });

    it("lists plan decisions with progress and renders the plan document panel", () => {
      const reviewSchema = {
        allowedDecisions: ["approve", "rework"],
        transitions: { approve: "implement", rework: "improve" },
        reworkTargets: ["improve"],
        workspacePolicies: ["keep"],
        planReview: {
          assumptions: [],
          decisions: [
            { id: "database", question: "Which database? Context." },
            { id: "cache", question: "Add a cache?" },
          ],
          documentArtifactId: "run:a1:plan-document",
        },
      };

      const html = render({
        kind: "human",
        reviewSchema,
        runId: "run-1",
        canReadRepoFiles: true,
        pendingPlanDecisionIds: ["cache"],
        labels: {
          ...LABELS,
          planReviewDecisionsProgress: "$n of $m answered",
          planReviewDecisionAnswered: "Answered",
          planReviewDocumentTitle: "Plan document",
          planReviewDocumentLoading: "Loading the plan…",
        },
      });

      expect(html).toContain("1 of 2 answered");
      expect(html).toContain('href="#plan-decision-cache"');
      expect(html).not.toContain('href="#plan-decision-database"');
      expect(html).toContain("Which database?");
      expect(html).not.toContain("Context.");
      expect(html).toContain("Answered");
      expect(html).toContain('data-testid="plan-review-document"');
      expect(html).toContain("Plan document");
      expect(html).toContain("Loading the plan…");
      expect(html).not.toContain('data-testid="plan-review-assumptions"');
    });

    it("explains plan access instead of loading the document without repository read", () => {
      const html = render({
        kind: "human",
        reviewSchema: {
          allowedDecisions: ["approve", "rework"],
          transitions: { rework: "improve" },
          reworkTargets: ["improve"],
          workspacePolicies: [],
          planReview: {
            assumptions: [],
            decisions: [],
            documentArtifactId: "run:a1:plan-document",
          },
        },
        runId: "run-1",
        canReadRepoFiles: false,
        labels: {
          ...LABELS,
          planReviewNoDecisions: "Read the plan, then decide",
          planReviewDocumentRestricted: "No access to the plan",
        },
      });

      expect(html).toContain("Read the plan, then decide");
      expect(html).toContain("No access to the plan");
      expect(html).toMatch(
        /<button(?![^>]*\sdisabled="")[^>]*>run\.decisionApprove<\/button>/,
      );
    });

    it("renders a button for each allowedDecision", () => {
      const reviewSchema = {
        allowedDecisions: ["approve", "rework"],
        transitions: { rework: "rework-target" },
        reworkTargets: ["rework-target"],
        workspacePolicies: [],
      };

      const html = render({ kind: "human", reviewSchema });

      expect(html).toContain("run.decisionApprove");
      expect(html).toContain("run.decisionRework");
    });

    it("renders the comments textarea", () => {
      const reviewSchema = {
        allowedDecisions: ["approve"],
        transitions: {},
        reworkTargets: [],
        workspacePolicies: [],
      };

      const html = render({
        kind: "human",
        reviewSchema,
        comments: "looks good",
      });

      expect(html).toContain("run.reviewComments");
      expect(html).toContain("looks good");
    });

    it("does not render a human confidence input", () => {
      const reviewSchema = {
        allowedDecisions: ["approve"],
        transitions: {},
        reworkTargets: [],
        workspacePolicies: [],
      };

      const html = render({
        kind: "human",
        reviewSchema,
      });

      // The label and input should not be present.
      expect(html).not.toContain("run.confidenceLabel");
    });

    it("renders the dedicated send-back-with-comments button", () => {
      const reviewSchema = {
        allowedDecisions: ["approve"],
        transitions: {},
        reworkTargets: [],
        workspacePolicies: [],
      };

      const html = render({
        kind: "human",
        reviewSchema,
      });

      expect(html).toContain("run.sendBackWithComments");
    });
  });

  describe("permission branch", () => {
    it("localizes standard ACP option labels without changing custom labels", () => {
      const options: HitlOption[] = [
        { optionId: "allow-once", label: "allow-once" },
        { optionId: "reject", label: "reject" },
        { optionId: "allow-with-updates", label: "allow-with-updates" },
        { optionId: "custom-scope", label: "Allow with custom scope" },
      ];

      const html = render({
        kind: "permission",
        options,
      });

      expect(html).toContain("Разрешить один раз");
      expect(html).toContain("Разрешить и запомнить");
      expect(html).toContain("Отклонить");
      expect(html).toContain("Allow with custom scope");
      expect(html).not.toContain(">allow-once<");
      expect(html).not.toContain(">allow-with-updates<");
      expect(html).not.toContain(">reject<");
    });
  });

  describe("form/human branch (structured form)", () => {
    it("renders the JSON textarea", () => {
      const html = render({
        kind: "form",
        jsonValue: '{"key": "value"}',
      });

      expect(html).toContain("run.responseLabel");
      // The textarea is the editing surface; renderToStaticMarkup HTML-encodes
      // its value, so assert the textarea + the (decoded-equivalent) key/value
      // words rather than the raw quoted JSON.
      expect(html).toContain('id="hitl-json-response"');
      expect(html).toContain("key");
      expect(html).toContain("value");
    });

    it("renders the schema <details> block when schema is not null", () => {
      const schema = {
        type: "object",
        properties: { name: { type: "string" } },
      };

      const html = render({
        kind: "form",
        schema,
      });

      expect(html).toContain("<details");
      expect(html).toContain("run.schemaLabel");
      // The schema is JSON-stringified inside the <pre> (React HTML-encodes the
      // quotes); assert the field words, which survive encoding.
      expect(html).toContain("type");
      expect(html).toContain("object");
    });

    it("does not render the schema <details> when schema is null", () => {
      const html = render({
        kind: "form",
        schema: null,
      });

      expect(html).not.toContain("<details");
      expect(html).not.toContain("run.schemaLabel");
    });

    it("does not render a form confidence input", () => {
      const html = render({
        kind: "form",
      });

      expect(html).not.toContain("run.confidenceLabel");
    });

    it("renders the submit button", () => {
      const html = render({
        kind: "form",
      });

      expect(html).toContain("run.submit");
    });
  });

  describe("form structured-options branch (T4 intake)", () => {
    const intakeSchema = {
      schemaVersion: 1,
      fields: [
        {
          name: "tests",
          label: "Tests",
          type: "string",
          options: ["yes", "no"],
          required: true,
        },
        {
          name: "logging",
          label: "Logging",
          type: "string",
          options: ["verbose", "minimal"],
          required: true,
        },
      ],
    };

    it("renders an option button for each field option", () => {
      const html = render({ kind: "form", schema: intakeSchema });

      expect(html).toContain(">yes<");
      expect(html).toContain(">no<");
      expect(html).toContain(">verbose<");
      expect(html).toContain(">minimal<");
    });

    it("renders the author-provided field label for each field", () => {
      const html = render({ kind: "form", schema: intakeSchema });

      expect(html).toContain("Tests");
      expect(html).toContain("Logging");
    });

    it("renders the instructions line and a free-text input per field", () => {
      const html = render({ kind: "form", schema: intakeSchema });

      expect(html).toContain("run.formInstructions");
      expect(html).toContain('id="hitl-form-field-tests"');
      expect(html).toContain('id="hitl-form-field-logging"');
    });

    it("does NOT render the raw JSON textarea for an options form", () => {
      const html = render({ kind: "form", schema: intakeSchema });

      expect(html).not.toContain('id="hitl-json-response"');
    });

    it("carries the controlled field value into its input", () => {
      const html = render({
        kind: "form",
        schema: intakeSchema,
        formValues: { tests: "yes" },
      });

      expect(html).toContain('value="yes"');
    });

    it("renders the submit button for an options form", () => {
      const html = render({ kind: "form", schema: intakeSchema });

      expect(html).toContain("run.submit");
    });

    it("offers custom text for agent questions while closed Flow enums render only their choices", () => {
      const schema = {
        schemaVersion: 1,
        fields: [
          {
            name: "scope",
            type: "enum",
            required: true,
            options: ["sort-first", "manual-rank"],
          },
        ],
      };
      const question = render({ kind: "agent_question", schema });
      const form = render({ kind: "form", schema });

      expect(question).toContain('id="hitl-form-field-scope"');
      expect(question).toContain("run.formCustomPlaceholder");
      expect(form).toContain(">sort-first<");
      expect(form).toContain(">manual-rank<");
      expect(form).not.toContain('id="hitl-form-field-scope"');
      expect(form).not.toContain("run.formCustomPlaceholder");
    });

    it("falls back to the JSON textarea when the schema declares no fields", () => {
      const html = render({ kind: "form", schema: { type: "object" } });

      expect(html).toContain('id="hitl-json-response"');
    });
  });

  // ADR-162: a `json` field carries structure, so a single-line text input is
  // the wrong control. It gets the monospace textarea plus a live hint telling
  // the operator which of the two coercion outcomes their text will take.
  describe("json field control (ADR-162)", () => {
    const jsonSchema = {
      schemaVersion: 1,
      fields: [
        { name: "payload", label: "Payload", type: "json", required: true },
        { name: "title", label: "Title", type: "string" },
      ],
    };

    it("renders a textarea for a json field and an input for the others", () => {
      const html = render({ kind: "form", schema: jsonSchema });

      expect(html).toMatch(
        /<textarea[^>]*\bid="hitl-form-field-payload"[^>]*>/u,
      );
      expect(html).toMatch(
        /<input(?=[^>]*\bid="hitl-form-field-title")(?=[^>]*\btype="text")[^>]*>/u,
      );
    });

    it("shows the parsed-as-JSON hint when the value is valid JSON", () => {
      const html = render({
        kind: "form",
        schema: jsonSchema,
        formValues: { payload: '{"a":1}' },
      });

      expect(html).toContain('data-testid="hitl-form-json-hint-payload"');
      expect(html).toContain("run.jsonFieldParsed");
      expect(html).not.toContain("run.jsonFieldPlainText");
    });

    it("shows the plain-text hint when the value is not JSON", () => {
      const html = render({
        kind: "form",
        schema: jsonSchema,
        formValues: { payload: "just prose" },
      });

      expect(html).toContain("run.jsonFieldPlainText");
      expect(html).not.toContain("run.jsonFieldParsed");
    });

    it("shows no hint until the operator types something", () => {
      const html = render({
        kind: "form",
        schema: jsonSchema,
        formValues: { payload: "   " },
      });

      expect(html).not.toContain('data-testid="hitl-form-json-hint-payload"');
    });
  });

  describe("compact mode", () => {
    it("renders a compact-only CSS class when compact is true", () => {
      const html = render({
        kind: "form",
        compact: true,
      });

      // The component should apply a "compact" variant or class that tightens
      // spacing. We assert that a specific tight class is present (e.g., min-h-[60px])
      // that is NOT in non-compact mode.
      expect(html).toContain("min-h-[60px]");
    });

    it("does not include the compact tight spacing when compact is false/undefined", () => {
      const html = render({
        kind: "form",
        compact: false,
      });

      // In non-compact form, the textarea should have a larger min-height.
      expect(html).toContain("min-h-[120px]");
    });
  });

  describe("error handling", () => {
    it("renders the error line when error is set", () => {
      const html = render({
        kind: "form",
        error: "This field is required",
      });

      expect(html).toContain("This field is required");
    });

    it("does not render an error line when error is null", () => {
      const html = render({
        kind: "form",
        error: null,
      });

      // No error text should appear. (This is a bit loose, but the key is
      // that we don't surface error markup for a null error.)
      // We can assert that a specific error role or class is absent.
      expect(html).not.toContain('role="alert"'); // If the component uses this.
    });
  });

  describe("controlled values", () => {
    it("carries the comments value in the textarea", () => {
      const reviewSchema = {
        allowedDecisions: ["approve"],
        transitions: {},
        reworkTargets: [],
        workspacePolicies: [],
      };

      const html = render({
        kind: "human",
        reviewSchema,
        comments: "Great work, ship it!",
      });

      expect(html).toContain("Great work, ship it!");
    });

    it("carries the jsonValue in the form textarea", () => {
      const html = render({
        kind: "form",
        jsonValue: '{"status": "approved"}',
      });

      // React HTML-encodes the textarea value; assert the textarea + the
      // (encoding-surviving) status/approved words rather than raw quoted JSON.
      expect(html).toContain('id="hitl-json-response"');
      expect(html).toContain("status");
      expect(html).toContain("approved");
    });
  });

  describe("disabled state", () => {
    it("disables buttons when disabled is true", () => {
      const options: HitlOption[] = [{ optionId: "allow", label: "Allow" }];

      const html = render({
        kind: "permission",
        options,
        disabled: true,
      });

      expect(html).toContain(' disabled=""');
    });

    it("does not disable buttons when disabled is false", () => {
      const options: HitlOption[] = [{ optionId: "allow", label: "Allow" }];

      const html = render({
        kind: "permission",
        options,
        disabled: false,
      });

      // The disabled attribute should not be present on buttons.
      const buttonCount = (html.match(/<button[^>]*>/g) || []).length;
      const disabledCount = (
        html.match(/<button[^>]*\sdisabled=""[^>]*>/g) || []
      ).length;

      expect(disabledCount).toBe(0);
      expect(buttonCount).toBeGreaterThan(0);
    });
  });
});

// ---------------------------------------------------------------------------
// ADR-072 Task 13 — review-gate panel: loop chip, exhaustion boundary,
// approve soft-warn, unresolved/outdated count badges.
//
// All additions are OPTIONAL (props + labels): every pre-existing case above
// renders without them and stays green. The boundary semantics mirror
// `lib/flows/hitl-validate.ts` (frozen docs): total allowed gate visits =
// maxLoops + 1; rework is disabled when gateAttempt > maxLoops; the chip is
// "Rework loop N of M" with N = gateAttempt, M = maxLoops + 1. Approve is
// NEVER blocked — open threads only soft-warn.
// ---------------------------------------------------------------------------

const PANEL_LABELS = {
  ...LABELS,
  reviewOpenCount: "$count unresolved",
  reviewOutdatedCount: "$count outdated",
  reviewLoopChip: "Rework loop $n of $m",
  reviewApproveOpenWarn: "$count open threads stay unresolved on approve",
  reviewReworkExhausted: "rework limit reached: all $m review visits used",
};

const REVIEW_SCHEMA_BASE = {
  allowedDecisions: ["approve", "rework"],
  transitions: { approve: "done", rework: "implement" },
  reworkTargets: ["implement"],
  workspacePolicies: ["keep"],
};

// The opening tag of the <button> whose text content contains `label`.
function buttonTagFor(html: string, label: string): string {
  const idx = html.indexOf(label);

  expect(idx).toBeGreaterThan(-1);
  const start = html.lastIndexOf("<button", idx);

  expect(start).toBeGreaterThan(-1);

  return html.slice(start, html.indexOf(">", start) + 1);
}

describe("HitlDecisionControls — review gate panel (ADR-072 Task 13)", () => {
  describe("rework-loop chip", () => {
    it("renders 'Rework loop N of M' with N = gateAttempt and M = maxLoops + 1", () => {
      const html = render({
        kind: "human",
        reviewSchema: { ...REVIEW_SCHEMA_BASE, maxLoops: 3, gateAttempt: 2 },
        labels: PANEL_LABELS,
      });

      expect(html).toContain("Rework loop 2 of 4");
    });

    it("renders the boundary visit as N = M", () => {
      const html = render({
        kind: "human",
        reviewSchema: { ...REVIEW_SCHEMA_BASE, maxLoops: 2, gateAttempt: 3 },
        labels: PANEL_LABELS,
      });

      expect(html).toContain("Rework loop 3 of 3");
    });

    it("renders no chip when the node declares no rework (maxLoops null)", () => {
      const html = render({
        kind: "human",
        reviewSchema: {
          ...REVIEW_SCHEMA_BASE,
          maxLoops: null,
          gateAttempt: 1,
        },
        labels: PANEL_LABELS,
      });

      expect(html).not.toContain("Rework loop");
    });

    it("renders no chip for a legacy schema without the loop fields", () => {
      const html = render({
        kind: "human",
        reviewSchema: { ...REVIEW_SCHEMA_BASE },
        labels: PANEL_LABELS,
      });

      expect(html).not.toContain("Rework loop");
    });
  });

  describe("exhaustion boundary (gateAttempt > maxLoops)", () => {
    it("disables the rework decision and the send-back button with a translated reason", () => {
      const html = render({
        kind: "human",
        reviewSchema: { ...REVIEW_SCHEMA_BASE, maxLoops: 1, gateAttempt: 2 },
        labels: PANEL_LABELS,
      });

      expect(buttonTagFor(html, "run.decisionRework")).toContain(
        ' disabled=""',
      );
      expect(buttonTagFor(html, "run.sendBackWithComments")).toContain(
        ' disabled=""',
      );
      expect(html).toContain("rework limit reached: all 2 review visits used");
    });

    it("never disables approve at the boundary", () => {
      const html = render({
        kind: "human",
        reviewSchema: { ...REVIEW_SCHEMA_BASE, maxLoops: 1, gateAttempt: 2 },
        labels: PANEL_LABELS,
      });

      expect(buttonTagFor(html, "run.decisionApprove")).not.toContain(
        ' disabled=""',
      );
    });

    it("keeps rework enabled on the last allowed pass (gateAttempt = maxLoops)", () => {
      const html = render({
        kind: "human",
        reviewSchema: { ...REVIEW_SCHEMA_BASE, maxLoops: 2, gateAttempt: 2 },
        labels: PANEL_LABELS,
      });

      expect(buttonTagFor(html, "run.decisionRework")).not.toContain(
        ' disabled=""',
      );
      expect(buttonTagFor(html, "run.sendBackWithComments")).not.toContain(
        ' disabled=""',
      );
      expect(html).not.toContain("rework limit reached");
    });

    it("applies no boundary for a legacy schema without the loop fields", () => {
      const html = render({
        kind: "human",
        reviewSchema: { ...REVIEW_SCHEMA_BASE },
        labels: PANEL_LABELS,
      });

      expect(buttonTagFor(html, "run.decisionRework")).not.toContain(
        ' disabled=""',
      );
    });
  });

  describe("approve soft-warn with open threads", () => {
    it("renders the warn when open threads exist and keeps approve enabled", () => {
      const html = render({
        kind: "human",
        reviewSchema: { ...REVIEW_SCHEMA_BASE },
        labels: PANEL_LABELS,
        reviewCounts: { openCount: 2, outdatedCount: 0 },
      });

      expect(html).toContain("2 open threads stay unresolved on approve");
      expect(buttonTagFor(html, "run.decisionApprove")).not.toContain(
        ' disabled=""',
      );
    });

    it("renders no warn when zero threads are open", () => {
      const html = render({
        kind: "human",
        reviewSchema: { ...REVIEW_SCHEMA_BASE },
        labels: PANEL_LABELS,
        reviewCounts: { openCount: 0, outdatedCount: 0 },
      });

      expect(html).not.toContain("open threads stay unresolved");
    });

    it("renders no warn when counts are not provided (board/inbox consumers)", () => {
      const html = render({
        kind: "human",
        reviewSchema: { ...REVIEW_SCHEMA_BASE },
        labels: PANEL_LABELS,
      });

      expect(html).not.toContain("open threads stay unresolved");
    });
  });

  describe("count badges", () => {
    it("renders unresolved and outdated badges with their counts", () => {
      const html = render({
        kind: "human",
        reviewSchema: { ...REVIEW_SCHEMA_BASE },
        labels: PANEL_LABELS,
        reviewCounts: { openCount: 3, outdatedCount: 2 },
      });

      expect(html).toContain("3 unresolved");
      expect(html).toContain("2 outdated");
    });

    it("hides each badge when its count is zero", () => {
      const html = render({
        kind: "human",
        reviewSchema: { ...REVIEW_SCHEMA_BASE },
        labels: PANEL_LABELS,
        reviewCounts: { openCount: 0, outdatedCount: 0 },
      });

      expect(html).not.toContain("unresolved");
      expect(html).not.toContain("outdated");
    });
  });
});

describe("reviewLoopInfo — pure boundary helper (mirrors hitl-validate)", () => {
  it("returns null for a null schema", () => {
    expect(reviewLoopInfo(null)).toBeNull();
  });

  it("returns null when maxLoops is null (no rework declared)", () => {
    expect(
      reviewLoopInfo({ ...REVIEW_SCHEMA_BASE, maxLoops: null, gateAttempt: 1 }),
    ).toBeNull();
  });

  it("returns null for legacy schemas without the loop fields", () => {
    expect(reviewLoopInfo({ ...REVIEW_SCHEMA_BASE })).toBeNull();
    expect(reviewLoopInfo({ ...REVIEW_SCHEMA_BASE, maxLoops: 2 })).toBeNull();
    expect(
      reviewLoopInfo({ ...REVIEW_SCHEMA_BASE, gateAttempt: 1 }),
    ).toBeNull();
  });

  it("is not exhausted below and at the last allowed pass", () => {
    expect(
      reviewLoopInfo({ ...REVIEW_SCHEMA_BASE, maxLoops: 2, gateAttempt: 1 }),
    ).toEqual({ gateAttempt: 1, totalVisits: 3, exhausted: false });
    expect(
      reviewLoopInfo({ ...REVIEW_SCHEMA_BASE, maxLoops: 2, gateAttempt: 2 }),
    ).toEqual({ gateAttempt: 2, totalVisits: 3, exhausted: false });
  });

  it("is exhausted strictly above maxLoops (gateAttempt > maxLoops)", () => {
    expect(
      reviewLoopInfo({ ...REVIEW_SCHEMA_BASE, maxLoops: 2, gateAttempt: 3 }),
    ).toEqual({ gateAttempt: 3, totalVisits: 3, exhausted: true });
  });
});

// ---------------------------------------------------------------------------
// Cost-budget governance — budget_breach card (ESCALATE rung).
//
// The card renders for kind="budget_breach" with the LOCKED watchdog schema
// { kind, scope, meter, current, limit, decisions }: a breach summary, a "New
// ceiling" number input, a primary "Raise & resume" button, and a destructive
// "Abandon" button. Mirrors the infra_recovery card pattern.
// ---------------------------------------------------------------------------

const BUDGET_BREACH_SCHEMA = {
  kind: "budget_breach",
  scope: "run",
  meter: "tokens",
  current: 1200,
  limit: 1000,
  decisions: ["raise", "abandon"],
};

const FOUR_WAY_OPTIONS: BudgetBreachAvailableOption[] = [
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
    optionId: "restart",
    label: "restart",
    helperText: "restart",
    destructive: false,
    dropAllowed: false,
    requiresBranchName: false,
    modes: [],
  },
  {
    optionId: "park",
    label: "park",
    helperText: "park",
    destructive: false,
    dropAllowed: false,
    requiresBranchName: false,
    modes: ["snapshot", "export"],
  },
  {
    optionId: "abandon",
    label: "abandon",
    helperText: "abandon",
    destructive: true,
    dropAllowed: true,
    requiresBranchName: false,
    modes: [],
  },
];

describe("HitlDecisionControls — budget_breach card", () => {
  it("renders the breach summary with scope, meter, current and limit", () => {
    const html = render({
      kind: "budget_breach",
      schema: BUDGET_BREACH_SCHEMA,
      labels: BUDGET_LABELS,
    });

    expect(html).toContain('data-testid="budget-breach-card"');
    expect(html).toContain("Run tokens reached 1200 of 1000.");
  });

  it("renders the New ceiling input carrying the controlled value", () => {
    const html = render({
      kind: "budget_breach",
      schema: BUDGET_BREACH_SCHEMA,
      labels: BUDGET_LABELS,
      availableOptions: [FOUR_WAY_OPTIONS[0]],
      budgetCeiling: "2400",
    });

    expect(html).toContain("New ceiling");
    expect(html).toContain('data-testid="budget-breach-ceiling"');
    expect(html).toContain('value="2400"');
  });

  it("does not invent budget actions when server availability is absent", () => {
    const html = render({
      kind: "budget_breach",
      schema: BUDGET_BREACH_SCHEMA,
      labels: BUDGET_LABELS,
    });

    expect(html).toContain('data-testid="budget-breach-card"');
    expect(html).not.toContain('data-testid="budget-breach-raise"');
    expect(html).not.toContain('data-testid="budget-breach-abandon"');
    expect(html).not.toContain('data-testid="budget-breach-restart"');
    expect(html).not.toContain('data-testid="budget-breach-park"');
  });

  it("renders the server-provided four-way option surface", () => {
    const html = render({
      kind: "budget_breach",
      schema: BUDGET_BREACH_SCHEMA,
      labels: BUDGET_LABELS,
      availableOptions: [...FOUR_WAY_OPTIONS],
    });

    expect(html).toContain('data-testid="budget-breach-raise"');
    expect(html).toContain('data-testid="budget-breach-restart"');
    expect(html).toContain('data-testid="budget-breach-park"');
    expect(html).toContain('data-testid="budget-breach-abandon"');
    expect(html).toContain('data-testid="budget-drop-workspace"');
    expect(html).toContain("Restart fresh");
    expect(html).toContain("Park result");
  });

  it("renders export branch input only when export mode is selected", () => {
    const snapshotHtml = render({
      kind: "budget_breach",
      schema: BUDGET_BREACH_SCHEMA,
      labels: BUDGET_LABELS,
      availableOptions: [...FOUR_WAY_OPTIONS],
      budgetParkMode: "snapshot",
    });
    const exportHtml = render({
      kind: "budget_breach",
      schema: BUDGET_BREACH_SCHEMA,
      labels: BUDGET_LABELS,
      availableOptions: [...FOUR_WAY_OPTIONS],
      budgetParkMode: "export",
      budgetBranchName: "maister/budget-parked",
    });

    expect(snapshotHtml).not.toContain('data-testid="budget-park-branch"');
    expect(exportHtml).toContain('data-testid="budget-park-branch"');
    expect(exportHtml).toContain('value="maister/budget-parked"');
  });

  it("renders the progress DTO without exposing file contents", () => {
    const html = render({
      kind: "budget_breach",
      schema: BUDGET_BREACH_SCHEMA,
      labels: BUDGET_LABELS,
      availableOptions: [...FOUR_WAY_OPTIONS],
      budgetProgress: {
        breach: {
          dimension: "tokens",
          limit: 1000,
          spent: 1200,
          overshootPct: 20,
        },
        budgetByDimension: {
          tokens: { limit: 1000, spent: 1200, source: "value" },
          failures: { limit: null, spent: null, source: "no-data" },
          wallclock: { limit: 60, spent: 18, source: "value" },
        },
        nodes: { completed: 2, total: 5, currentNodeId: "implement" },
        diff: { filesChanged: 3, insertions: 10, deletions: 2 },
        gates: {
          satisfied: 1,
          failed: 1,
          open: 2,
          unknown: 0,
        },
        wallclockMinutes: 18,
        resumeCount: 1,
      },
    });

    expect(html).toContain('data-testid="budget-progress"');
    expect(html).toContain("1200 / 1000");
    expect(html).toContain("2 / 5");
    expect(html).toContain("3 files, +10 / -2");
  });

  it("localizes the task-scope failures meter in the summary", () => {
    const html = render({
      kind: "budget_breach",
      schema: {
        ...BUDGET_BREACH_SCHEMA,
        scope: "task",
        meter: "failures",
        current: 3,
        limit: 3,
      },
      labels: BUDGET_LABELS,
    });

    expect(html).toContain("Task failures reached 3 of 3.");
  });

  it("disables both buttons and the input when disabled", () => {
    const html = render({
      kind: "budget_breach",
      schema: BUDGET_BREACH_SCHEMA,
      labels: BUDGET_LABELS,
      availableOptions: [...FOUR_WAY_OPTIONS],
      disabled: true,
    });

    expect(buttonTagFor(html, "Raise &amp; resume")).toContain(' disabled=""');
    expect(buttonTagFor(html, ">Discard<")).toContain(' disabled=""');
  });
});

describe("budgetBreachFromSchema — pure schema narrowing", () => {
  it("parses a well-formed budget_breach schema", () => {
    expect(budgetBreachFromSchema(BUDGET_BREACH_SCHEMA)).toEqual({
      scope: "run",
      meter: "tokens",
      current: 1200,
      limit: 1000,
    });
  });

  it("returns null for a non-budget_breach schema", () => {
    expect(budgetBreachFromSchema({ kind: "permission" })).toBeNull();
    expect(budgetBreachFromSchema(null)).toBeNull();
    expect(budgetBreachFromSchema("nope")).toBeNull();
  });

  it("returns null when a required field is missing or mistyped", () => {
    expect(
      budgetBreachFromSchema({
        kind: "budget_breach",
        scope: "run",
        meter: "tokens",
        current: 1200,
        // limit missing
      }),
    ).toBeNull();
    expect(
      budgetBreachFromSchema({
        kind: "budget_breach",
        scope: "galaxy",
        meter: "tokens",
        current: 1,
        limit: 2,
      }),
    ).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Consensus resolution card (M41). A consensus no-agreement row is still kind
// "human", but its stored schema has a consensus_resolution discriminator and
// allow-listed decisions. The UI must show bounded context and purpose-built
// decisions instead of a raw JSON textarea.
// ---------------------------------------------------------------------------

const CONSENSUS_SCHEMA = {
  kind: "consensus_resolution",
  round: 2,
  allowedDecisions: [
    "pick-draft-1",
    "pick-draft-2",
    "provide-resolution",
    "re-run-round",
    "abort",
  ],
  drafts: [
    {
      participantLabel: "Planner A",
      excerpt: "Use a branch-targeted rollout with smoke checks.",
    },
    {
      participantLabel: "Planner B",
      excerpt: "Prefer a smaller first merge and defer analytics.",
    },
  ],
  disagreements: [
    {
      axis: "scope",
      summary: "Planner A keeps analytics in; Planner B defers it.",
    },
  ],
  debateLog: {
    excerpt: "Both drafts agree on branch targeting but disagree on scope.",
  },
};

describe("HitlDecisionControls — consensus resolution card (M41)", () => {
  it("renders bounded consensus context instead of the raw JSON response", () => {
    const html = render({
      kind: "human",
      schema: CONSENSUS_SCHEMA,
      labels: CONSENSUS_LABELS,
    });

    expect(html).toContain('data-testid="consensus-hitl-card"');
    expect(html).toContain("Consensus resolution");
    expect(html).toContain("Round 2");
    expect(html).toContain("Planner A");
    expect(html).toContain("Use a branch-targeted rollout");
    expect(html).toContain("scope");
    expect(html).toContain("Both drafts agree");
    expect(html).not.toContain('id="hitl-json-response"');
    expect(html).not.toContain("run.schemaLabel");
  });

  it("renders draft, resolution, rerun, and abort decisions", () => {
    const html = render({
      kind: "human",
      schema: CONSENSUS_SCHEMA,
      labels: CONSENSUS_LABELS,
      comments: "Ship Planner A scope with manual analytics follow-up.",
    });

    expect(html).toContain('data-testid="consensus-pick-draft-1"');
    expect(html).toContain("Use draft 1");
    expect(html).toContain('data-testid="consensus-pick-draft-2"');
    expect(html).toContain("Use draft 2");
    expect(html).toContain('data-testid="consensus-provide-resolution"');
    expect(html).toContain("Use resolution");
    expect(html).toContain('data-testid="consensus-rerun-round"');
    expect(html).toContain("Run another round");
    expect(html).toContain('data-testid="consensus-abort"');
    expect(html).toContain(">Abort<");
  });

  it("disables provide-resolution until resolution text exists", () => {
    const blankHtml = render({
      kind: "human",
      schema: CONSENSUS_SCHEMA,
      labels: CONSENSUS_LABELS,
      comments: "",
    });
    const filledHtml = render({
      kind: "human",
      schema: CONSENSUS_SCHEMA,
      labels: CONSENSUS_LABELS,
      comments: "Resolve with Planner A.",
    });

    expect(buttonTagFor(blankHtml, "Use resolution")).toContain(' disabled=""');
    expect(buttonTagFor(filledHtml, "Use resolution")).not.toContain(
      ' disabled=""',
    );
  });

  it("does not expose participant ids as fallback labels", () => {
    const html = render({
      kind: "human",
      schema: {
        ...CONSENSUS_SCHEMA,
        drafts: [{ participantId: "runner-secret-id", excerpt: "Bounded" }],
      },
      labels: CONSENSUS_LABELS,
    });

    expect(html).toContain("Draft 1");
    expect(html).not.toContain("runner-secret-id");
  });
});

describe("consensusHitlFromSchema — pure schema narrowing", () => {
  it("decodes a legacy consensus_resolution schema through the shared decoder", () => {
    expect(consensusHitlFromSchema(CONSENSUS_SCHEMA)).toEqual({
      kind: "consensus_resolution",
      round: 2,
      allowedDecisions: [
        "pick-draft-1",
        "pick-draft-2",
        "provide-resolution",
        "re-run-round",
        "abort",
      ],
      drafts: [
        {
          decision: "pick-draft-1",
          slot: 1,
          label: "Planner A",
          excerpt: "Use a branch-targeted rollout with smoke checks.",
        },
        {
          decision: "pick-draft-2",
          slot: 2,
          label: "Planner B",
          excerpt: "Prefer a smaller first merge and defer analytics.",
        },
      ],
      disagreements: [
        {
          axis: "scope",
          summary: "Planner A keeps analytics in; Planner B defers it.",
        },
      ],
      technicalFailures: [],
      debateLog: {
        excerpt: "Both drafts agree on branch targeting but disagree on scope.",
      },
    });
  });

  it("returns null for non-consensus or malformed schemas", () => {
    expect(consensusHitlFromSchema({ kind: "hook_trip" })).toBeNull();
    expect(
      consensusHitlFromSchema({ kind: "consensus_resolution" }),
    ).toBeNull();
    expect(consensusHitlFromSchema(null)).toBeNull();
    expect(consensusHitlFromSchema("nope")).toBeNull();
  });
});

// The record the P0-5 writer produces: stable slots, a classification per slot,
// no English label or placeholder text, draft artifacts on child runs and the
// round debate on the parent run, and an engine escalation reason.
const TRUNCATION_MARKER =
  "\n[consensus text truncated: dropped 40960 UTF-8 bytes; cap 32000 bytes]";
const PRODUCTION_CONSENSUS_SCHEMA = {
  kind: "consensus_resolution",
  nodeAttemptId: "attempt-1",
  round: 1,
  maxRounds: 2,
  allowedDecisions: [
    "pick-draft-1",
    "pick-draft-2",
    "pick-draft-3",
    "provide-resolution",
    "re-run-round",
    "abort",
  ],
  escalationReason: "technical_only",
  drafts: [
    {
      decision: "pick-draft-1",
      slot: 1,
      classification: "partial",
      stopReason: "end_turn",
      reason: "output_cap_exceeded",
      excerpt: `Partial plan body${TRUNCATION_MARKER}`,
      excerptBounds: {
        bytes: 72_960,
        retainedBytes: 32_000,
        droppedBytes: 40_960,
        cap: 32_000,
      },
      artifactRef: "draft-1-artifact",
      artifactRunId: "child-run-1",
    },
    { decision: "pick-draft-2", slot: 2, classification: "unavailable" },
    {
      decision: "pick-draft-3",
      slot: 3,
      classification: "complete",
      excerpt: "Complete plan body",
      artifactRef: "draft-3-artifact",
      artifactRunId: "child-run-3",
    },
  ],
  disagreements: [],
  technicalFailures: [
    {
      verifierId: "reviewer-b",
      targetParticipantId: "planner-c",
      parseStatus: "invalid_json",
      errorCode: "invalid_json",
      targetSlot: 3,
    },
    {
      verifierId: "reviewer-a",
      targetParticipantId: "planner-z",
      parseStatus: "parsed",
      errorCode: "SOMETHING_NEW",
    },
  ],
  debateLog: {
    excerpt: '{"round":1}',
    artifactRef: "run:attempt-1:consensus-round-debate:1",
    artifactRunId: "parent-run",
  },
};

const P05_LABELS = {
  ...CONSENSUS_LABELS,
  consensusPartial: "Partial",
  "consensusPartialCause.output_cap_exceeded": "output size limit reached",
  "consensusPartialCause.max_tokens": "token limit reached",
  consensusUnavailable: "Unavailable",
  consensusUnavailableReason: "No draft text was produced.",
  consensusDownloadDraft: "Download full draft",
  consensusDownloadDraftAria: "Download full draft $n",
  consensusDownloadDebate: "Download full debate",
  consensusExcerptOmitted: "Excerpt — $kb KB omitted",
  consensusDraftExcerptAria: "Draft $n excerpt",
  consensusDebateExcerptAria: "Debate log excerpt",
  consensusTechnicalFailures: "Technical verification failures",
  consensusTechnicalFailureRow: "Verifier $verifier · Draft $n",
  consensusTechnicalFailureTarget: "Verifier $verifier · $target",
  consensusTechnicalDiagnostic: "Code",
  "consensusTechnicalCode.invalid_json": "returned malformed JSON",
  "consensusTechnicalCode.other": "verification failed",
  "consensusEscalation.technical_only":
    "Verifiers could not judge the drafts — run another round or resolve manually.",
};

function openingTag(html: string, testId: string): string {
  const idx = html.indexOf(`data-testid="${testId}"`);

  expect(idx).toBeGreaterThan(-1);
  const start = html.lastIndexOf("<", idx);

  return html.slice(start, html.indexOf(">", idx) + 1);
}

function renderProduction(
  over: Partial<ControlsProps> = {},
  schema: Record<string, unknown> = PRODUCTION_CONSENSUS_SCHEMA,
): string {
  return render({ kind: "human", schema, labels: P05_LABELS, ...over });
}

describe("HitlDecisionControls — consensus P0-5 evidence", () => {
  it("keeps an unavailable middle slot disabled with its reason, without renumbering", () => {
    const html = renderProduction();
    const unavailable = openingTag(html, "consensus-pick-draft-2");

    expect(unavailable).toContain('disabled=""');
    expect(unavailable).toContain('aria-disabled="true"');
    expect(unavailable).toContain(
      'aria-describedby="consensus-unavailable-reason-2"',
    );
    expect(html).toContain('id="consensus-unavailable-reason-2"');
    expect(html).toContain("No draft text was produced.");
    expect(html).toContain('data-testid="consensus-unavailable-draft-2"');
    expect(html).toContain("Use draft 3");
    expect(openingTag(html, "consensus-pick-draft-3")).not.toContain(
      ' disabled=""',
    );
    expect(html).not.toContain("Draft unavailable.");
  });

  it("labels a partial by its cause, never by a raw protocol token", () => {
    const capped = renderProduction();

    expect(capped).toContain("Partial · output size limit reached");
    expect(capped).not.toContain("end_turn");

    const tokens = renderProduction(
      {},
      {
        ...PRODUCTION_CONSENSUS_SCHEMA,
        drafts: [
          {
            decision: "pick-draft-1",
            slot: 1,
            classification: "partial",
            stopReason: "max_tokens",
            reason: "consensus_draft_incomplete",
            excerpt: "Cut short",
          },
        ],
      },
    );

    expect(tokens).toContain("Partial · token limit reached");
    expect(tokens).not.toContain("max_tokens");
    // A partial is a valid pick but never the visually primary one.
    expect(openingTag(tokens, "consensus-pick-draft-1")).toContain("bg-paper");
  });

  it("maps technical failures to draft slots with a localized code and a labelled raw diagnostic", () => {
    const html = renderProduction();

    expect(html).toContain("Verifier reviewer-b · Draft 3");
    expect(html).toContain("returned malformed JSON");
    expect(html).toContain("(Code: invalid_json)");
    expect(html).toContain("Verifier reviewer-a · planner-z");
    expect(html).toContain("verification failed");
    expect(html).toContain("(Code: SOMETHING_NEW)");
    expect(html).not.toContain("→");
  });

  it("explains a technical-only escalation instead of claiming no disagreements", () => {
    const html = renderProduction();

    expect(html).toContain('data-testid="consensus-escalation"');
    expect(html).toContain("Verifiers could not judge the drafts");
    expect(html).not.toContain("No material disagreements");
    expect(html).not.toContain('data-testid="consensus-disagreements"');
  });

  it("replaces the engine truncation marker with a localized omitted chip", () => {
    const html = renderProduction();

    expect(html).not.toContain("[consensus text truncated");
    expect(html).toContain("Partial plan body");
    expect(html).toContain("Excerpt — 40 KB omitted");
    const excerpt = openingTag(html, "consensus-draft-excerpt-1");

    expect(excerpt).toContain('tabindex="0"');
    expect(excerpt).toContain('aria-label="Draft 1 excerpt"');
  });

  it("hides draft downloads from readers without the repository-content grant", () => {
    const html = renderProduction({ canReadRepoFiles: false });

    expect(html).not.toContain('data-testid="consensus-draft-artifact-1"');
    expect(html).not.toContain("/api/runs/child-run-1/");
    // The round debate is board evidence and stays downloadable.
    const debate = openingTag(html, "consensus-debate-artifact");

    expect(debate).toContain(
      'href="/api/runs/parent-run/artifacts/run%3Aattempt-1%3Aconsensus-round-debate%3A1/payload"',
    );
    expect(debate).toContain('download=""');
  });

  it("offers a named draft download to readers with the grant", () => {
    const html = renderProduction({ canReadRepoFiles: true });
    const link = openingTag(html, "consensus-draft-artifact-1");

    expect(link).toContain(
      'href="/api/runs/child-run-1/artifacts/draft-1-artifact/payload"',
    );
    expect(link).toContain('aria-label="Download full draft 1"');
    expect(link).toContain('download=""');
    expect(link).not.toContain("target=");
    expect(html).toContain("Download full draft");
    expect(html).not.toContain('data-testid="consensus-draft-artifact-2"');
  });

  it("keeps a legacy record without classification or decisions pickable", () => {
    const html = render({
      kind: "human",
      schema: CONSENSUS_SCHEMA,
      labels: P05_LABELS,
    });

    expect(openingTag(html, "consensus-pick-draft-1")).not.toContain(
      ' disabled=""',
    );
    expect(openingTag(html, "consensus-pick-draft-2")).not.toContain(
      ' disabled=""',
    );
    expect(html).not.toContain('data-testid="consensus-escalation"');
    expect(html).toContain("scope");
  });
});

// ---------------------------------------------------------------------------
// Guardrail-hook trip card (ADR-108 / M40). Renders for kind="hook_trip" with
// the escalator schema { kind, rule, decisions:["resume","abort"], toolCall? }:
// a localized rule summary, the offending tool-call line (when present), a
// primary "Resume" and a destructive "Abort" button. Mirrors the budget_breach
// card.
// ---------------------------------------------------------------------------

const HOOK_TRIP_LABELS = {
  ...LABELS,
  hookTripTitle: "Guardrail trip",
  hookTripSummary: '"$rule" guardrail tripped — resume the run or abort.',
  "hookTripRule.repetition": "repetition",
  "hookTripRule.no_progress": "no progress",
  "hookTripRule.capability_guard": "capability guard",
  hookTripToolCall: "Last tool: $title",
  hookTripResume: "Resume",
  hookTripAbort: "Abort",
};

const HOOK_TRIP_SCHEMA = {
  kind: "hook_trip",
  rule: "repetition",
  decisions: ["resume", "abort"],
  toolCall: { title: "Edit src/app.ts" },
};

describe("HitlDecisionControls — hook_trip card (M40)", () => {
  it("renders the trip card with the localized rule + offending tool call", () => {
    const html = render({
      kind: "hook_trip",
      schema: HOOK_TRIP_SCHEMA,
      labels: HOOK_TRIP_LABELS,
    });

    expect(html).toContain('data-testid="hook-trip-card"');
    expect(html).toContain("repetition");
    expect(html).toContain("guardrail tripped");
    expect(html).toContain("Last tool: Edit src/app.ts");
  });

  it("renders both Resume and Abort buttons", () => {
    const html = render({
      kind: "hook_trip",
      schema: HOOK_TRIP_SCHEMA,
      labels: HOOK_TRIP_LABELS,
    });

    expect(html).toContain('data-testid="hook-trip-resume"');
    expect(html).toContain(">Resume<");
    expect(html).toContain('data-testid="hook-trip-abort"');
    expect(html).toContain(">Abort<");
  });

  it("localizes no_progress and omits the tool-call line when toolCall is absent", () => {
    const html = render({
      kind: "hook_trip",
      schema: {
        kind: "hook_trip",
        rule: "no_progress",
        decisions: ["resume", "abort"],
      },
      labels: HOOK_TRIP_LABELS,
    });

    expect(html).toContain('data-testid="hook-trip-card"');
    expect(html).toContain("no progress");
    expect(html).not.toContain('data-testid="hook-trip-tool-call"');
  });

  it("renders the counted operation evidence for a no_progress pause", () => {
    const diagnostics = {
      threshold: 150,
      countedOperations: 163,
      turnsSinceProgress: 150,
      progressResets: 13,
      pendingOperations: 0,
      ignoredUpdates: 200,
      progressMode: "read_only",
      stopReason: "no_progress",
      recentOperations: [
        {
          toolCallId: "call-163",
          kind: "read",
          status: "completed",
          progress: false,
          reason: "repeated_evidence",
        },
      ],
    };
    const html = render({
      kind: "hook_trip",
      schema: {
        kind: "hook_trip",
        rule: "no_progress",
        decisions: ["resume", "abort"],
        diagnostics,
      },
      labels: HOOK_TRIP_LABELS,
    });

    expect(html).toContain('data-testid="hook-trip-diagnostics"');
    expect(html).toContain("150/150");
    expect(html).toContain("Counted operations: 163");
    expect(html).toContain("progress resets: 13");
    expect(html).toContain("Stop reason: no_progress");
    expect(html).toContain("call-163");
    expect(html).toContain("repeated_evidence");
  });

  it("localizes a capability_guard trip + shows the offending tool identity (ADR-130)", () => {
    const html = render({
      kind: "hook_trip",
      schema: {
        kind: "hook_trip",
        rule: "capability_guard",
        decisions: ["resume", "abort"],
        toolCall: { title: "mcp__gitlab__create_issue" },
      },
      labels: HOOK_TRIP_LABELS,
    });

    expect(html).toContain('data-testid="hook-trip-card"');
    expect(html).toContain("capability guard");
    expect(html).toContain("Last tool: mcp__gitlab__create_issue");
  });

  it("disables both buttons when disabled", () => {
    const html = render({
      kind: "hook_trip",
      schema: HOOK_TRIP_SCHEMA,
      labels: HOOK_TRIP_LABELS,
      disabled: true,
    });

    expect(buttonTagFor(html, ">Resume<")).toContain(' disabled=""');
    expect(buttonTagFor(html, ">Abort<")).toContain(' disabled=""');
  });
});

describe("hookTripFromSchema — pure schema narrowing", () => {
  it("parses a well-formed hook_trip schema with toolCall title", () => {
    expect(hookTripFromSchema(HOOK_TRIP_SCHEMA)).toEqual({
      rule: "repetition",
      toolCallTitle: "Edit src/app.ts",
    });
  });

  it("parses without a toolCall", () => {
    expect(
      hookTripFromSchema({ kind: "hook_trip", rule: "no_progress" }),
    ).toEqual({ rule: "no_progress" });
  });

  it("returns null for a non-hook_trip or malformed schema", () => {
    expect(hookTripFromSchema({ kind: "budget_breach" })).toBeNull();
    // missing rule
    expect(hookTripFromSchema({ kind: "hook_trip" })).toBeNull();
    expect(hookTripFromSchema(null)).toBeNull();
    expect(hookTripFromSchema("nope")).toBeNull();
  });
});

// ADR-162: the HITL form submits every field as a raw string, so the coercer is
// the ONLY thing standing between a declared field type and the value the
// server stores. `json` is the dangerous one — it accepts ANY value, so a
// missed coercion is a silent wrong-shape success rather than a loud
// validation error.
describe("coerceFormFieldValue (ADR-162)", () => {
  it("parses a json field back into a JSON value", () => {
    expect(coerceFormFieldValue("json", '{"a":1}')).toEqual({ a: 1 });
    expect(coerceFormFieldValue("json", "[1,2]")).toEqual([1, 2]);
    expect(coerceFormFieldValue("json", "null")).toBeNull();
    expect(coerceFormFieldValue("json", "7")).toBe(7);
    expect(coerceFormFieldValue("json", '"text"')).toBe("text");
  });

  it("keeps the raw string when a json field is not valid JSON", () => {
    // Mirrors the number fallback: the server re-validates, and `json` accepts
    // a string, so an operator's plain prose is stored verbatim rather than
    // throwing in the browser.
    expect(coerceFormFieldValue("json", "not json")).toBe("not json");
  });

  it("keeps the pre-ADR-162 coercions byte-identical", () => {
    expect(coerceFormFieldValue("number", "7")).toBe(7);
    expect(coerceFormFieldValue("number", "seven")).toBe("seven");
    expect(coerceFormFieldValue("boolean", "true")).toBe(true);
    expect(coerceFormFieldValue("boolean", "anything-else")).toBe(false);
    expect(coerceFormFieldValue("string", "x")).toBe("x");
    expect(coerceFormFieldValue("enum", "approve")).toBe("approve");
  });

  it("submits array/object as the raw string so the server rejects it loudly", () => {
    expect(coerceFormFieldValue("array", "[1,2]")).toBe("[1,2]");
    expect(coerceFormFieldValue("object", '{"a":1}')).toBe('{"a":1}');
  });

  it("keeps the raw string for an absent or unknown declared type", () => {
    expect(coerceFormFieldValue(undefined, "x")).toBe("x");
    expect(coerceFormFieldValue("tuple", "x")).toBe("x");
  });
});

describe("isJsonText (ADR-162)", () => {
  it("agrees with coerceFormFieldValue about what will be parsed", () => {
    for (const raw of ['{"a":1}', "[1,2]", "null", "7", '"text"', "true"]) {
      expect(isJsonText(raw)).toBe(true);
      expect(coerceFormFieldValue("json", raw)).not.toBe(raw);
    }
    for (const raw of ["just prose", "{unclosed", "", "a: 1"]) {
      expect(isJsonText(raw)).toBe(false);
      expect(coerceFormFieldValue("json", raw)).toBe(raw);
    }
  });
});

// U6a (ADR-183): the node-interrupt card reads WHO parked the node from the
// matrix; a dropped `cause` prop would call a host park the operator's own.
describe("HitlDecisionControls — node interrupt cause", () => {
  const matrix = {
    interruptedNodeId: "implement",
    defaultOptionId: "resume" as const,
    options: [
      { optionId: "resume" as const, enabled: true, disabledReason: null },
      {
        optionId: "restart_node" as const,
        enabled: true,
        disabledReason: null,
      },
      {
        optionId: "restart_from" as const,
        enabled: false,
        disabledReason: null,
      },
      { optionId: "stop" as const, enabled: true, disabledReason: null },
    ],
    restartTargets: [],
  };

  it("forwards a host park's cause to the interrupt controls", () => {
    const html = render({
      kind: "node_interrupt",
      nodeInterrupt: { ...matrix, cause: "host_pressure" },
      onNodeInterrupt: vi.fn(),
    });

    expect(html).toContain("nodeInterrupt.hostPaused");
    expect(html).not.toContain("nodeInterrupt.interrupted");
  });

  it("keeps an operator's interrupt the operator's", () => {
    const html = render({
      kind: "node_interrupt",
      nodeInterrupt: { ...matrix, cause: "operator" },
      onNodeInterrupt: vi.fn(),
    });

    expect(html).toContain("nodeInterrupt.interrupted");
    expect(html).not.toContain("nodeInterrupt.hostPaused");
  });
});
