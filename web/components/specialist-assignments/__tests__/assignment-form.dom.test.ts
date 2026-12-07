// @vitest-environment jsdom

import type { ReactElement } from "react";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { SpecialistAssignmentForm } from "@/components/specialist-assignments/assignment-form";
import { StandInspectionScheduleForm } from "@/components/specialist-assignments/stand-inspection-schedule-form";

const schedule = vi.hoisted(() =>
  vi.fn(async (_request: unknown) => ({ ok: true })),
);

vi.mock("@/app/(app)/settings/specialists/actions", () => ({
  createStandInspectionSchedule: schedule,
}));
vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => (key: string) => key,
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

async function submit(host: HTMLElement): Promise<void> {
  await act(async () =>
    host
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
  );
}

async function choose(
  host: HTMLElement,
  label: string,
  value: string,
): Promise<void> {
  const trigger = Array.from(
    host.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="listbox"]'),
  ).find((button) =>
    (button.getAttribute("aria-labelledby") ?? "")
      .split(" ")
      .some((id) => document.getElementById(id)?.textContent === label),
  )!;

  await act(async () => trigger.click());
  const option = document.querySelector<HTMLElement>(
    `[role="option"][data-key="v:${value}"]`,
  )!;

  await act(async () => option.click());
}

async function withForm(
  element: ReactElement,
  verify: (host: HTMLElement) => Promise<void>,
): Promise<void> {
  const host = document.createElement("div");

  document.body.append(host);
  const root = createRoot(host);

  try {
    await act(async () => root.render(element));
    await verify(host);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
}

it("submits the selected specialist and target using the existing assignment payload", async () => {
  const owner = { kind: "company", companyId: "company-fixture" } as const;
  const fetchRequest = vi.fn(async (_url: string, _request: RequestInit) =>
    Response.json({ code: "CONFLICT" }, { status: 409 }),
  );

  vi.stubGlobal("fetch", fetchRequest);
  try {
    await withForm(
      createElement(SpecialistAssignmentForm, {
        choices: [
          { id: "specialist-1", name: "Inspect", owner, supportsStand: true },
        ],
        targets: [{ id: "stand-1", componentIds: ["api"] }],
      }),
      async (host) => {
        await submit(host);
        expect(fetchRequest).not.toHaveBeenCalled();
        await choose(host, "specialist", "specialist-1");
        await choose(host, "target", "stand-1/api");
        await submit(host);
        const [url, request] = fetchRequest.mock.calls[0]!;

        expect(url).toBe("/api/specialist-assignments");
        expect(JSON.parse(String(request.body))).toMatchObject({
          owner,
          specialistBindingId: "specialist-1",
          targetIds: ["stand-1"],
          input: "Component ID: api",
        });
      },
    );
  } finally {
    vi.unstubAllGlobals();
  }
});

it("announces both absent schedule choices and sends no action", async () => {
  schedule.mockClear();
  await withForm(
    createElement(StandInspectionScheduleForm, {
      companyId: "company-fixture",
      inspectors: [],
      components: [],
    }),
    async (host) => {
      await submit(host);
      expect(schedule).not.toHaveBeenCalled();
      const messages = Array.from(
        host.querySelectorAll<HTMLButtonElement>(
          'button[aria-haspopup="listbox"]',
        ),
      )
        .flatMap((button) =>
          (button.getAttribute("aria-describedby") ?? "").split(" "),
        )
        .map((id) => document.getElementById(id)?.textContent);

      expect(messages).toContain("selectSpecialist");
      expect(messages).toContain("selectInspectionComponent");
    },
  );
});

it("UT-UIB-21 defaults to the first schedule entries and submits a second exact inspector and component", async () => {
  schedule.mockClear();
  const first = {
    targetId: "ae7846b9-2a8c-4a72-a55b-29456c61f174",
    componentId: "api",
  };
  const second = {
    targetId: "ce529176-6491-4e58-8a1f-930784691eb4",
    componentId: "worker",
  };

  await withForm(
    createElement(StandInspectionScheduleForm, {
      companyId: "company-fixture",
      inspectors: [
        { id: "first", name: "First" },
        { id: "second", name: "Second" },
      ],
      components: [first, second],
    }),
    async (host) => {
      const defaults = new FormData(host.querySelector("form")!);

      expect(defaults.getAll("inspector")).toEqual(["first"]);
      expect(defaults.getAll("component")).toEqual([
        `${first.targetId}/${first.componentId}`,
      ]);
      await choose(host, "specialist", "second");
      await choose(host, "target", `${second.targetId}/${second.componentId}`);
      await submit(host);
      expect(schedule).toHaveBeenCalledWith(
        expect.objectContaining({
          owner: { kind: "company", companyId: "company-fixture" },
          specialistBindingId: "second",
          standInspection: second,
          timezone: "UTC",
        }),
      );
    },
  );
});
