import { posix } from "node:path";

import { markdownLanguage } from "@codemirror/lang-markdown";
import { isMap, isScalar, isSeq } from "yaml";
import { z } from "zod";

import {
  normalizeKnowledgePath,
  parseKnowledgeMarkdown,
  updateKnowledgeMetadata,
} from "./codec";
import { splitFrontmatter } from "./frontmatter";
import { readKnowledgeLinks, readWikilink } from "./links";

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

export const portableRewriteSchema = z.strictObject({
  field: z.enum([
    "wikilink",
    "link",
    "destination",
    "depends_on",
    "related_to",
  ]),
  exported: z.string().min(1).max(4096),
  original: z.string().min(1).max(4096),
});
type PortableRewrite = z.infer<typeof portableRewriteSchema>;
type SeparatedPage = Readonly<{ body: string; frontmatter: string }>;

/** The Markdown parser excludes literal examples in code, comments and escapes. */
export function hasUnsupportedSnapshotEmbed(body: string): boolean {
  let unsupported = false;

  markdownLanguage.parser.parse(body).iterate({
    enter(node) {
      if (unsupported) return false;
      if (node.name !== "Image") return;
      const url = node.node.getChild("URL");

      if (url)
        unsupported = !/^<?https?:\/\//i.test(body.slice(url.from, url.to));
      else
        unsupported =
          body.startsWith("![[", node.from) &&
          body.slice(node.to - 2, node.to) === "]]";

      return false;
    },
  });

  return unsupported;
}

function plainFrontmatter(source: string, remove: readonly string[]): string {
  const block = splitFrontmatter(source);
  const root = block.doc.contents;

  if (isMap(root) && root.flow) {
    // Portable identity lines are block-style properties. Render the flow map
    // as a block before adding them, without deleting a shared physical line.
    for (const key of remove) block.doc.delete(key);
    root.flow = false;

    return block.doc.toString();
  }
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
        (!isScalar(value) && !isSeq(value) && !isMap(value)) ||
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
}): { markdown: string; rewrites: readonly PortableRewrite[] } {
  const parsed = parseKnowledgeMarkdown(input.body);
  const byOffset = new Map(
    input.links.flatMap((link) =>
      link.start === null ? [] : [[link.start, link.targetPath] as const],
    ),
  );
  const base = input.frontmatter ?? parsed.frontmatter;
  const metadata = base
    ? `---\n${base}${base.endsWith("\n") ? "" : "\n"}---\n`
    : "";
  const portableRelations = parseKnowledgeMarkdown(metadata).relations;
  const aliases = input.aliases ?? parsed.aliases;
  const tags = input.tags ?? parsed.tags;
  const relationRewrites: PortableRewrite[] = [];
  const edits = Object.fromEntries(
    (["depends_on", "related_to"] as const).map((property) => [
      property,
      portableRelations
        .filter((item) => item.property === property)
        .map((item) => {
          const match = input.links.find(
            (link) => link.property === property && link.token === item.target,
          );

          const suffix = item.label ? `|${item.label}` : "";
          const original = `[[${item.target}${suffix}]]`;
          const exported = `[[${match?.targetPath ?? item.target}${suffix}]]`;

          if (exported !== original)
            relationRewrites.push({ field: property, exported, original });

          return exported;
        }),
    ]),
  );
  const initial = plainFrontmatter(metadata, portableProperties);
  let body = parsed.body;
  const inlineRewrites: PortableRewrite[] = [];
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
              .map((part) =>
                encodeURIComponent(part)
                  .replaceAll("(", "%28")
                  .replaceAll(")", "%29"),
              )
              .join("/") + fragment;

    const original = input.body.slice(link.start, link.end);

    if (rendered !== original)
      inlineRewrites.push({
        field:
          link.syntax === "wikilink"
            ? external
              ? "link"
              : "wikilink"
            : "destination",
        exported: rendered,
        original,
      });
    body =
      body.slice(0, link.start - offset) +
      rendered +
      body.slice(link.end - offset);
  }
  const sourceLine = input.sources?.length
    ? `maister_sources: ${JSON.stringify(input.sources)}\n`
    : "";
  const header = `---\nmaister_id: ${JSON.stringify(input.id)}\nmaister_revision: ${input.revision}\n${sourceLine}${initial && !initial.endsWith("\n") ? initial + "\n" : initial}---\n`;

  return {
    markdown: updateKnowledgeMetadata(header + body, {
      tags,
      aliases,
      ...edits,
    }),
    rewrites: [...inlineRewrites.reverse(), ...relationRewrites],
  };
}

