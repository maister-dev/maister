import {
  readKnowledgeMetadata,
  splitFrontmatter,
  updateKnowledgeMetadata,
} from "./frontmatter";
import { knowledgeLookupKey } from "./paths";

type Lists = Readonly<{
  tags?: readonly string[] | null;
  aliases?: readonly string[] | null;
}>;
type Input = Lists & Readonly<{ content?: string; frontmatter?: string }>;
type Previous = Lists &
  Readonly<{ content: string; frontmatter: string | null }>;

function asHeader(yaml: string): string {
  return "---\n" + yaml + (yaml.endsWith("\n") ? "" : "\n") + "---\n";
}

function inlineYaml(content?: string): string | undefined {
  if (!content?.startsWith("---")) return undefined;
  const block = splitFrontmatter(content);

  return block.bodyOffset ? block.yaml : undefined;
}

/** Old revisions can keep the YAML in their authored Markdown instead of the separate field. */
export function pageAuthoringFrontmatter(
  stored?: string | null,
  previous?: string,
  edited?: string,
): string | undefined {
  const before = inlineYaml(previous);
  const after = inlineYaml(edited);

  return after !== undefined && after !== before ? after : (stored ?? before);
}

export function samePageList(
  a?: readonly string[] | null,
  b?: readonly string[] | null,
): boolean {
  return (
    (a?.length ?? 0) === (b?.length ?? 0) &&
    (a ?? []).every((value, i) => value === b?.[i])
  );
}

/** Only authored YAML properties can replace indexed values. An omitted property preserves its value. */
function changedYamlLists(
  yaml: string | undefined,
  original: string | undefined,
  previous?: Lists,
) {
  if (yaml === undefined || yaml === original) return {};
  const block = splitFrontmatter(asHeader(yaml));
  const values = readKnowledgeMetadata(block);
  const old =
    original === undefined ? undefined : splitFrontmatter(asHeader(original));
  const prior = old && readKnowledgeMetadata(old);

  function read(key: "tags" | "aliases"): string[] | undefined {
    if (!block.doc.has(key)) return undefined;
    if (
      previous?.[key] != null &&
      old?.doc.has(key) &&
      samePageList(prior?.[key], values[key])
    )
      return undefined;

    return [...values[key]];
  }

  return { tags: read("tags"), aliases: read("aliases") };
}

export function authoredPageFields(input: Input, previous?: Previous) {
  const before = inlineYaml(previous?.content);
  const after = inlineYaml(input.content);
  const original = previous?.frontmatter ?? before;
  const written = input.frontmatter ?? (after !== before ? after : undefined);
  const inline = changedYamlLists(after, before, previous);
  const separate = changedYamlLists(input.frontmatter, original, previous);
  const tags = input.tags
    ? [...new Set(input.tags)]
    : (separate.tags ?? inline.tags);
  const aliases = input.aliases
    ? [
        ...new Map(
          input.aliases.map((alias) => [knowledgeLookupKey(alias), alias]),
        ).values(),
      ]
    : (separate.aliases ?? inline.aliases);
  const yaml = written ?? original;

  if (yaml === undefined || (written === undefined && !tags && !aliases))
    return { tags, aliases, frontmatter: undefined };

  // Synchronize existing properties without rewriting unrelated YAML or adding omitted fields.
  const block = splitFrontmatter(asHeader(yaml));
  const edits = {
    ...(block.doc.has("tags") && { tags: tags ?? previous?.tags ?? undefined }),
    ...(block.doc.has("aliases") && {
      aliases: aliases ?? previous?.aliases ?? undefined,
    }),
  };
  const updated = updateKnowledgeMetadata(block.source, edits);
  const frontmatter =
    updated === block.source ? written : splitFrontmatter(updated).yaml;

  return { tags, aliases, frontmatter };
}
