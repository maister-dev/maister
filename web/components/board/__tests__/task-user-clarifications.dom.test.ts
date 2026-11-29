// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { TaskUserClarifications } from "@/components/board/task-user-clarifications";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const labels = {
  title: "Clarifications",
  blocking: "Blocks launch",
  nonBlocking: "Does not block launch",
  requestedBy: "Requested by",
  recipient: "For",
  reason: "Reason",
  open: "Open",
  answered: "Answered",
  cancelled: "Cancelled",
  superseded: "Corrected",
  answer: "Answer",
  chooseBoolean: "Choose Yes or No.",
  submit: "Send answer",
  cancel: "Cancel request",
  recipientUnavailable: "Recipient can no longer answer",
  yes: "Yes",
  no: "No",
};

const row = {
  id: "question-1",
  seq: 1,
  originKind: "user" as const,
  originRunId: null,
  originAgentId: null,
  sourceHitlRequestId: null,
  reTriggerMode: "none" as const,
  requesterUserId: "requester",
  recipientUserId: "recipient",
  question: "Which region?",
  reason: "Deployment target is unclear",
  answerFormat: "text" as const,
  blocking: true,
  status: "open" as const,
  cancelReason: null,
  answer: null,
  answeredAt: null,
  supersededAt: null,
};

const fetcher =
  vi.fn<(url: string, options: RequestInit) => Promise<Response>>();
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  fetcher.mockReset();
  fetcher.mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetcher);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() =>
    root.render(
      createElement(TaskUserClarifications, {
        history: [{ ...row, answerFormat: "yes_no" }],
        userId: "recipient",
        canAct: true,
        recipientEligibleById: { recipient: true },
        nameById: { requester: "Alice", recipient: "Bob" },
        slug: "project",
        taskNumber: 3,
        labels,
      }),
    ),
  );
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function submit(): Promise<void> {
  const form = host.querySelector("form")!;

  await act(async () => {
    // Programmatic submission bypasses native constraint validation.
    form.dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true }),
    );
  });
}

it("requires an explicit yes or no before sending a response", async () => {
  await submit();
  expect(fetcher).not.toHaveBeenCalled();
  const field = host.querySelector('button[aria-haspopup="listbox"]');
  const errors = (field?.getAttribute("aria-describedby") ?? "")
    .split(/\s+/u)
    .map((id) => document.getElementById(id)?.textContent);

  expect(errors).toContain(labels.chooseBoolean);
});

it.each([
  ["Yes", true],
  ["No", false],
])("sends %s as the existing boolean payload", async (label, answer) => {
  const trigger = host.querySelector<HTMLButtonElement>(
    'button[aria-haspopup="listbox"]',
  )!;

  await act(async () => trigger.click());
  const option = [
    ...document.querySelectorAll<HTMLElement>('[role="option"]'),
  ].find((item) => item.textContent?.trim() === label);

  expect(option).toBeDefined();
  await act(async () => option?.click());
  await submit();

  expect(fetcher).toHaveBeenCalledExactlyOnceWith(
    "/api/projects/project/tasks/3/clarifications/question-1/answer",
    expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ answer }),
    }),
  );
});
