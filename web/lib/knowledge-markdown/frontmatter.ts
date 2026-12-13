import { isAlias, isMap, isScalar, isSeq, parseDocument, visit } from "yaml";

import { readWikilink } from "./links";
import { knowledgeLookupKey, normalizeKnowledgeTag } from "./paths";

import { MaisterError } from "@/lib/errors-core";

const RELATION_KEYS = ["depends_on", "related_to"] as const;
const METADATA_KEYS = ["tags", "aliases", ...RELATION_KEYS] as const;
const MAX_YAML_BYTES = 16000;
const MAX_RELATIONS_PER_PROPERTY = 64;
const OPENING = /^---(\r?\n)/;
const CLOSING = /^---[ \t]*(?:\r?\n|$)/m;

type RelationProperty = (typeof RELATION_KEYS)[number];
type MetadataKey = (typeof METADATA_KEYS)[number];
export type KnowledgeMetadataPatch = Readonly<
  Partial<Record<MetadataKey, readonly string[]>>
>;
export type KnowledgeRelation = Readonly<{
  property: RelationProperty;
  target: string;
  label: string | null;
}>;

type FrontmatterBlock = Readonly<{
  source: string;
  yaml: string;
  body: string;
  start: number;
  end: number;
  newline: string;
  bodyOffset: number;
  doc: ReturnType<typeof parseDocument>;
}>;

function invalidFrontmatter(): MaisterError {
  return new MaisterError("CONFIG", "Invalid knowledge frontmatter");
}

function parseFrontmatterYaml(yaml: string): ReturnType<typeof parseDocument> {
  if (new TextEncoder().encode(yaml).length > MAX_YAML_BYTES)
    throw invalidFrontmatter();
  const doc = parseDocument(yaml, {
    version: "1.2",
    uniqueKeys: true,
    merge: false,
  });

  if (
    doc.errors.length ||
    doc.warnings.length ||
    (doc.contents !== null && !isMap(doc.contents))
  ) {
    throw invalidFrontmatter();
  }
  visit(doc, {
    Node(_, node) {
      if (
        isAlias(node) ||
        ("anchor" in node && node.anchor) ||
        ("tag" in node && node.tag)
      )
        throw invalidFrontmatter();
    },
  });

  return doc;
}

export function splitFrontmatter(source: string): FrontmatterBlock {
  const opening = OPENING.exec(source);
  const start = opening?.[0].length ?? 0;
  const closing = opening ? CLOSING.exec(source.slice(start)) : null;

  if (!opening || !closing) {
    return {
      source,
      yaml: "",
      body: source,
      start: 0,
      end: 0,
      bodyOffset: 0,
      newline: source.includes("\r\n") ? "\r\n" : "\n",
      doc: parseFrontmatterYaml(""),
    };
  }
  const end = start + closing.index;
  const bodyOffset = end + closing[0].length;
  const yaml = source.slice(start, end);

  return {
    source,
    yaml,
    start,
    end,
    bodyOffset,
    newline: opening[1]!,
    body: source.slice(bodyOffset),
    doc: parseFrontmatterYaml(yaml),
  };
}

function isNamedRelation(key: MetadataKey): key is RelationProperty {
  return key === "depends_on" || key === "related_to";
}

function parseRelation(value: string) {
  const match = /^\[\[([^\[\]]+)\]\]$/.exec(value);

  if (!match) throw invalidFrontmatter();
  const parsed = readWikilink(match[1]!);

  if (!parsed) throw invalidFrontmatter();

  return parsed;
}

function normalizeMetadata(
  key: MetadataKey,
  values: readonly string[],
): string[] {
  const countLimit =
    key === "tags" ? 10 : key === "aliases" ? 20 : MAX_RELATIONS_PER_PROPERTY;
  const charLimit = key === "tags" ? 64 : key === "aliases" ? 256 : 516;
  const normalized = new Map<string, string>();

  if (values.length > countLimit) throw invalidFrontmatter();

  for (const value of values) {
    const spelling =
      key === "tags"
        ? normalizeKnowledgeTag(value)
        : value.trim().normalize("NFC");

    if (
      !spelling ||
      spelling.length > charLimit ||
      /[\p{Cc}\p{Cs}]/u.test(spelling)
    )
      throw invalidFrontmatter();

    if (isNamedRelation(key)) parseRelation(spelling);
    else if (/[\[\]]/.test(spelling)) throw invalidFrontmatter();

    const lookup =
      isNamedRelation(key) || key === "tags"
        ? spelling
        : knowledgeLookupKey(spelling);

    if (!normalized.has(lookup)) normalized.set(lookup, spelling);
  }

  return [...normalized.values()];
}

