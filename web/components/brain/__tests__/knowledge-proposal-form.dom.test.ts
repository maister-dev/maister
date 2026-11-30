// @vitest-environment jsdom

import type { KnowledgeOwnerChoice } from "@/lib/brain/knowledge-owner-selection";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { AgentMemoryPromotion } from "@/components/agents/agent-memory-promotion";
import { CompanyGrantForm } from "@/components/brain/company-grant-form";
import { KnowledgeProposalForm } from "@/components/brain/knowledge-proposal-form";

vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock("@/components/feedback/feedback-provider", () => ({
  useFeedback: () => ({ error: vi.fn(), success: vi.fn() }),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const request = vi.fn(async (_url: string, _init?: RequestInit) =>
  Response.json({ code: "CONFLICT" }, { status: 409 }),
);

beforeEach(() => {
  request.mockClear();
  vi.stubGlobal("fetch", request);
});

afterEach(() => vi.unstubAllGlobals());

function submit(host: HTMLElement): Promise<void> {
  return act(async () => {
    host
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

function expectFieldError(field: HTMLElement, message: string): void {
  const errors = (field.getAttribute("aria-describedby") ?? "")
    .split(/\s+/u)
    .map((id) => document.getElementById(id)?.textContent);

  expect(errors).toContain(message);
}

async function choose(field: HTMLButtonElement, value: string): Promise<void> {
  await act(async () => field.click());
  const item = document.querySelector<HTMLElement>(
    `[role="option"][data-key="v:${value}"]`,
  )!;

  await act(async () => item.click());
}

const owner: KnowledgeOwnerChoice = {
  value: "c:fixture-company",
  owner: { kind: "company", companyId: "fixture-company" },
  projectName: null,
};

function change(
  input: HTMLInputElement | HTMLTextAreaElement,
  value: string,
): void {
  const prototype =
    input instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;

  act(() => {
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(
      input,
      value,
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("links the missing-owner error and submits the chosen owner with existing proposal fields", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);

  document.body.append(host);
  try {
    await act(async () =>
      root.render(createElement(KnowledgeProposalForm, { owners: [owner] })),
    );
    await submit(host);

    expect(request).not.toHaveBeenCalled();
    const field = host.querySelector<HTMLButtonElement>(
      'button[aria-label="owner"][aria-haspopup="listbox"]',
    );

    expectFieldError(field!, "chooseOwner");
    await choose(field!, "c:fixture-company");
    const fields = new FormData(host.querySelector("form")!);

    expect(fields.getAll("owner")).toEqual(["c:fixture-company"]);
    change(
      host.querySelector<HTMLInputElement>('input[name="title"]')!,
      "Release evidence",
    );
    change(
      host.querySelector<HTMLTextAreaElement>('textarea[name="assertion"]')!,
      "The release needs a reviewed checklist.",
    );
    change(
      host.querySelector<HTMLTextAreaElement>(
        'textarea[name="missingReason"]',
      )!,
      "No checklist is available yet.",
    );
    await submit(host);
    expect(request).toHaveBeenCalledOnce();
    const [url, options] = request.mock.calls[0]!;

    expect(url).toBe("/api/knowledge/proposals");
    expect(JSON.parse(String(options?.body)).content).toMatchObject({
      change: "add",
      owner: owner.owner,
      title: "Release evidence",
      assertion: "The release needs a reviewed checklist.",
      kind: "assertion",
      basis: "inferred",
    });
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it("requires an available grant principal and preserves the submitted grant", async () => {
  const host = document.createElement("div");

  document.body.append(host);
  const root = createRoot(host);

  try {
    await act(async () =>
      root.render(
        createElement(CompanyGrantForm, {
          principals: [
            {
              kind: "user",
              value: "user:fixture-user",
              id: "fixture-user",
              label: "Fixture User",
            },
          ],
        }),
      ),
    );
    await submit(host);
    expect(request).not.toHaveBeenCalled();

    const field = host.querySelector<HTMLButtonElement>(
      'button[aria-label="principal"][aria-haspopup="listbox"]',
    )!;

    expectFieldError(field, "choosePrincipal");
    await choose(field, "user:fixture-user");

    const group = Array.from(
      host.querySelectorAll<HTMLElement>('[data-slot="checkbox"]'),
    ).find(
      (control) => control.textContent?.trim() === "action.knowledge:read",
    );
    const checkbox = group?.querySelector<HTMLInputElement>(
      'input[type="checkbox"]',
    );

    expect(checkbox).toBeDefined();
    await act(async () => checkbox!.click());
    expect(checkbox?.checked).toBe(true);
    await submit(host);

    expect(request).toHaveBeenCalledOnce();
    const [url, options] = request.mock.calls[0]!;

    expect(url).toBe("/api/company/grants");
    expect(JSON.parse(String(options?.body))).toMatchObject({
      principalId: "fixture-user",
      principalKind: "user",
      actions: ["knowledge:read"],
    });
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("requires a current promotion target and submits the original note witness", async () => {
  const host = document.createElement("div");

  document.body.append(host);
  const root = createRoot(host);
  const note = {
    kind: "note",
    noteId: "note-1",
    revisionId: "revision-1",
    path: "/memories/fixture.md",
    hash: "fixture-hash",
    content: "A retained note",
    nextCursor: null,
  } as const;

  try {
    await act(async () =>
      root.render(
        createElement(AgentMemoryPromotion, {
          api: "/api/memory-fixture",
          note,
          targets: [
            {
              kind: "knowledge",
              ownerKind: "company",
              ownerId: "fixture-company",
              label: "Fixture Company",
            },
          ],
        }),
      ),
    );
    await act(async () => host.querySelector("button")!.click());
    await submit(host);

    expect(request).not.toHaveBeenCalled();
    const field = host.querySelector<HTMLButtonElement>(
      'button[aria-haspopup="listbox"]',
    )!;

    expectFieldError(field, "choosePromotionTarget");
    await choose(field, "knowledge:company:fixture-company");
    await submit(host);

    expect(request).toHaveBeenCalledOnce();
    const [url, options] = request.mock.calls[0]!;

    expect(url).toBe("/api/memory-fixture/promote");
    expect(JSON.parse(String(options?.body))).toMatchObject({
      path: note.path,
      ifRevisionId: note.revisionId,
      ifHash: note.hash,
      target: {
        kind: "knowledge",
        ownerKind: "company",
        ownerId: "fixture-company",
      },
    });
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
