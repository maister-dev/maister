import type { ComponentProps, ComponentType, ReactNode } from "react";
import type { NodeAttemptOutputRepairPublic } from "@/lib/flows/graph/output-repair";

import { createElement } from "react";
import { NextIntlClientProvider } from "next-intl";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { AttemptFailure } from "@/components/runs/attempt-failure";
import { FlowNodeDetails } from "@/components/runs/flow-node-details";
import { OutputRepairSummary } from "@/components/runs/output-repair-summary";
import { RunTimeline } from "@/components/board/run-timeline";
import { TranscriptView } from "@/components/run-transcript/transcript-view";
import {
  resolveOutputRepairTurnForDispatchKey,
  toPublicOutputRepair,
} from "@/lib/flows/graph/output-repair";
import { outputRepairKeyFor } from "@/lib/queries/run-node-status";
import { runViewKey, shouldRefreshRunView } from "@/lib/runs/live-refresh";
import messages from "@/messages/en.json";
import ruMessages from "@/messages/ru.json";

const TestIntlProvider = NextIntlClientProvider as ComponentType<
  Omit<ComponentProps<typeof NextIntlClientProvider>, "children"> & {
    children?: ReactNode;
  }
>;

function renderWithIntl(
  node: ReactNode,
  locale: "en" | "ru" = "en",
): string {
  return renderToStaticMarkup(
    createElement(
      TestIntlProvider,
      {
        locale,
        timeZone: "UTC",
        messages: locale === "ru" ? ruMessages : messages,
      },
      node,
    ),
  );
}

const SAMPLE_REPAIR: NodeAttemptOutputRepairPublic = {
  schemaVersion: 1,
  status: "running",
  maxTurns: 2,
  usedTurns: 1,
  originalFailure: {
    recordedAt: "2026-12-18T10:00:00.000Z",
    errorCode: "OUTPUT_VALIDATION",
    summary: "Missing required field summary and acceptance-criteria.md",
    deficiencies: [
      {
        code: "structured_field_missing",
        recoverable: true,
        summary: "Field summary is required",
        fieldPath: "summary",
      },
      {
        code: "file_missing",
        recoverable: true,
        summary: "Declared file not found",
        logicalPath: "acceptance-criteria.md",
      },
    ],
  },
  rounds: [
    {
      round: 1,
      promptOrdinal: 1,
      promptSha256: "a".repeat(64),
      promptBytes: 420,
      sessionMode: "live_reuse",
      workspacePreserved: true,
      authorizedAt: "2026-12-18T10:00:01.000Z",
      durationMs: 850,
      outcome: "still_deficient",
      deficiencies: [
        {
          code: "file_missing",
          recoverable: true,
          summary: "Declared file not found",
          logicalPath: "acceptance-criteria.md",
        },
      ],
      resolvedCodes: ["structured_field_missing"],
      remainingCodes: ["file_missing"],
    },
  ],
};

