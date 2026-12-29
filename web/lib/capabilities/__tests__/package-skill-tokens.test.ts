import { describe, expect, it } from "vitest";

import {
  qualifyOwnedSkillTokens,
  resolvePackageSkillTokens,
} from "@/lib/capabilities/package-skill-tokens";
import { normalizeCapabilityTokens } from "@/lib/capabilities/token-normalizer";
import { renderStrict } from "@/lib/flows/templating";

const skills = [
  { packageName: "dev", slug: "review", alias: "dev-s-review" },
  { packageName: "design", slug: "review", alias: "design-s-review" },
  { packageName: "design", slug: "lint", alias: "design-s-lint" },
];

describe("package skills in authored and user prompts", () => {
  it("binds each author's short references before inserting task text", () => {
    const persona = qualifyOwnedSkillTokens("@skill:review", skills, "design");
    const flow = qualifyOwnedSkillTokens(
      "@skill:review {{ task.prompt }}",
      skills,
      "dev",
    );
    const template = persona + "\n" + flow;
    const render = (prompt: string) =>
      resolvePackageSkillTokens(
        renderStrict(template, { task: { prompt } }),
        skills,
      );
    const rendered = render(
      "@skill:design:review, @skill:lint and @skill:speckit-plan. @agent:reviewer",
    );
    expect(normalizeCapabilityTokens(rendered, "codex").text).toBe(
      "$design-s-review\n$dev-s-review $design-s-review, $design-s-lint and $speckit-plan. reviewer",
    );
    expect(() => render("@skill:review")).toThrow(
      /Ambiguous.*@skill:dev:review.*@skill:design:review/,
    );
    expect(() => render("@skill:hidden:review")).toThrow(
      /hidden:review.*unavailable/,
    );
  });

  it("checks the session selection before using an explicit owner", () => {
    expect(resolvePackageSkillTokens("@skill:review", skills, "dev")).toBe(
      "@skill:dev-s-review",
    );
    expect(() => resolvePackageSkillTokens("@skill:dev:review", [])).toThrow(
      /unavailable/,
    );
  });

  it("keeps a native import selectable alongside packages sharing its name", () => {
    const selection = [
      ...skills,
      { packageName: "import:project", slug: "review" },
    ];

    expect(resolvePackageSkillTokens("@skill:review", selection)).toBe(
      "@skill:review",
    );
    expect(resolvePackageSkillTokens("@skill:review", selection, "dev")).toBe(
      "@skill:dev-s-review",
    );
    expect(resolvePackageSkillTokens("@skill:design:review", selection)).toBe(
      "@skill:design-s-review",
    );
  });
});
