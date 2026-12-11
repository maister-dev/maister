import { expect, it } from "vitest";

import {
  parsePortablePage,
  restoreSnapshotLinks,
  serializePortablePage,
} from "../snapshot";

it("round-trips Obsidian identity, unrelated YAML and moved links through a ZIP member", () => {
  const body =
    "---\n# keep this\nowner: Team\ntags: [review]\naliases: [Policy]\ndepends_on: ['[[Rule]]']\n---\n# Policy\n\n[Reference](../Rule.md) and [[Rule|the rule]].\n";
  const { markdown: portable } = serializePortablePage({
    id: "stable-page",
    revision: 3,
    path: "Delivery/Policy",
    body,
    links: [
      {
        start: body.indexOf("../Rule.md"),
        property: null,
        token: "../Rule.md",
        targetPath: "Reference/Rule",
      },
      {
        start: body.lastIndexOf("[[Rule"),
        property: null,
        token: "Rule",
        targetPath: "Reference/Rule",
      },
      {
        start: null,
        property: "depends_on",
        token: "Rule",
        targetPath: "Reference/Rule",
      },
    ],
  });

  expect(portable).toContain(
    "[Reference](../Reference/Rule.md) and [[Reference/Rule|the rule]].",
  );
  expect(portable).toContain("[[Reference/Rule]]");
  const imported = parsePortablePage("Delivery/Policy.md", portable);

  expect(imported.identity).toEqual({ id: "stable-page", revision: 3 });
  expect(imported.frontmatter).toContain("# keep this\nowner: Team");
  expect(imported.frontmatter).not.toContain("maister");
  expect(imported.tags).toEqual(["review"]);
  expect(imported.aliases).toEqual(["Policy"]);
});

it("only exports source links supplied by the authorized snapshot", () => {
  const { markdown } = serializePortablePage({
    id: "stable-page",
    revision: 3,
    path: "Topic",
    body: "# Topic\n",
    frontmatter:
      'owner: Team\nmaister_sources: ["https://old.example.test/old"]\n',
    links: [],
    sources: ["/knowledge/current"],
  });

  expect(markdown).toContain('maister_sources: ["/knowledge/current"]');
  expect(markdown).not.toContain("old.example.test");
  expect(parsePortablePage("Topic.md", markdown).frontmatter).toBe(
    "owner: Team\n",
  );
});

it("round-trips unrelated metadata in flow-style frontmatter", () => {
  const frontmatter =
    "# sources of record\n{owner: Team, tags: [review], maister_id: stable-page, maister_revision: 3}";
  const original = `---\n${frontmatter}\n---\n# Policy\n`;
  const imported = parsePortablePage("Policy.md", original);

  expect(imported.identity).toEqual({ id: "stable-page", revision: 3 });
  expect(imported.frontmatter).toContain("owner: Team");
  expect(imported.frontmatter).toContain("# sources of record");
  expect(imported.frontmatter).not.toContain("maister_id");

  const { markdown } = serializePortablePage({
    id: "stable-page",
    revision: 4,
    path: "Policy",
    body: "# Policy\n",
    frontmatter,
    tags: imported.tags,
    links: [],
  });
  const roundTrip = parsePortablePage("Policy.md", markdown);

  expect(roundTrip.identity).toEqual({ id: "stable-page", revision: 4 });
  expect(roundTrip.frontmatter).toContain("owner: Team");
  expect(roundTrip.tags).toEqual(["review"]);
});

it("restores link rewrites in an already separated Markdown body", () => {
  const body = "---\n\nSee [[New/Rule]].\n\n---\n";

  expect(
    restoreSnapshotLinks({ body, frontmatter: "owner: Team\n" }, [
      { field: "wikilink", exported: "[[New/Rule]]", original: "[[Rule]]" },
    ]),
  ).toEqual({
    body: "---\n\nSee [[Rule]].\n\n---\n",
    frontmatter: "owner: Team\n",
  });
});
