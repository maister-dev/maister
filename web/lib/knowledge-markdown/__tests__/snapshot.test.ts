import { expect, it } from "vitest";

import { parsePortablePage, serializePortablePage } from "../snapshot";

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
