// @vitest-environment jsdom

import type { SchedulerJobRow } from "@/types/scheduler";
import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useLocale: () => "en-US",
  useTranslations: () => (key: string) => key,
}));

import { SchedulerJobEditModal } from "@/components/admin/scheduler-job-edit-modal";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;

afterEach(() => {
  if (root) act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function render(element: React.ReactElement): void {
  const host = document.createElement("div");

  document.body.append(host);
  root = createRoot(host);
  act(() => root.render(element));
}

function action(scope: ParentNode, label: string): HTMLButtonElement {
  const button = [...scope.querySelectorAll("button")].find(
    (element) => element.textContent === label,
  );

  expect(button).toBeDefined();

  return button!;
}

function fill(input: HTMLInputElement, value: string): void {
  const setValue = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )!.set!;

  act(() => {
    setValue.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function openOptions(label: string): Promise<void> {
  const trigger = [
    ...document.querySelectorAll<HTMLButtonElement>(
      'button[aria-haspopup="listbox"]',
    ),
  ].find(
    (node) =>
      node.getAttribute("aria-label") === label ||
      node
        .getAttribute("aria-labelledby")
        ?.split(" ")
        .some((id) => document.getElementById(id)?.textContent === label),
  );

  expect(trigger, `Expected "${label}" select trigger`).toBeDefined();
  await act(async () => trigger!.click());
}

function job(over: Partial<SchedulerJobRow> = {}): SchedulerJobRow {
  return {
    id: "system_sweep.default",
    projectId: null,
    jobKind: "system_sweep",
    target: {},
    cadenceIntervalSeconds: 60,
    nextRunAt: "2026-06-05T10:00:00.000Z",
    lastFiredAt: null,
    disabledAt: null,
    consecutiveFailures: 0,
    maxFailures: 3,
    lastStatus: null,
    lastFinishedAt: null,
    lastErrorCode: null,
    ...over,
  };
}

describe("SchedulerJobEditModal", () => {
  it("offers only admin-creatable job kinds in the create kind select", async () => {
    render(
      createElement(SchedulerJobEditModal, {
        job: null,
        onClose: () => {},
        onSaved: () => {},
      }),
    );

    await openOptions("kindLabel");
    const markup = document.body.innerHTML;

    expect(markup).toContain("kind.system_sweep");
    expect(markup).toContain("kind.command");
    expect(markup).toContain("kind.flow_run");
    expect(markup).toContain("kind.webhook_delivery");
    expect(markup).not.toContain("kind.agent_tick");
    expect(markup).not.toContain("kind.run_schedule");
    expect(markup).not.toContain("kind.domain_event_dispatch");
  });

  it("does not render a raw target JSON textarea", () => {
    render(
      createElement(SchedulerJobEditModal, {
        job: null,
        onClose: () => {},
        onSaved: () => {},
      }),
    );

    const markup = document.body.innerHTML;

    expect(markup).not.toContain("<textarea");
    expect(markup).not.toContain("targetHint.system_sweep");
  });

  it("renders typed command target fields", () => {
    render(
      createElement(SchedulerJobEditModal, {
        job: job({
          id: "ping-1",
          jobKind: "command",
          target: {
            commandKind: "http_ping",
            timeoutMs: 5000,
            url: "https://example.com/healthz",
          },
        }),
        onClose: () => {},
        onSaved: () => {},
      }),
    );

    const markup = document.body.innerHTML;

    expect(markup).toContain("target.commandKindLabel");
    expect(markup).toContain("target.urlLabel");
    expect(markup).toContain("target.timeoutMsLabel");
    expect(markup).not.toContain("<textarea");
  });

  it("renders typed flow-run target fields", () => {
    render(
      createElement(SchedulerJobEditModal, {
        job: job({
          id: "flow-run-1",
          jobKind: "flow_run",
          target: {
            baseBranch: "main",
            runnerId: "codex-default",
            targetBranch: "feature/scheduler",
            taskId: "task-1",
          },
        }),
        onClose: () => {},
        onSaved: () => {},
      }),
    );

    const markup = document.body.innerHTML;

    expect(markup).toContain("target.taskIdLabel");
    expect(markup).toContain("target.runnerIdLabel");
    expect(markup).toContain("target.baseBranchLabel");
    expect(markup).toContain("target.targetBranchLabel");
    expect(markup).not.toContain("<textarea");
  });

  it("hides Delete for a system-managed per-project job", () => {
    render(
      createElement(SchedulerJobEditModal, {
        job: job({ id: "project-scan", jobKind: "repo_delivery_scan" }),
        onClose: vi.fn(),
        onSaved: vi.fn(),
      }),
    );

    expect(
      [...document.querySelectorAll("button")].map(
        (button) => button.textContent,
      ),
    ).not.toContain("delete");
  });

  it("blocks invalid saves and submits the edited form values", async () => {
    const onClose = vi.fn();
    const onSaved = vi.fn();
    const request = vi.fn<typeof fetch>(async (_url, init) =>
      Response.json(init?.method === "PATCH" ? { ok: true } : { runners: [] }),
    );

    vi.stubGlobal("fetch", request);
    await act(async () =>
      render(
        createElement(SchedulerJobEditModal, {
          job: job({ id: "custom-sweep" }),
          onClose,
          onSaved,
        }),
      ),
    );
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const save = action(dialog, "save");
    const input = document.querySelector<HTMLInputElement>(
      'input[type="number"]',
    )!;

    fill(input, "0");

    await act(async () => save.click());
    expect(dialog.querySelector('[role="alert"]')?.textContent).toBe(
      "cadenceInvalid",
    );
    expect(
      request.mock.calls.filter(([, init]) => init?.method === "PATCH"),
    ).toHaveLength(0);

    fill(input, "75");
    await act(async () => save.click());
    expect(request).toHaveBeenLastCalledWith(
      "/api/admin/scheduler-jobs/custom-sweep",
      {
        body: JSON.stringify({
          cadenceIntervalSeconds: 75,
          enabled: true,
          maxFailures: 3,
        }),
        headers: { "content-type": "application/json" },
        method: "PATCH",
      },
    );
    expect(onSaved).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("keeps the Delete trigger mounted, restores focus on cancel and confirms the mutation", async () => {
    const onClose = vi.fn();
    const onSaved = vi.fn();
    const request = vi.fn<typeof fetch>(async (_url, init) =>
      Response.json(init?.method === "DELETE" ? { ok: true } : { runners: [] }),
    );

    vi.stubGlobal("fetch", request);
    await act(async () =>
      render(
        createElement(SchedulerJobEditModal, {
          job: job({ id: "custom-sweep" }),
          onClose,
          onSaved,
        }),
      ),
    );
    const opener = action(document, "delete");

    act(() => opener.focus());
    await act(async () => opener.click());
    const confirm = document.querySelector<HTMLElement>(
      '[data-testid="scheduler-job-delete-confirm"]',
    )!;

    expect(confirm).not.toBeNull();
    expect(opener.isConnected).toBe(true);
    expect(
      request.mock.calls.some(([, init]) => init?.method === "DELETE"),
    ).toBe(false);

    await act(async () => action(confirm, "deleteConfirmNo").click());
    expect(confirm.isConnected).toBe(false);
    await act(async () =>
      vi.waitFor(() => expect(document.activeElement).toBe(opener)),
    );
    await act(async () => opener.click());
    await act(async () =>
      action(
        document.querySelector('[data-testid="scheduler-job-delete-confirm"]')!,
        "deleteConfirmYes",
      ).click(),
    );
    expect(request).toHaveBeenLastCalledWith(
      "/api/admin/scheduler-jobs/custom-sweep",
      { method: "DELETE" },
    );
    expect(onSaved).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("UT-UIB-05 localizes a duplicate scheduler job ID without closing the draft", async () => {
    const onClose = vi.fn();
    const request = vi.fn<typeof fetch>(async () =>
      Response.json(
        {
          code: "CONFLICT",
          message: "scheduler job already exists: repeated",
          details: { reason: "scheduler_job_id_in_use" },
        },
        { status: 409 },
      ),
    );

    vi.stubGlobal("fetch", request);
    render(
      createElement(SchedulerJobEditModal, {
        job: null,
        onClose,
        onSaved: vi.fn(),
      }),
    );
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;

    await act(async () => action(dialog, "save").click());

    expect(request).toHaveBeenCalledOnce();
    expect(dialog.querySelector('[role="alert"]')?.textContent).toBe(
      "schedulerJobIdInUse",
    );
    expect(onClose).not.toHaveBeenCalled();
  });

  it("defaults new non-singleton engine jobs to Cron + Timezone and submits cronExpr/timezone + projectId", async () => {
    const onClose = vi.fn();
    const onSaved = vi.fn();
    const request = vi.fn<typeof fetch>(async () =>
      Response.json({ ok: true, id: "nightly-sweep" }, { status: 201 }),
    );

    vi.stubGlobal("fetch", request);
    render(
      createElement(SchedulerJobEditModal, {
        job: null,
        projects: [{ id: "proj-1", slug: "alpha", name: "Alpha" }],
        initialProjectId: "proj-1",
        onClose,
        onSaved,
      }),
    );

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;

    expect(
      dialog.querySelector('[data-testid="cron-builder-full"]'),
    ).not.toBeNull();
    expect(dialog.querySelector('input[role="combobox"]')).not.toBeNull();
    expect(
      dialog.querySelector('[data-testid="scheduler-job-mode-cron"]'),
    ).not.toBeNull();

    await act(async () => action(dialog, "save").click());

    expect(request).toHaveBeenCalledOnce();
    const [url, init] = request.mock.calls[0]!;

    expect(url).toBe("/api/admin/scheduler-jobs");
    expect(init?.method).toBe("POST");
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;

    expect(body.cronExpr).toBe("0 9 * * 1-5");
    expect(typeof body.timezone).toBe("string");
    expect(body.cadenceIntervalSeconds).toBeUndefined();
    expect(body.projectId).toBe("proj-1");
    expect(onSaved).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("locks seeded singletons to interval-only mode even without forceIntervalMode and shows read-only kind/project on edit", () => {
    render(
      createElement(SchedulerJobEditModal, {
        job: job({ id: "system_sweep.default", jobKind: "system_sweep" }),
        onClose: vi.fn(),
        onSaved: vi.fn(),
      }),
    );

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;

    expect(
      dialog.querySelector('[data-testid="cron-builder-full"]'),
    ).toBeNull();
    expect(
      dialog.querySelector('[data-testid="scheduler-job-mode-cron"]'),
    ).toBeNull();
    expect(dialog.textContent).toContain("kind.system_sweep");
    expect(dialog.textContent).toContain("globalProjectLabel");
    expect(
      [...dialog.querySelectorAll("button")].map(
        (button) => button.textContent,
      ),
    ).not.toContain("delete");
  });

  it("normalizes __global__ initialProjectId to null and supports switching between cron and interval modes", async () => {
    const request = vi.fn<typeof fetch>(async () =>
      Response.json({ ok: true, id: "interval-job" }, { status: 201 }),
    );

    vi.stubGlobal("fetch", request);
    render(
      createElement(SchedulerJobEditModal, {
        job: null,
        projects: [{ id: "proj-1", slug: "alpha", name: "Alpha" }],
        initialProjectId: "__global__",
        onClose: vi.fn(),
        onSaved: vi.fn(),
      }),
    );

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const intervalTab = dialog.querySelector<HTMLButtonElement>(
      '[data-testid="scheduler-job-mode-interval"]',
    )!;

    await act(async () => intervalTab.click());
    expect(
      dialog.querySelector('[data-testid="cron-builder-full"]'),
    ).toBeNull();

    await act(async () => action(dialog, "save").click());

    const [, init] = request.mock.calls[0]!;
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;

    expect(body.cadenceIntervalSeconds).toBe(60);
    expect(body.cronExpr).toBeUndefined();
    expect(body.projectId).toBeUndefined();
  });

  it("validates id format and required target fields at the field level without calling fetch", async () => {
    const request = vi.fn<typeof fetch>();

    vi.stubGlobal("fetch", request);
    render(
      createElement(SchedulerJobEditModal, {
        job: null,
        onClose: vi.fn(),
        onSaved: vi.fn(),
      }),
    );

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const idInput = dialog.querySelector<HTMLInputElement>(
      'input[placeholder="idPlaceholder"]',
    )!;

    fill(idInput, "bad id with space");
    await act(async () => action(dialog, "save").click());

    expect(request).not.toHaveBeenCalled();
    expect(dialog.textContent).toContain("idInvalidFormat");
  });

  it("opens an existing cron-mode job in cron mode and supports switching cron -> interval on PATCH", async () => {
    const request = vi.fn<typeof fetch>(async () =>
      Response.json({ ok: true }),
    );

    vi.stubGlobal("fetch", request);
    render(
      createElement(SchedulerJobEditModal, {
        job: job({
          id: "cron-healthcheck",
          jobKind: "command",
          cadenceIntervalSeconds: null,
          cronExpr: "0 9 * * 1-5",
          timezone: "Europe/Berlin",
          target: { commandKind: "http_ping", url: "https://example.com/ok" },
        }),
        onClose: vi.fn(),
        onSaved: vi.fn(),
      }),
    );

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;

    expect(
      dialog.querySelector('[data-testid="cron-builder-full"]'),
    ).not.toBeNull();

    const intervalTab = dialog.querySelector<HTMLButtonElement>(
      '[data-testid="scheduler-job-mode-interval"]',
    )!;

    await act(async () => intervalTab.click());
    await act(async () => action(dialog, "save").click());

    expect(request).toHaveBeenCalledOnce();
    const [url, init] = request.mock.calls[0]!;

    expect(url).toBe("/api/admin/scheduler-jobs/cron-healthcheck");
    expect(init?.method).toBe("PATCH");
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;

    expect(body.cadenceIntervalSeconds).toBe(60);
    expect(body.cronExpr).toBeUndefined();
    expect(body.timezone).toBeUndefined();
  });
});
