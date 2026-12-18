import type { ComponentProps, ComponentType, ReactNode } from "react";
import type { NodeAttemptOutputRepairPublic } from "@/lib/flows/graph/output-repair";

import { createElement } from "react";
import { NextIntlClientProvider } from "next-intl";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { AttemptFailure } from "@/components/runs/attempt-failure";
import { OutputRepairSummary } from "@/components/runs/output-repair-summary";
import { toPublicOutputRepair } from "@/lib/flows/graph/output-repair";
import messages from "@/messages/en.json";

const TestIntlProvider = NextIntlClientProvider as ComponentType<
  Omit<ComponentProps<typeof NextIntlClientProvider>, "children"> & {
    children?: ReactNode;
  }
>;

function renderWithIntl(node: ReactNode): string {
  return renderToStaticMarkup(
    createElement(TestIntlProvider, { locale: "en", timeZone: "UTC", messages }, node),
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

  it("UT-RWS-07 renders Repair 1 of 2 with aria-live=polite, history rounds, and zero client polling", () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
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
    expect(html).toContain("structured_field_missing");
    expect(html).toContain("live session");
    expect(setIntervalSpy).not.toHaveBeenCalled();
    setIntervalSpy.mockRestore();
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
});
