import type { KnowledgeRelation } from "./frontmatter";
import type { KnowledgeLink } from "./links";

import { readKnowledgeMetadata, splitFrontmatter } from "./frontmatter";
import { readKnowledgeLinks } from "./links";

export { updateKnowledgeMetadata } from "./frontmatter";
export type { KnowledgeMetadataPatch, KnowledgeRelation } from "./frontmatter";
export type { KnowledgeLink } from "./links";
export { knowledgeLookupKey, normalizeKnowledgePath } from "./paths";
export type { KnowledgePath } from "./paths";

export type KnowledgeMarkdown = Readonly<{
  body: string;
  frontmatter: string;
  tags: readonly string[];
  aliases: readonly string[];
  relations: readonly KnowledgeRelation[];
  links: readonly KnowledgeLink[];
}>;

export function parseKnowledgeMarkdown(source: string): KnowledgeMarkdown {
  const block = splitFrontmatter(source);

  return {
    ...readKnowledgeMetadata(block),
    body: block.body,
    frontmatter: block.yaml,
    links: readKnowledgeLinks(block.body, block.bodyOffset),
  };
}
