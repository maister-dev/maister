import type { ReactElement } from "react";

import Link from "next/link";
import { getTranslations } from "next-intl/server";

import { readRunKnowledgeNavigation } from "@/lib/brain/knowledge-navigation-inspector";
import { isRunKnowledgeUnavailable } from "@/lib/brain/knowledge-run-disclosure";
import { getDb } from "@/lib/db/client";

export async function RunKnowledgeNavigation({
  userId,
  runId,
  projectId,
}: {
  userId: string;
  runId: string;
  projectId: string;
}): Promise<ReactElement | null> {
  const t = await getTranslations("knowledge");
  const db = getDb();
  const navigation = await readRunKnowledgeNavigation(
    db,
    userId,
    runId,
    projectId,
  ).catch((error: unknown) => {
    if (isRunKnowledgeUnavailable(error)) return null;
    throw error;
  });

  if (!navigation) return null;
  const { receipts, guide } = navigation;

  if (!receipts.length && !guide) return null;

  return (
    <details className="rounded-xl border border-line bg-paper p-3">
      <summary className="cursor-pointer text-sm font-semibold">
        {t("workspace.navigationTrace")}
      </summary>
      {guide && (
        <p className="mt-2 break-all text-xs text-mute">
          {t("workspace.authoringGuide")} · {guide.revision} · {guide.language}
        </p>
      )}
      <ol className="grid gap-2 pt-2">
        {receipts.map((item) => (
          <li key={item.step} className="border-t border-line pt-2">
            <h3 className="text-sm font-medium">
              {t(`workspace.trace.${item.operation}`)}
            </h3>
            {typeof item.selection.query === "string" && (
              <p className="break-words text-xs">{item.selection.query}</p>
            )}
            {typeof item.selection.retrievalMode === "string" && (
              <p className="text-xs text-mute">
                {item.selection.retrievalMode}
              </p>
            )}
            {Array.isArray(item.selection.tags) && (
              <p className="text-xs text-mute">
                {item.selection.tags.join(", ")}
              </p>
            )}
            <ul className="grid gap-1">
              {item.refs.map((ref, index) => {
                const id = encodeURIComponent(ref.id);
                const href =
                  ref.kind === "knowledge"
                    ? `/knowledge/${id}?revision=${ref.revision}`
                    : ref.kind === "witness"
                      ? `/knowledge/witnesses/${id}`
                      : `/knowledge/results/${id}/${ref.revision}`;

                return (
                  <li
                    key={`${ref.kind}:${id}:${ref.revision}:${index}`}
                    className="break-all text-xs"
                  >
                    <Link className="text-accent underline" href={href}>
                      {ref.id}
                      {ref.revision
                        ? ` · ${t("revision")} ${ref.revision}`
                        : ""}
                    </Link>
                    {ref.property && (
                      <span className="ml-2 text-mute">
                        {t(`workspace.relation.${ref.property}`)}
                      </span>
                    )}
                    {ref.relation === "mention" && (
                      <span className="ml-2 text-mute">
                        {t("workspace.mention")}
                      </span>
                    )}
                    {ref.relation === "shared_tag" && (
                      <span className="ml-2 text-mute">
                        {t("workspace.sharedTag")}
                      </span>
                    )}
                    {ref.position && ref.matchedBy?.length && (
                      <span className="ml-2 text-mute">
                        {t("workspace.searchEvidence", {
                          position: ref.position,
                          branches: ref.matchedBy
                            .map((branch) => t(`workspace.branch.${branch}`))
                            .join(", "),
                        })}
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          </li>
        ))}
      </ol>
    </details>
  );
}
