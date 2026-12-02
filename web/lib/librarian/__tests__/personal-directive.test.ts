import { describe, expect, it } from "vitest";

import { isPurePersonalMemoryDirective } from "@/lib/librarian/retrieval";

describe("isPurePersonalMemoryDirective (EN + RU ADR-213 guard)", () => {
  it("recognizes pure English and Russian personal memory directives without workspace subjects", () => {
    expect(
      isPurePersonalMemoryDirective(
        "Remember that I prefer concise Russian summaries",
      ),
    ).toBe(true);
    expect(
      isPurePersonalMemoryDirective(
        "Please remember I work in UTC+3 and prefer bullet lists.",
      ),
    ).toBe(true);
    expect(
      isPurePersonalMemoryDirective("Forget my old timezone preference"),
    ).toBe(true);
    expect(isPurePersonalMemoryDirective("Note that I prefer dark mode")).toBe(
      true,
    );

    expect(
      isPurePersonalMemoryDirective(
        "Запомни, что я предпочитаю краткие ответы на русском",
      ),
    ).toBe(true);
    expect(
      isPurePersonalMemoryDirective("Запомни: я работаю в часовом поясе UTC+3"),
    ).toBe(true);
    expect(
      isPurePersonalMemoryDirective("Забудь про мой старый часовой пояс"),
    ).toBe(true);
    expect(
      isPurePersonalMemoryDirective(
        "Не забудь, что мне нравятся короткие списки",
      ),
    ).toBe(true);
    expect(
      isPurePersonalMemoryDirective(
        "Hey, please remember I prefer concise replies",
      ),
    ).toBe(true);
    expect(
      isPurePersonalMemoryDirective(
        "Привет, пожалуйста, запомни что я люблю чай",
      ),
    ).toBe(true);
    expect(
      isPurePersonalMemoryDirective("Запомни, что я встаю рано утром"),
    ).toBe(true);
    expect(
      isPurePersonalMemoryDirective("Запомни, что раньше я писал на Python"),
    ).toBe(true);
  });

  it("returns false when the directive mentions workspace, project, task, code, or company subjects", () => {
    expect(
      isPurePersonalMemoryDirective(
        "Remember that project alpha uses Postgres 16",
      ),
    ).toBe(false);
    expect(
      isPurePersonalMemoryDirective(
        "Запомни, что проект альфа использует Postgres 16",
      ),
    ).toBe(false);
    expect(
      isPurePersonalMemoryDirective(
        "Remember MAI-123 needs a migration review",
      ),
    ).toBe(false);
    expect(
      isPurePersonalMemoryDirective(
        "Remember to check web/lib/brain/recall.ts",
      ),
    ).toBe(false);
    expect(
      isPurePersonalMemoryDirective(
        "Запомни, что в компании используется systemd для стендов",
      ),
    ).toBe(false);
    expect(
      isPurePersonalMemoryDirective(
        "Remember our deployment runbook in company knowledge",
      ),
    ).toBe(false);
    expect(
      isPurePersonalMemoryDirective(
        "Запомни, что последний ран упал с ошибкой",
      ),
    ).toBe(false);
    expect(
      isPurePersonalMemoryDirective("Запомни, что для рана 42 нужен рестарт"),
    ).toBe(false);
    expect(
      isPurePersonalMemoryDirective("Запомни, что все раны в проекте упали"),
    ).toBe(false);
  });

  it("returns false when LibrarianSubject carries a project, task, or run scope, even for personal phrasing", () => {
    expect(
      isPurePersonalMemoryDirective(
        "Remember that I prefer concise Russian summaries",
        { projectSlug: "alpha" },
      ),
    ).toBe(false);
    expect(
      isPurePersonalMemoryDirective(
        "Запомни, что я предпочитаю краткие ответы",
        { taskIds: ["task-1"] },
      ),
    ).toBe(false);
    expect(
      isPurePersonalMemoryDirective("Remember that I prefer bullet points", {
        runId: "run-1",
      }),
    ).toBe(false);

    expect(
      isPurePersonalMemoryDirective(
        "Remember that I prefer concise Russian summaries",
        { includeWorkspaceKnowledge: false },
      ),
    ).toBe(true);
  });

  it("returns false for empty text and ordinary workspace or general questions", () => {
    expect(isPurePersonalMemoryDirective("")).toBe(false);
    expect(isPurePersonalMemoryDirective("   ")).toBe(false);
    expect(
      isPurePersonalMemoryDirective(
        "How do we run migrations in project alpha?",
      ),
    ).toBe(false);
    expect(
      isPurePersonalMemoryDirective("Как перезапустить сервис на стенде?"),
    ).toBe(false);
  });
});
