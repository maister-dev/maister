import { expect, it } from "vitest";

import {
  packageFlowAlias,
  packageSkillAlias,
} from "../../../../runtime/package-names";
import { rewritePackageSkillFile } from "../../../../runtime/package-skill-rewrite";

it("separates both member kinds and escapes full marker segments without changing local IDs", () => {
  expect(packageSkillAlias("core-pg", "database-migrations")).toBe(
    "core-pg-s-database-migrations",
  );
  expect(packageSkillAlias("a-ss-f", "check")).toBe("a-sss-ff-s-check");
  expect(packageFlowAlias("a-s-b", "c")).toBe("a-ss-b-f-c");
  expect(packageSkillAlias("pkg", "x".repeat(57))).toHaveLength(63);
  const parts = [
    "a",
    "f",
    "s",
    "ss",
    "a-s",
    "a-s-b",
    "a-ss-b",
    "a-f-b",
    "b-f-c",
    "b-s-c",
    "a_b",
    "A.b",
    "x".repeat(64),
  ];
  const names = parts.flatMap((owner) =>
    parts.flatMap((local) => [
      packageFlowAlias(owner, local),
      packageSkillAlias(owner, local),
    ]),
  );

  expect(new Set(names).size).toBe(names.length);
  for (const name of names) {
    expect(name).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    expect(name.length).toBeLessThanOrEqual(63);
  }
});

it("projects BMAD and AIF sibling paths and calls only in the selected Markdown instructions", () => {
  const names = new Map([
    ["plan", "dev-s-plan"],
    ["test", "dev-s-test"],
  ]);
  const source = [
    "---",
    "name: 'plan' # pinned",
    "description: Use /test first",
    "allowed-tools: Bash(/test)",
    "---",
    "[check](../test/SKILL.md?mode=1#help) `{skill-root}/../test/knowledge`",
    "`{{skills_dir}}/test/scripts/scan.py` or `../test`",
    "Call /test, $plan or @skill:test. Avoid /testing and /private.",
    "https://dev/test /test/bin [web](/test) @skill:other:test",
    "```",
    "Run /test",
    "```",
    "```sh",
    "cat /test",
    "```",
    "",
  ].join("\r\n");
  const copy = (file: string, text: string) =>
    rewritePackageSkillFile(file, Buffer.from(text), names, "plan").toString();

  expect(copy("SKILL.md", source)).toBe(
    [
      "---",
      "name: dev-s-plan # pinned",
      "description: Use /dev-s-test first",
      "allowed-tools: Bash(/test)",
      "---",
      "[check](../dev-s-test/SKILL.md?mode=1#help) `{skill-root}/../dev-s-test/knowledge`",
      "`{{skills_dir}}/dev-s-test/scripts/scan.py` or `../dev-s-test`",
      "Call /dev-s-test, $dev-s-plan or @skill:dev-s-test. Avoid /testing and /private.",
      "https://dev/test /test/bin [web](/test) @skill:other:test",
      "```",
      "Run /dev-s-test",
      "```",
      "```sh",
      "cat /test",
      "```",
      "",
    ].join("\r\n"),
  );
  expect(
    copy(
      "references/usage.md",
      "[x]: ../../test/help.md\n[local](../test/help.md)",
    ),
  ).toBe("[x]: ../../dev-s-test/help.md\n[local](../test/help.md)");
  expect(copy("scripts/run.sh", source)).toBe(source);
  expect(
    copy(
      "references/tools.md",
      "```bash\npython {{skills_dir}}/test/tool.py /test\n```",
    ),
  ).toBe("```bash\npython {{skills_dir}}/dev-s-test/tool.py /test\n```");
});
