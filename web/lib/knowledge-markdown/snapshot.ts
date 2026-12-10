import { posix } from "node:path";

import { isMap, isScalar, isSeq } from "yaml";
import { z } from "zod";

import {
  normalizeKnowledgePath,
  parseKnowledgeMarkdown,
  updateKnowledgeMetadata,
} from "./codec";
import { splitFrontmatter } from "./frontmatter";

import { MaisterError } from "@/lib/errors-core";

export const snapshotManifestPath = ".maister-snapshot.json";
const pageId = z.string().min(1).max(128);
const revision = z.number().int().positive().max(2147483647);
const portableProperties = [
  "maister_id",
  "maister_revision",
  "maister_sources",
] as const;

export type PortableLink = Readonly<{
  start: number | null;
  property: "depends_on" | "related_to" | null;
  token: string | null;
  targetPath: string;
}>;

function plainFrontmatter(source: string, remove: readonly string[]): string {
  const block = splitFrontmatter(source);
  const offsets = remove
    .flatMap((key) => {
      if (!block.doc.has(key)) return [];
      const value = block.doc.get(key, true);
      const entry = isMap(block.doc.contents)
        ? block.doc.contents.items.find(
            (pair) => isScalar(pair.key) && pair.key.value === key,
          )
        : undefined;

      if (
        (!isScalar(value) && !isSeq(value)) ||
        !value.range ||
        !isScalar(entry?.key) ||
        !entry.key.range
      )
        throw new MaisterError("CONFIG", "Invalid snapshot identity property");
      const from = block.yaml.lastIndexOf("\n", entry.key.range[0] - 1) + 1;
      const afterValue = value.range[1];
      const end =
        block.yaml[afterValue - 1] === "\n"
          ? afterValue - 1
          : block.yaml.indexOf("\n", afterValue);

      return [{ from, to: end === -1 ? block.yaml.length : end + 1 }];
    })
    .sort((a, b) => b.from - a.from);
  let yaml = block.yaml;

  for (const { from, to } of offsets)
    yaml = yaml.slice(0, from) + yaml.slice(to);

  return yaml;
}

export function serializePortablePage(input: {
  id: string;
  revision: number;
  path: string;
  body: string;
  tags?: readonly string[];
  aliases?: readonly string[];
  frontmatter?: string;
  links: readonly PortableLink[];
  sources?: readonly string[];
}): string {
  const parsed = parseKnowledgeMarkdown(input.body);
  const byOffset = new Map(
    input.links.flatMap((link) =>
      link.start === null ? [] : [[link.start, link.targetPath] as const],
    ),
  );
  const base = input.frontmatter ?? parsed.frontmatter;
  const portableRelations = parseKnowledgeMarkdown(
    base ? `---\n${base}\n---\n` : "",
  ).relations;
  const aliases = input.aliases ?? parsed.aliases;
  const tags = input.tags ?? parsed.tags;
  const edits = Object.fromEntries(
    (["depends_on", "related_to"] as const).map((property) => [
      property,
      portableRelations
        .filter((item) => item.property === property)
        .map((item) => {
          const match = input.links.find(
            (link) => link.property === property && link.token === item.target,
          );

          return `[[${match?.targetPath ?? item.target}${item.label ? `|${item.label}` : ""}]]`;
        }),
    ]),
  );
  const initial = plainFrontmatter(base ? `---\n${base}\n---\n` : "", [
    "maister_id",
    "maister_revision",
  ]);
  let body = parsed.body;
  const offset = input.body.length - body.length;

  for (const link of parsed.links.toReversed()) {
    const target = byOffset.get(link.start);

    if (!target) continue;
    const fragment = link.target.includes("#")
      ? "#" + link.target.slice(link.target.indexOf("#") + 1)
      : "";
    const external = /^https?:\/\//.test(target);
    const label = (link.label ?? link.target).replace(/[\\\[\]]/g, "\\$&");
    const rendered =
      link.syntax === "wikilink"
        ? external
          ? `[${label}](${target}${fragment})`
          : `[[${target}${fragment}${link.label ? `|${link.label}` : ""}]]`
        : external
          ? target + fragment
          : posix
              .relative(posix.dirname(input.path), target + ".md")
              .split("/")
              .map(encodeURIComponent)
              .join("/") + fragment;

    body =
      body.slice(0, link.start - offset) +
      rendered +
      body.slice(link.end - offset);
  }
  const sourceLine = input.sources?.length
    ? `maister_sources: ${JSON.stringify(input.sources)}\n`
    : "";
  const header = `---\nmaister_id: ${JSON.stringify(input.id)}\nmaister_revision: ${input.revision}\n${sourceLine}${initial && !initial.endsWith("\n") ? initial + "\n" : initial}---\n`;

  return updateKnowledgeMetadata(header + body, { tags, aliases, ...edits });
}

export function parsePortablePage(path: string, markdown: string) {
  if (!/\.md$/i.test(path))
    throw new MaisterError("CONFIG", "The selected file is not Markdown");
  const normalized = normalizeKnowledgePath(path.slice(0, -3));
  const frontmatter = splitFrontmatter(markdown);
  const candidateId = frontmatter.doc.get("maister_id");
  const candidateRevision = frontmatter.doc.get("maister_revision");
  const identity =
    candidateId === undefined && candidateRevision === undefined
      ? null
      : {
          id: pageId.parse(candidateId),
          revision: revision.parse(candidateRevision),
        };
  const parsed = parseKnowledgeMarkdown(markdown);
  const yaml = plainFrontmatter(markdown, portableProperties);
  const title =
    parsed.body.match(/^#\s+(.+?)\s*$/m)?.[1] ??
    normalized.path.split("/").at(-1)!;

  return {
    identity,
    path: normalized.path,
    key: normalized.key,
    title: title.slice(0, 256),
    body: parsed.body,
    tags: [...parsed.tags],
    aliases: [...parsed.aliases],
    frontmatter: yaml,
  };
}
