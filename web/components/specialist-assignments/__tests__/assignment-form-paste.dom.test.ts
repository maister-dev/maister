// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SpecialistAssignmentForm } from "@/components/specialist-assignments/assignment-form";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const pushMock = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: pushMock }),
}));
vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

let root: Root;
let container: HTMLDivElement;

function makeClipboardPasteEvent(file: File): Event {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: {
      items: [{ kind: "file", type: file.type, getAsFile: () => file }],
      files: [file],
      getData: () => "",
    },
  });
  return event;
}

describe("SpecialistAssignmentForm clipboard image paste", () => {
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    pushMock.mockReset();
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:spec-preview");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("IT-CLIP-11 pastes PNG into SpecialistAssignmentForm, submits FormData, and mints a fresh idempotencyKey when staged files change", async () => {
    const submittedKeys: string[] = [];
    const submittedBodies: unknown[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        submittedBodies.push(init?.body);
        if (init?.body instanceof FormData) {
          const payload = JSON.parse(String(init.body.get("payload"))) as {
            idempotencyKey: string;
          };
          submittedKeys.push(payload.idempotencyKey);
        }
        if (submittedKeys.length === 1) {
          return new Response(
            JSON.stringify({ code: "PRECONDITION", details: { reason: "invalid_media" } }),
            { status: 422, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            id: "00000000-0000-4000-8000-000000000099",
            revision: 1,
            owner: { kind: "company", companyId: "00000000-0000-4000-8000-000000000001" },
            objective: "Check screenshot",
            expectedOutcome: "List fixes",
            requester: { kind: "user", id: "user-1", runId: null, attemptId: null },
            responsible: { kind: "agent", id: "agent-1", runId: null, attemptId: null },
            specialistBindingId: "binding-1",
            inputRevision: 1,
            contextRevision: 0,
            status: "queued",
            cancellationPending: false,
            targetIds: [],
            inputRefs: [],
            constraints: [],
            expectedResult: {
              schemaRef: "./schemas/evidence.json",
              schemaVersion: 1,
              sha256: "a".repeat(64),
              required: true,
            },
            verification: [],
            origin: { kind: "manual", interactionId: "i1" },
            destination: { kind: "inbox", userId: "user-1" },
            runIds: [],
            blockers: [],
            acceptedResult: null,
            createdAt: "2026-12-06T12:00:00.000Z",
            updatedAt: "2026-12-06T12:00:00.000Z",
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }),
    );

    await act(async () => {
      root.render(
        createElement(SpecialistAssignmentForm, {
          choices: [
            {
              id: "binding-1",
              name: "UI Reviewer",
              owner: {
                kind: "company",
                companyId: "00000000-0000-4000-8000-000000000001",
              },
              supportsStand: false,
            },
          ],
          targets: [],
        }),
      );
    });

    const trigger = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="listbox"]'),
    )[0]!;
    await act(async () => trigger.click());
    const option = document.querySelector<HTMLElement>(
      '[role="option"][data-key="v:binding-1"]',
    )!;
    await act(async () => option.click());

    const objective = container.querySelector('input[name="objective"]') as HTMLInputElement;
    const outcome = container.querySelector('input[name="outcome"]') as HTMLInputElement;
    const form = container.querySelector("form") as HTMLFormElement;

    await act(async () => {
      objective.value = "Check screenshot";
      outcome.value = "List fixes";
    });

    // Paste PNG anywhere in the form
    const file1 = new File([new Uint8Array([137, 80, 78, 71, 1])], "ui-1.png", {
      type: "image/png",
    });
    await act(async () => {
      form.dispatchEvent(makeClipboardPasteEvent(file1));
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="pasted-image-strip"]')).not.toBeNull();
    });

    // Submit 1 (fails 422) -> FormData sent
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => {
      expect(submittedKeys).toHaveLength(1);
    });
    expect(submittedBodies[0]).toBeInstanceOf(FormData);

    // Paste a second image -> fingerprint changes -> submit 2 mints a fresh idempotencyKey
    const file2 = new File([new Uint8Array([137, 80, 78, 71, 2, 3])], "ui-2.png", {
      type: "image/png",
    });
    await act(async () => {
      form.dispatchEvent(makeClipboardPasteEvent(file2));
    });
    await vi.waitFor(() => {
      expect(
        container.querySelectorAll('[data-testid="pasted-image-item"]'),
      ).toHaveLength(2);
    });
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => {
      expect(submittedKeys).toHaveLength(2);
    });
    expect(submittedKeys[1]).not.toBe(submittedKeys[0]);
    expect(pushMock).toHaveBeenCalledWith(
      "/specialist-assignments/00000000-0000-4000-8000-000000000099",
    );
  });
});
