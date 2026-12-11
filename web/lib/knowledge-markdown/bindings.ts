import { posix } from "node:path";

import { knowledgeLookupKey, parseKnowledgeMarkdown } from "./codec";

export type BoundToken = Readonly<{
  kind: "mention" | "relation";
  target: string;
  start: number | null;
  end: number | null;
  property: "depends_on" | "related_to" | null;
  syntax: "markdown" | "wikilink";
}>;

type RecordSnapshot = Readonly<{
  assertion: string;
  frontmatter: string | null;
}>;

export function captureKnowledgeLinkTokens(
  snapshot: RecordSnapshot,
): BoundToken[] {
  const page = parseKnowledgeMarkdown(snapshot.assertion);
  const relations = snapshot.frontmatter
    ? parseKnowledgeMarkdown(`---\n${snapshot.frontmatter.trimEnd()}\n---\n`)
        .relations
    : page.relations;

  return [
    ...page.links.map((link): BoundToken => ({
      kind: "mention",
      target: link.target,
      syntax: link.syntax,
      start: link.start,
      end: link.end,
      property: null,
    })),
    ...relations.map((relation): BoundToken => ({
      kind: "relation",
      target: relation.target,
      syntax: "wikilink",
      start: null,
      end: null,
      property: relation.property,
    })),
  ];
}

export function resolveKnowledgePathHint(
  token: BoundToken,
  sourcePath: string | null,
): string | null {
  if (token.syntax === "wikilink")
    return knowledgeLookupKey(token.target.split("#", 1)[0]!);
  const address = token.target.split("#", 1)[0]!;

  if (!address || address.includes("?")) return null;

  let decoded: string;

  try {
    decoded = decodeURIComponent(address);
  } catch {
    return null; // An ordinary URL outside the portable note grammar.
  }

  if (decoded.startsWith("/") || decoded.includes("\\")) return null;
  const joined = posix.join(
    sourcePath ? posix.dirname(sourcePath) : "",
    decoded,
  );

  if (joined.startsWith("../") || !/\.md$/i.test(joined)) return null;

  return knowledgeLookupKey(joined.slice(0, -3));
}