function metadataList(
  doc: FrontmatterBlock["doc"],
  key: MetadataKey,
): string[] {
  const node = doc.get(key, true);

  if (node === undefined) return [];
  if (!isSeq(node)) throw invalidFrontmatter();
  const values = node.items.map((entry) => {
    if (!isScalar(entry) || typeof entry.value !== "string")
      throw invalidFrontmatter();

    return entry.value;
  });

  return normalizeMetadata(key, values);
}

export function readKnowledgeMetadata(block: FrontmatterBlock): {
  tags: readonly string[];
  aliases: readonly string[];
  relations: readonly KnowledgeRelation[];
} {
  return {
    tags: metadataList(block.doc, "tags"),
    aliases: metadataList(block.doc, "aliases"),
    relations: RELATION_KEYS.flatMap((property) =>
      metadataList(block.doc, property).map((value) => ({
        property,
        ...parseRelation(value),
      })),
    ),
  };
}

type Edit = Readonly<{ start: number; end: number; text: string }>;

function addMetadataEdit(
  block: FrontmatterBlock,
  edits: Edit[],
  key: MetadataKey,
  values: readonly string[],
): boolean {
  const next = normalizeMetadata(key, values);
  const previous = metadataList(block.doc, key);

  if (
    previous.length === next.length &&
    previous.every((value, index) => value === next[index])
  )
    return false;

  const node = block.doc.get(key, true);

  if (node === undefined) return true;
  if (!isSeq(node) || !node.range) throw invalidFrontmatter();

  const [start, end] = node.range;
  const suffix = block.yaml.slice(start, end).endsWith(block.newline)
    ? block.newline
    : "";
  const comments = node.items.flatMap((entry) =>
    isScalar(entry)
      ? [entry.commentBefore, entry.comment].filter((value) => value != null)
      : [],
  );
  const retained = comments
    .flatMap((comment) => comment.split("\n"))
    .map((comment) => "# " + comment.trimStart())
    .join(block.newline);
  const preserved =
    retained === "" ? "" : block.newline + retained + block.newline;

  edits.push({
    start,
    end,
    text: JSON.stringify(next) + preserved + (preserved ? "" : suffix),
  });

  return false;
}

function appendMetadata(
  block: FrontmatterBlock,
  entries: readonly string[],
): Edit | null {
  if (entries.length === 0) return null;
  const root = block.doc.contents;

  if (isMap(root) && root.flow && root.range) {
    const offset = root.range[1] - 1;

    return {
      start: offset,
      end: offset,
      text: (root.items.length ? ", " : "") + entries.join(", "),
    };
  }
  const text = entries.join(block.newline) + block.newline;

  return { start: block.yaml.length, end: block.yaml.length, text };
}

export function updateKnowledgeMetadata(
  source: string,
  patch: KnowledgeMetadataPatch,
): string {
  const block = splitFrontmatter(source);
  const edits: Edit[] = [];
  const additions: string[] = [];

  for (const key of METADATA_KEYS) {
    const values = patch[key];

    if (values && addMetadataEdit(block, edits, key, values)) {
      additions.push(
        key + ": " + JSON.stringify(normalizeMetadata(key, values)),
      );
    }
  }
  const appended = appendMetadata(block, additions);

  if (appended) edits.push(appended);
  if (edits.length === 0) return source;

  let updated = block.yaml;

  for (const edit of edits.toSorted(
    (left, right) => right.start - left.start,
  )) {
    updated =
      updated.slice(0, edit.start) + edit.text + updated.slice(edit.end);
  }
  parseFrontmatterYaml(updated);
  if (block.start === 0) {
    return "---" + block.newline + updated + "---" + block.newline + source;
  }

  return source.slice(0, block.start) + updated + source.slice(block.end);
}