/** Restore unchanged link text authenticated by the export manifest. */
export function restoreSnapshotLinks(
  page: SeparatedPage,
  rewrites: readonly PortableRewrite[],
): { body: string; frontmatter: string } {
  return restoreReviewedSnapshotLinks(page, rewrites).page;
}

/** An edited link that happens to use an old spelling must resolve afresh. */
export function restoreReviewedSnapshotLinks(
  page: SeparatedPage,
  rewrites: readonly PortableRewrite[],
) {
  const remaining = new Map<string, string[]>();
  const rewrittenOriginals = new Set<string>();

  for (const { field, exported, original } of rewrites) {
    const key = `${field}:${exported}`;
    const originals = remaining.get(key) ?? [];

    originals.push(original);
    remaining.set(key, originals);
    if (field === "depends_on" || field === "related_to") {
      const relation = readWikilink(original.slice(2, -2));

      if (relation) rewrittenOriginals.add(`${field}:${relation.target}`);
    } else {
      const [link] = readKnowledgeLinks(
        field === "destination" ? `[note](${original})` : original,
        0,
      );

      if (link) rewrittenOriginals.add(`mention:${link.target}`);
    }
  }
  const replacements: { from: number; to: number; original: string }[] = [];

  for (const link of readKnowledgeLinks(page.body, 0)) {
    if (link.syntax !== "wikilink") continue;
    const { start, end } = link;
    const original = remaining
      .get(`wikilink:${page.body.slice(start, end)}`)
      ?.shift();

    if (original) replacements.push({ from: start, to: end, original });
  }

  markdownLanguage.parser.parse(page.body).iterate({
    enter(node) {
      if (node.name !== "Link") return;
      const url = node.node.getChild("URL");

      if (!url) return;
      for (const [field, { from, to }] of [
        ["link", node],
        ["destination", url],
      ] as const) {
        const original = remaining
          .get(`${field}:${page.body.slice(from, to)}`)
          ?.shift();

        if (!original) continue;
        replacements.push({ from, to, original });

        return false;
      }
    },
  });
  const restoredOffsets = new Set<number>();
  const ordered = replacements.sort((left, right) => left.from - right.from);
  let shift = 0;

  for (const { from, to, original } of ordered) {
    restoredOffsets.add(from + shift);
    shift += original.length - (to - from);
  }
  let body = page.body;

  for (const { from, to, original } of ordered.toReversed())
    body = body.slice(0, from) + original + body.slice(to);

  const source = `---\n${page.frontmatter.trimEnd()}\n---\n`;
  const relations = parseKnowledgeMarkdown(source).relations;
  const restoredRelations = new Set<string>();
  const metadata = Object.fromEntries(
    (["depends_on", "related_to"] as const).flatMap((property) => {
      const before = relations
        .filter((relation) => relation.property === property)
        .map(({ target, label }) => `[[${target}${label ? `|${label}` : ""}]]`);
      const after = before.map((value, index) => {
        const original = remaining.get(`${property}:${value}`)?.shift();

        if (original) restoredRelations.add(`${property}:${index}`);

        return original ?? value;
      });

      return before.some((value, index) => value !== after[index])
        ? [[property, after]]
        : [];
    }),
  );

  const restored = {
    body,
    frontmatter: Object.keys(metadata).length
      ? parseKnowledgeMarkdown(updateKnowledgeMetadata(source, metadata))
          .frontmatter
      : page.frontmatter,
  };
  const relationIndexes = new Map<string, number>();
  const editedOccurrences = new Set<number>();
  const mentions = readKnowledgeLinks(body, 0);

  for (const [index, { start, target }] of mentions.entries()) {
    if (
      rewrittenOriginals.has(`mention:${target}`) &&
      !restoredOffsets.has(start)
    )
      editedOccurrences.add(index);
  }
  const restoredProperties = parseKnowledgeMarkdown(
    `---\n${restored.frontmatter.trimEnd()}\n---\n`,
  ).relations;

  for (const [index, { property, target }] of restoredProperties.entries()) {
    const position = relationIndexes.get(property) ?? 0;

    relationIndexes.set(property, position + 1);
    if (
      rewrittenOriginals.has(`${property}:${target}`) &&
      !restoredRelations.has(`${property}:${position}`)
    )
      editedOccurrences.add(mentions.length + index);
  }

  return { page: restored, editedOccurrences };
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
