// M34 (ADR-089 D11/D13) — the task-detail agent actions: manual agent
// launch (picker + button when manual-capable agents are attached) and the
// always-available "Send to triage" emitter trigger.
// renderToStaticMarkup — no jsdom (repo convention).

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));
vi.mock("next-intl", () => ({
  useTranslations: (ns: string) => (key: string) => `${ns}.${key}`,
}));

import { TaskAgentActions } from "@/components/social/task-agent-actions";

const LABELS = {
  runAgent: "Run agent",
  sendToTriage: "Send to triage",
  busy: "Working…",
  errorGeneric: "Action failed. Try again.",
  agentPickerLabel: "Agent to run",
};

function render(
  agents: Array<{ id: string; name: string }>,
  showSendToTriage = true,
): string {
  return renderToStaticMarkup(
    createElement(TaskAgentActions, {
      slug: "demo",
      taskId: "22222222-2222-4222-8222-222222222222",
      taskNumber: 7,
      showSendToTriage,
      agents: agents.map((agent) => ({
        ...agent,
        flowRef: null,
        kind: "operational" as const,
        workspace: "repo_read" as const,
      })),
      labels: LABELS,
    }),
  );
}

describe("TaskAgentActions (M34 D11/D13)", () => {
  it("renders the agent picker + run button when manual agents exist", () => {
    const html = render([{ id: "triager", name: "Triager" }]);

    expect(html).toContain("Agent to run");
    expect(html).toContain("Triager");
    expect(html).toContain("Run agent");
    expect(html).toContain("Send to triage");
  });

  it("renders only Send to triage when no manual agents are attached", () => {
    const html = render([]);

    expect(html).not.toContain("Run agent");
    expect(html).toContain("Send to triage");
  });

  it("hides Send to triage while the task has an active run", () => {
    const html = render([{ id: "triager", name: "Triager" }], false);

    expect(html).toContain("Run agent");
    expect(html).not.toContain("Send to triage");
  });
});
