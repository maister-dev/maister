import { markdownLanguage } from "@codemirror/lang-markdown";

import { MaisterError } from "@/lib/errors-core";

export const MAX_LINKS = 512;
const MAX_TARGET_LENGTH = 512;
const WIKILINK = /\[\[([^\[\]\r\n]{1,512})\]\]/g;
const NON_RELATIVE = /^(?:[a-z][a-z\d+.-]*:|[\\/#])/i;
const CODE_OR_ESCAPE =
  /^(?:FencedCode|CodeBlock|InlineCode|Escape|HTMLBlock|HTMLTag|CommentBlock|Comment)$/;
const TEXT_CONTEXT =
  /^(?:Paragraph|SetextHeading[12]|ATXHeading[1-6]|TableCell)$/;

type Span = Readonly<{ from: number; to: number }>;
export type KnowledgeLink = Readonly<{
  syntax: "wikilink" | "markdown";
  target: string;
  label: string | null;
  start: number;
  end: number;
  context: string;
}>;

export function readWikilink(value: string): {
  target: string;
  label: string | null;
} | null {
  const [target, label, other] = value.split("|");

  if (other !== undefined || /[\p{Cc}\p{Cs}\[\]]/u.test(value)) return null;
  const normalized = target?.trim().normalize("NFC");

  if (!normalized || normalized.length > MAX_TARGET_LENGTH) return null;

  return { target: normalized, label: label?.trim() || null };
}

function intersects(left: Span, right: Span): boolean {
  return left.from < right.to && right.from < left.to;
}

export function readKnowledgeLinks(
  body: string,
  offset: number,
): KnowledgeLink[] {
  const blocked: Span[] = [];
  const contexts: Span[] = [];
  const links: KnowledgeLink[] = [];
  const toContext = ({ from, to }: Span): string => body.slice(from, to);

  markdownLanguage.parser.parse(body).iterate({
    enter(node) {
      const { name, from, to } = node;

      if (CODE_OR_ESCAPE.test(name)) {
        blocked.push({ from, to });

        return false;
      }
      if (TEXT_CONTEXT.test(name)) contexts.push({ from, to });
      if (name !== "Link") return;
      const url = node.node.getChild("URL");

      if (!url) return;
      const target = body.slice(url.from, url.to);

      blocked.push({ from: url.from, to: url.to });
      if (
        !target ||
        target.length > MAX_TARGET_LENGTH ||
        NON_RELATIVE.test(target)
      )
        return;
      const context = contexts.at(-1);
      const labelEnd = body.lastIndexOf("]", url.from);

      links.push({
        syntax: "markdown",
        target,
        label: labelEnd > from ? body.slice(from + 1, labelEnd) : null,
        start: url.from + offset,
        end: url.to + offset,
        context: context ? toContext(context) : body.slice(from, to),
      });
    },
  });
  blocked.sort((left, right) => left.from - right.from);
  let contextIndex = 0;
  let blockedIndex = 0;

  for (const match of body.matchAll(WIKILINK)) {
    const from = match.index;
    const to = from + match[0].length;

    while (blocked[blockedIndex] && blocked[blockedIndex].to <= from)
      blockedIndex++;
    const excluded = blocked[blockedIndex];

    if (excluded && intersects({ from, to }, excluded)) continue;

    const link = readWikilink(match[1]!);

    if (!link) continue;
    while (contexts[contextIndex] && contexts[contextIndex].to <= from)
      contextIndex++;
    const context = contexts[contextIndex];

    if (!context || context.from > from || context.to < to) continue;
    links.push({
      ...link,
      syntax: "wikilink",
      start: from + offset,
      end: to + offset,
      context: toContext(context),
    });
  }
  if (links.length > MAX_LINKS)
    throw new MaisterError("CONFIG", "Knowledge page has too many links");

  return links.sort((left, right) => left.start - right.start);
}
