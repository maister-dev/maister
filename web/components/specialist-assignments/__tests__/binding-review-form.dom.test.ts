// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { BindingReviewForm } from "@/components/specialist-assignments/binding-review-form";

const createBinding = vi.hoisted(() =>
  vi.fn(async (_request: unknown) => ({ ok: true })),
);

vi.mock("@/app/(app)/settings/specialists/actions", () => ({
  createSpecialistBinding: createBinding,
}));
vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("serializes checked installation scopes without disabled memory scopes", async () => {
  const host = document.createElement("div");

  document.body.append(host);
  const root = createRoot(host);

  function checkbox(label: string): HTMLInputElement {
    return Array.from(
      host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
    ).find((input) =>
      Array.from(input.labels ?? []).some(
        (node) => node.textContent?.trim() === label,
      ),
    )!;
  }

  try {
    await act(async () =>
      root.render(
        createElement(BindingReviewForm, {
          companyId: "company-fixture",
          bindingKind: "specialist",
          example: { name: "Fixture Specialist" },
          canGrantInstallation: true,
        }),
      ),
    );
    const agent = host.querySelector<HTMLInputElement>(
      'input[name="agentId"]',
    )!;
    const form = host.querySelector("form")!;
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!;

    act(() => {
      setter.call(agent, "fixture-agent");
      agent.dispatchEvent(new Event("input", { bubbles: true }));
      checkbox("installationGrant").click();
    });
    expect(new FormData(form).getAll("installationScope")).toEqual([
      "projects:read",
    ]);
    expect(checkbox("agent_memory:read").disabled).toBe(true);
    await act(async () => checkbox("installationMemory").click());
    await act(async () => checkbox("agent_memory:read").click());
    await act(async () =>
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      ),
    );

    expect(createBinding).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "fixture-agent",
        binding: expect.objectContaining({
          name: "Fixture Specialist",
          owner: { kind: "company", companyId: "company-fixture" },
          installationGrant: {
            reach: "active_projects",
            schemaVersion: 1,
            memoryEnabled: true,
            scopes: ["projects:read", "agent_memory:read"],
          },
        }),
      }),
    );
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
