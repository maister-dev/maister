import type { TaskActivityLogRow } from "@/lib/queries/activity";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { TaskActivityLog } from "@/components/board/panels/task-activity-log";

vi.mock("next/navigation", () => ({
  usePathname: () => "/projects/demo",
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }));

const labels = {
  title: "Task log",
  empty: "No task activity yet.",
  invalidTask: "Enter a task number or task key for this project.",
  colWhen: "When",
  colTask: "Task",
  colEvent: "Event",
  colActor: "Actor",
  colDetails: "Details",
  filterActor: "Actor",
  filterEvent: "Event",
  filterTask: "Task",
  filterAny: "any",
  pagePrev: "← prev",
  pageNext: "next →",
  pageLabel: "Page {page}",
  paginationLabel: "Task log pages",
  formerUser: "former user",
  system: "system",
  actorType: { user: "User", agent: "Agent", system: "System" },
  eventKind: {
    relation_added: "relation added",
    run_launched: "run launched",
    statement_accepted: "statement accepted",
  },
};

function row(over: Partial<TaskActivityLogRow> = {}): TaskActivityLogRow {
  return {
    id: "a1",
    keyRef: "MAI-3",
    taskNumber: 3,
    taskTitle: "A task",
    eventKind: "relation_added",
    actor: { type: "user", id: "u1", label: "Alice" },
    payload: { toRef: "MAI-9" },
    createdAt: new Date("2026-06-11T09:00:00Z"),
    ...over,
  };
}

describe("TaskActivityLog (read-only view-table)", () => {
  it("renders rows with KEY-N links, actor labels, payload details, and filters", () => {
    const html = renderToStaticMarkup(
      createElement(TaskActivityLog, {
        slug: "maister",
        rows: [
          row(),
          row({
            id: "a2",
            eventKind: "run_launched",
            payload: { attemptNumber: 2 },
            actor: { type: "system", id: null, label: "system" },
          }),
        ],
        total: 2,
        page: 1,
        pageSize: 50,
        filters: {},
        labels,
      }),
    );

    expect(html).toContain('href="/projects/maister/tasks/3"');
    expect(html).toContain("MAI-3");
    expect(html).toContain("relation added");
    expect(html).toContain("→ MAI-9");
    expect(html).toContain("#2");
    expect(html).toContain("Alice");
    expect(html).toContain("system");
    // The toolbar applies URL filters without native form submission.
    expect(html).toContain('name="actor_type"');
    expect(html).toContain('name="event_kind"');
    expect(html).toContain('name="task"');
    expect(html).not.toContain("<form");
    expect(html).toContain('type="search"');
    // No mutate affordances — view-only table.
    expect(html).not.toContain("delete");
  });

  it("renders pagination links preserving filters", () => {
    const html = renderToStaticMarkup(
      createElement(TaskActivityLog, {
        slug: "maister",
        rows: [row()],
        total: 120,
        page: 2,
        pageSize: 50,
        filters: { eventKind: "statement_accepted" },
        labels,
      }),
    );

    expect(html).toContain('aria-current="page"');
    expect(html).toContain('data-testid="pagination-page-2"');
    expect(html.match(/<input[^>]*name="event_kind"[^>]*>/u)?.[0]).toContain(
      'value="statement_accepted"',
    );
    expect(html).toContain("event_kind=statement_accepted");
    expect(html).toContain("page=3");
  });

  it("renders the empty state", () => {
    const html = renderToStaticMarkup(
      createElement(TaskActivityLog, {
        slug: "maister",
        rows: [],
        total: 0,
        page: 1,
        pageSize: 50,
        filters: {},
        labels,
      }),
    );

    expect(html).toContain("No task activity yet.");
  });
});
