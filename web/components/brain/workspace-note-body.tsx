import type { ReactElement } from "react";

import Link from "next/link";
import { getTranslations } from "next-intl/server";

import { parseKnowledgeMarkdown } from "@/lib/knowledge-markdown/codec";
import { MarkdownBody } from "@/components/social/markdown-body";

export type WorkspaceReference = Readonly<{
  kind:
    | "knowledge"
    | "personal"
    | "repository_section"
    | "run"
    | "run_result"
    | "witness";
  id: string;
  revision?: number;
  label: string;
}>;

export type WorkspaceConnection = Readonly<{
  kind: "mention" | "relation" | "shared_tag";
  source: WorkspaceReference;
  target: WorkspaceReference;
  property?: "depends_on" | "related_to";
  context?: string;
  offset?: number;
  tags?: readonly string[];
}>;

export function workspaceReferenceHref(
  reference: WorkspaceReference,
): string | undefined {
  const id = encodeURIComponent(reference.id);
  const query =
    reference.revision === undefined ? "" : `?revision=${reference.revision}`;

  switch (reference.kind) {
    case "knowledge":
      return `/knowledge/${id}${query}`;
    case "personal":
      return `/knowledge/memory/personal/${id}${query}`;
    case "witness":
      return `/knowledge/witnesses/${id}`;
    case "run":
      return `/runs/${id}`;
    case "run_result":
      return reference.revision === undefined
        ? undefined
        : `/knowledge/results/${id}/${reference.revision}`;
    case "repository_section":
      return undefined;
  }
}

export function WorkspaceNoteBody({
  markdown,
  outgoing,
}: {
  markdown: string;
  outgoing: readonly Readonly<{
    offset?: number;
    target: WorkspaceReference;
  }>[];
}): ReactElement {
  const parsed = parseKnowledgeMarkdown(markdown);
  const byOffset = new Map(
    outgoing.flatMap((entry) =>
      entry.offset === undefined ? [] : [[entry.offset, entry.target] as const],
    ),
  );
  const offset = markdown.length - parsed.body.length;
  let text = parsed.body;

  for (const token of parsed.links.toReversed()) {
    const target = byOffset.get(token.start);

    if (!target) continue;
    const href = workspaceReferenceHref(target);

    if (!href) continue;
    const label = (token.label ?? target.label).replace(/[\\\[\]]/g, "\\$&");
    const replacement =
      token.syntax === "wikilink" ? `[${label}](${href})` : href;

    text =
      text.slice(0, token.start - offset) +
      replacement +
      text.slice(token.end - offset);
  }

  return <MarkdownBody text={text} />;
}

export async function WorkspaceConnections({
  incoming,
  outgoing,
  sources = [],
}: {
  incoming: readonly WorkspaceConnection[];
  outgoing: readonly WorkspaceConnection[];
  sources?: readonly WorkspaceReference[];
}): Promise<ReactElement> {
  const t = await getTranslations("knowledge");
  const tangential = outgoing.filter((entry) => entry.kind === "shared_tag");
  const blocks = [
    {
      label: t("workspace.outgoing"),
      entries: outgoing.filter((entry) => entry.kind !== "shared_tag"),
      reference: "target" as const,
    },
    {
      label: t("workspace.incoming"),
      entries: incoming.filter((entry) => entry.kind !== "shared_tag"),
      reference: "source" as const,
    },
    {
      label: t("workspace.sharedTag"),
      entries: tangential,
      reference: "target" as const,
    },
  ];

  return (
    <div className="space-y-4">
      {blocks.map(
        ({ label, entries, reference }) =>
          entries.length > 0 && (
            <section
              key={label}
              className="rounded-xl border border-line bg-paper p-4"
            >
              <h2 className="mb-2 text-sm font-semibold">{label}</h2>
              <ul className="space-y-2">
                {entries.map((entry, index) => {
                  const ref = entry[reference];
                  const href = workspaceReferenceHref(ref);

                  return (
                    <li
                      key={`${ref.id}/${entry.kind}/${entry.offset ?? index}`}
                      className="text-sm"
                    >
                      {href ? (
                        <Link
                          className="font-medium underline underline-offset-2"
                          href={href}
                        >
                          {ref.label}
                        </Link>
                      ) : (
                        ref.label
                      )}
                      <span className="ml-2 text-xs text-mute">
                        {entry.property
                          ? t(`workspace.relation.${entry.property}`)
                          : entry.kind === "mention"
                            ? t("workspace.mention")
                            : entry.tags?.map((tag) => `#${tag}`).join(" ")}
                      </span>
                      {entry.context && (
                        <p className="whitespace-pre-line text-xs text-mute">
                          {entry.context}
                        </p>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          ),
      )}
      {sources.length > 0 && (
        <section className="rounded-xl border border-line bg-paper p-4">
          <h2 className="mb-2 text-sm font-semibold">{t("evidence")}</h2>
          <ul className="space-y-1">
            {sources.map((source) => {
              const href = workspaceReferenceHref(source);

              return (
                <li key={`${source.kind}/${source.id}/${source.revision}`}>
                  {href ? (
                    <Link
                      className="text-sm underline underline-offset-2"
                      href={href}
                    >
                      {source.label}
                    </Link>
                  ) : (
                    source.label
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
}