describe("UT-RWS-07 — OutputRepairSummary and public timeline projection", () => {
  it("UT-RWS-07 omits outputRepairSnapshot and private fields in toPublicOutputRepair", () => {
    const projected = toPublicOutputRepair({
      ...SAMPLE_REPAIR,
      outputRepairSnapshot: {
        pendingPrompt: { deltaText: "TOP_SECRET_PROMPT_BODY" },
      },
      privateSecret: "SHOULD_NOT_LEAK",
    });

    expect(projected).not.toBeNull();
    expect(JSON.stringify(projected)).not.toContain("TOP_SECRET_PROMPT_BODY");
    expect(JSON.stringify(projected)).not.toContain("SHOULD_NOT_LEAK");
    expect(
      "outputRepairSnapshot" in (projected as unknown as Record<string, unknown>),
    ).toBe(false);
  });

  it("UT-RWS-07 renders Repair 1 of 2 with aria-live=polite, localized EN/RU labels, and SSE refresh key transitions", () => {
    const html = renderWithIntl(
      createElement(OutputRepairSummary, {
        outputRepair: SAMPLE_REPAIR,
        sessionPolicy: "resume",
        workspacePolicy: "keep",
      }),
    );

    expect(html).toContain("Repair 1 of 2");
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain("Same conversation");
    expect(html).toContain("Workspace preserved");
    expect(html).toContain('data-testid="output-repair-history"');
    expect(html).toContain("acceptance-criteria.md");
    expect(html).toContain('data-deficiency-code="structured_field_missing"');
    expect(html).toContain("Missing required field");
    expect(html).toContain("still missing outputs");
    expect(html).not.toContain("still_deficient");
    expect(html).toContain("live session");

    const ruHtml = renderWithIntl(
      createElement(OutputRepairSummary, {
        outputRepair: SAMPLE_REPAIR,
        sessionPolicy: "resume",
        workspacePolicy: "keep",
      }),
      "ru",
    );
    expect(ruHtml).toContain("Исправление 1 из 2");
    expect(ruHtml).toContain("Отсутствует обязательное поле");
    expect(ruHtml).toContain("остались замечания");
    expect(ruHtml).not.toContain("still_deficient");

    // Standalone Run SSE refresh detects same-attempt repair progress changes without polling.
    const k0 = runViewKey({ runStatus: "Running", currentStepId: "impl" });
    const k1 = runViewKey({
      runStatus: "Running",
      currentStepId: "impl",
      outputRepairKey: "running:1:1",
    });
    expect(shouldRefreshRunView(k0, { runStatus: "Running", currentStepId: "impl", outputRepairKey: "running:1:1" })).toBe(true);
    expect(shouldRefreshRunView(k1, { runStatus: "Running", currentStepId: "impl", outputRepairKey: "running:2:2" })).toBe(true);
    expect(shouldRefreshRunView(k1, { runStatus: "Running", currentStepId: "impl", outputRepairKey: "running:1:1" })).toBe(false);
  });

  it("UT-RWS-07 preserves original failure on exhaustion and never shows Failed on repaired attempt", () => {
    const exhaustedHtml = renderWithIntl(
      createElement(OutputRepairSummary, {
        outputRepair: {
          ...SAMPLE_REPAIR,
          status: "exhausted",
          usedTurns: 2,
          disposition: "failed",
        },
      }),
    );
    expect(exhaustedHtml).toContain("Repair budget exhausted (2 of 2)");
    expect(exhaustedHtml).toContain(
      "Missing required field summary and acceptance-criteria.md",
    );

    const repairedHtml = renderWithIntl(
      createElement(
        "div",
        null,
        createElement(AttemptFailure, {
          status: "Succeeded",
          errorCode: null,
          exitCode: 0,
          labels: { unknown: "Failed", code: "Code", exitCode: "Exit", codes: {} },
        }),
        createElement(OutputRepairSummary, {
          outputRepair: {
            ...SAMPLE_REPAIR,
            status: "repaired",
            usedTurns: 1,
          },
        }),
      ),
    );
    expect(repairedHtml).toContain("Output repaired (1 turn)");
    expect(repairedHtml).not.toContain('data-testid="attempt-failure"');
    expect(repairedHtml).not.toContain("Failed");
  });

  it("localizes every terminal repair disposition in EN and RU and renders FlowNodeDetails repair summary outside </dl>", () => {
    const newlyLocalized = [
      "session_not_found_pre_accept",
      "checkpoint_resume_failed",
      "source_binding_missing",
      "budget_breached",
      "run_not_running",
    ] as const;

    for (const disposition of newlyLocalized) {
      const enHtml = renderWithIntl(
        createElement(OutputRepairSummary, {
          outputRepair: {
            ...SAMPLE_REPAIR,
            status: "session_unavailable",
            disposition,
          },
        }),
        "en",
      );
      const ruHtml = renderWithIntl(
        createElement(OutputRepairSummary, {
          outputRepair: {
            ...SAMPLE_REPAIR,
            status: "session_unavailable",
            disposition,
          },
        }),
        "ru",
      );

      expect(enHtml, `EN should localize ${disposition}`).not.toContain(`(${disposition})`);
      expect(ruHtml, `RU should localize ${disposition}`).not.toContain(`(${disposition})`);
      expect(enHtml).toContain(
        (messages.run.outputRepairDisposition as Record<string, string>)[disposition],
      );
      expect(ruHtml).toContain(
        (ruMessages.run.outputRepairDisposition as Record<string, string>)[disposition],
      );
    }

    const detailsHtml = renderWithIntl(
      createElement(FlowNodeDetails, {
        node: {
          id: "impl",
          label: "Implement",
          type: "ai_coding",
          status: "Running",
          attempt: 1,
          failure: null,
          outputRepair: SAMPLE_REPAIR,
        } as never,
      }),
    );

    const dlCloseIdx = detailsHtml.indexOf("</dl>");
    const summaryIdx = detailsHtml.indexOf('data-testid="output-repair-summary"');
    expect(dlCloseIdx).toBeGreaterThan(-1);
    expect(summaryIdx).toBeGreaterThan(dlCloseIdx);
    expect(detailsHtml).toContain('data-testid="peek-node-details"');
  });

  it("renders transcript corrective-turn badges on short and long prompts, RunTimeline repair summaries, Russian ICU plurals, and distinguishes Tier 1->2 promotions in outputRepairKeyFor", () => {
    // 1. outputRepairKeyFor changes on Tier 1 -> Tier 2 ordinal/mode promotion without usedTurns changing.
    const tier1Key = outputRepairKeyFor({
      ...SAMPLE_REPAIR,
      status: "pending",
      usedTurns: 1,
      rounds: [{ ...SAMPLE_REPAIR.rounds[0], promptOrdinal: 1, sessionMode: "live_reuse" }],
    });
    const tier2Key = outputRepairKeyFor({
      ...SAMPLE_REPAIR,
      status: "pending",
      usedTurns: 1,
      rounds: [{ ...SAMPLE_REPAIR.rounds[0], promptOrdinal: 2, sessionMode: "session_resume" }],
    });
    expect(tier1Key).not.toBe(tier2Key);

    // 2. resolveOutputRepairTurnForDispatchKey badges ordinal >= 1 rounds and skips turn 0 / foreign attempts.
    const attemptId = "11111111-1111-4111-8111-111111111111";
    const repairRecord: NodeAttemptOutputRepairPublic = {
      ...SAMPLE_REPAIR,
      rounds: [{ ...SAMPLE_REPAIR.rounds[0], round: 1, promptOrdinal: 2, sessionMode: "session_resume" }],
    };
    expect(
      resolveOutputRepairTurnForDispatchKey(
        `dispatch:flow_node_attempt:node:${attemptId}:0`,
        attemptId,
        repairRecord,
      ),
    ).toBeUndefined();
    expect(
      resolveOutputRepairTurnForDispatchKey(
        `dispatch:flow_node_attempt:node:${attemptId}:2`,
        attemptId,
        repairRecord,
      ),
    ).toEqual({ round: 1, maxTurns: 2, sessionMode: "session_resume" });
    expect(
      resolveOutputRepairTurnForDispatchKey(
        `dispatch:flow_node_attempt:node:${attemptId}:1`,
        attemptId,
        repairRecord,
      ),
    ).toEqual({ round: 1, maxTurns: 2, sessionMode: "session_resume" });

    // 3. TranscriptView renders corrective-turn badges on both short and long collapsible user prompts (EN & RU).
    const longBody = "Repair prompt body line.\n".repeat(30);
    const transcriptHtml = renderWithIntl(
      createElement(TranscriptView, {
        labels: {
          thinking: "Thinking",
          rawEvent: "Raw",
          input: "Input",
          result: "Result",
          copy: "Copy",
          copied: "Copied",
          toolCount: (name, count) => `${name} (${count})`,
          outputRepairTurnBadge: (turn) =>
            `Repair ${turn.round} of ${turn.maxTurns} · ${turn.sessionMode}`,
        },
        messages: [
          {
            id: "m0",
            role: "user",
            content: "Original task prompt",
            createdAt: "2026-12-20T10:00:00.000Z",
          },
          {
            id: "m1",
            role: "user",
            content: "Short corrective request",
            createdAt: "2026-12-20T10:01:00.000Z",
            outputRepairTurn: { round: 1, maxTurns: 2, sessionMode: "live_reuse" },
          },
          {
            id: "m2",
            role: "user",
            content: longBody,
            createdAt: "2026-12-20T10:02:00.000Z",
            outputRepairTurn: { round: 2, maxTurns: 2, sessionMode: "session_resume" },
          },
        ],
      }),
      "en",
    );
    expect(transcriptHtml.match(/data-testid="transcript-repair-turn-badge"/g)).toHaveLength(2);
    expect(transcriptHtml).toContain("Repair 1 of 2 · live_reuse");
    expect(transcriptHtml).toContain("Repair 2 of 2 · session_resume");

    // 4. RunTimeline renders OutputRepairSummary inside EntryCard when outputRepair is present.
    const timelineHtml = renderWithIntl(
      createElement(RunTimeline, {
        assignmentEvents: [],
        locale: "en",
        labels: {
          failure: { unknown: "Failed", code: "Code", exitCode: "Exit", codes: {} },
          title: "Timeline",
          staleGate: "Stale",
          currentGate: "Current",
          rerunRequired: "Rerun",
          handoff: "Handoff",
          claimedBy: "Claimed by",
          elapsed: "Elapsed",
          returnedCommits: "Commits",
          returnedDiff: "Diff",
          assignmentLedger: "Assignments",
          assignmentActor: "Actor",
          assignmentSystemActor: "System",
          duration: "Duration",
          tokenTotal: "Tokens",
          empty: "Empty",
          decisionLabel: (d) => d,
        },
        entries: [
          {
            nodeAttemptId: attemptId,
            nodeId: "plan",
            nodeType: "ai_coding",
            attempt: 1,
            status: "Succeeded",
            errorCode: null,
            exitCode: 0,
            decision: null,
            reworkFromNode: null,
            acpSessionId: null,
            startedAt: "2026-12-20T10:00:00.000Z",
            endedAt: "2026-12-20T10:02:00.000Z",
            durationMs: 120_000,
            tokens: { input: 10, output: 10, cacheRead: 0, cacheCreation: 0, total: 20 },
            gates: [],
            handoff: null,
            outputRepair: { ...SAMPLE_REPAIR, status: "repaired", usedTurns: 1 },
          },
        ],
      }),
      "en",
    );
    expect(timelineHtml).toContain('data-testid="output-repair-summary"');
    expect(timelineHtml).toContain("Output repaired (1 turn)");

    // 5. Russian ICU plurals format 1 ход, 2 хода, and 5 ходов properly.
    const ru1 = renderWithIntl(
      createElement(OutputRepairSummary, {
        outputRepair: { ...SAMPLE_REPAIR, status: "repaired", usedTurns: 1 },
      }),
      "ru",
    );
    const ru2 = renderWithIntl(
      createElement(OutputRepairSummary, {
        outputRepair: {
          ...SAMPLE_REPAIR,
          status: "repaired",
          usedTurns: 2,
          rounds: [
            SAMPLE_REPAIR.rounds[0],
            { ...SAMPLE_REPAIR.rounds[0], round: 2, promptOrdinal: 2 },
          ],
        },
      }),
      "ru",
    );
    const ru5 = renderWithIntl(
      createElement(OutputRepairSummary, {
        outputRepair: {
          ...SAMPLE_REPAIR,
          status: "repaired",
          maxTurns: 5,
          usedTurns: 5,
          rounds: Array.from({ length: 5 }, (_, idx) => ({
            ...SAMPLE_REPAIR.rounds[0],
            round: idx + 1,
            promptOrdinal: idx + 1,
          })),
        },
      }),
      "ru",
    );
    expect(ru1).toContain("Вывод исправлен (1 ход)");
    expect(ru1).toContain("История исправлений (1 ход)");
    expect(ru2).toContain("Вывод исправлен (2 хода)");
    expect(ru2).toContain("История исправлений (2 хода)");
    expect(ru5).toContain("Вывод исправлен (5 ходов)");
    expect(ru5).toContain("История исправлений (5 ходов)");
  });
});
