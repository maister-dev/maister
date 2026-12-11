import { describe, expect, it } from "vitest";

import {
  normalizeKnowledgePath,
  parseKnowledgeMarkdown,
  updateKnowledgeMetadata,
} from "../codec";
import { authoredPageFields } from "../page-fields";

describe("Knowledge Markdown codec", () => {
  it("uses a stable NFC key and rejects unsafe paths before normalization", () => {
    expect(normalizeKnowledgePath("Delivery/Cafe\u0301")).toEqual({
      path: "Delivery/Café",
      key: "delivery/café",
    });
    for (const unsafe of [
      "/Note",
      "Folder//Note",
      "Folder/../Note",
      "Folder/./Note",
      "Folder\\Note",
      "Folder/%2fNote",
      "Folder/ Note",
      "Folder/.git/config",
      "C:Note",
      "Folder/Note.",
      "Folder/\u0000Note",
      "Folder/" + "名".repeat(200),
      "İ".repeat(180),
    ]) {
      expect(() => normalizeKnowledgePath(unsafe)).toThrow(
        "Invalid knowledge path",
      );
    }
  });

  it("binds wikilinks in GFM table cells while excluding code spans", () => {
    const source = [
      "| [[Policy]] | Notes |",
      "| --- | --- |",
      "| See [[Delivery/Rule]] | `[[Ignored]]` |",
    ].join("\n");

    const { links } = parseKnowledgeMarkdown(source);

    expect(
      links.map(({ target, context, start, end }) => ({
        target,
        context,
        source: source.slice(start, end),
      })),
    ).toEqual([
      { target: "Policy", context: "[[Policy]]", source: "[[Policy]]" },
      {
        target: "Delivery/Rule",
        context: "See [[Delivery/Rule]]",
        source: "[[Delivery/Rule]]",
      },
    ]);
  });

  it("retains repeated links and their exact context while skipping Markdown code", () => {
    const frontmatter = [
      "---",
      "tags: [Workflow, ' # #WORKFLOW ', task-status]",
      'aliases: ["Task state labels", "Статусы задач"]',
      'depends_on: ["[[Delivery/Review policy]]"]',
      "---",
      "",
    ].join("\n");
    const body = [
      "# Task-status presentation",
      "",
      "Use [[Delivery/Glossary|the section glossary]].",
      "Then see [[Delivery/Glossary]]. [Read](../Review.md#scope)",
      "",
      "> Ignore `[[Inline]]`.",
      "> ~~~md",
      "> [[Fenced]]",
      "> ~~~",
      "",
      "    [[Indented]]",
      "",
      "\\[[Escaped]] and [an image target](https://example.test).",
    ].join("\n");
    const source = frontmatter + body;
    const result = parseKnowledgeMarkdown(source);

    expect(result.tags).toEqual(["workflow", "task-status"]);
    expect(result.aliases).toEqual(["Task state labels", "Статусы задач"]);
    expect(result.relations).toEqual([
      { property: "depends_on", target: "Delivery/Review policy", label: null },
    ]);
    expect(result.body).toBe(body);
    expect(
      result.links.map(({ target, start, end, label }) => ({
        target,
        raw: source.slice(start, end),
        label,
      })),
    ).toEqual([
      {
        target: "Delivery/Glossary",
        raw: "[[Delivery/Glossary|the section glossary]]",
        label: "the section glossary",
      },
      {
        target: "Delivery/Glossary",
        raw: "[[Delivery/Glossary]]",
        label: null,
      },
      {
        target: "../Review.md#scope",
        raw: "../Review.md#scope",
        label: "Read",
      },
    ]);
    expect(result.links[1]?.context).toBe(
      "Use [[Delivery/Glossary|the section glossary]].\nThen see [[Delivery/Glossary]]. [Read](../Review.md#scope)",
    );
  });

  it("only changes owned metadata and preserves unrelated YAML, comments and Markdown bytes", () => {
    const source = [
      "---",
      "# Comment for the document",
      "tags: [Old] # Keep this comment",
      "aliases:",
      "  - First",
      "  - Second",
      "custom: { owner: 'QA', enabled: true }  # Existing integration",
      "---",
      "Line with hard break  ",
      "",
      "  trailing space  ",
      "",
    ].join("\r\n");
    const updated = updateKnowledgeMetadata(source, {
      tags: ["Review", "#review"],
      aliases: ["Ревью"],
      related_to: ["[[Delivery/Glossary]]"],
    });

    expect(updated).toContain("# Comment for the document\r\n");
    expect(updated).toContain(" # Keep this comment\r\n");
    expect(updated).toContain(
      "custom: { owner: 'QA', enabled: true }  # Existing integration\r\n",
    );
    expect(parseKnowledgeMarkdown(updated)).toMatchObject({
      tags: ["review"],
      aliases: ["Ревью"],
      relations: [
        { property: "related_to", target: "Delivery/Glossary", label: null },
      ],
      body: "Line with hard break  \r\n\r\n  trailing space  \r\n",
    });
    expect(updateKnowledgeMetadata(updated, { tags: ["review"] })).toBe(
      updated,
    );
    expect(() =>
      parseKnowledgeMarkdown("---\ntags: [true]\n---\nBody"),
    ).toThrow("Invalid knowledge frontmatter");
  });
});

it("applies only newly authored metadata when retained chips differ from the old YAML", () => {
  const initial = "tags: [old]\naliases: [First]\ncustom: keep\n";
  const previous = {
    content: "---\n" + initial + "---\nBody",
    tags: ["current"],
    aliases: ["First"],
    frontmatter: initial,
  };
  const changed = authoredPageFields(
    { content: previous.content.replace("[First]", "[Second]") },
    previous,
  );

  expect(changed.tags).toBeUndefined();
  expect(changed.aliases).toEqual(["Second"]);
  expect(changed.frontmatter).toContain('tags: ["current"]');
  expect(changed.frontmatter).toContain("custom: keep");
  expect(
    authoredPageFields({ frontmatter: "aliases: []" }, previous),
  ).toMatchObject({ aliases: [], tags: undefined });
  for (const invalid of [
    JSON.stringify(Array.from({ length: 11 }, (_, i) => String(i))),
    JSON.stringify(["a".repeat(65)]),
    JSON.stringify(["a[bracket]"]),
  ]) {
    expect(() =>
      authoredPageFields({ content: "---\ntags: " + invalid + "\n---\nBody" }),
    ).toThrow("Invalid knowledge frontmatter");
  }
});
