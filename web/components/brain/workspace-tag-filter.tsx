import type { ReactElement } from "react";

import Link from "next/link";
import { getTranslations } from "next-intl/server";

import { buttonRecipe, fieldRecipe } from "@/components/ui/primitives";
import { normalizeKnowledgeTag } from "@/lib/knowledge-markdown/paths";

export async function WorkspaceTagFilter({
  path,
  query,
}: {
  path: string;
  query: URLSearchParams;
}): Promise<ReactElement> {
  const t = await getTranslations("knowledge");
  const selected = [
    ...new Set(query.getAll("tag").map(normalizeKnowledgeTag).filter(Boolean)),
  ];

  return (
    <form
      action={path}
      className="flex flex-wrap items-center gap-2"
      method="GET"
    >
      {[...query].map(([key, value], index) =>
        ["page", "cursor", "tag"].includes(key) ? null : (
          <input
            key={`${key}/${index}`}
            name={key}
            type="hidden"
            value={value}
          />
        ),
      )}
      {selected.map((tag) => {
        const next = new URLSearchParams(query);

        next.delete("tag");
        next.delete("page");
        next.delete("cursor");
        for (const other of selected)
          if (other !== tag) next.append("tag", other);

        return (
          <span key={tag}>
            <input name="tag" type="hidden" value={tag} />
            <Link
              aria-label={t("workspace.removeTag", { tag })}
              className={buttonRecipe({ size: "sm", variant: "secondary" })}
              href={next.size ? `${path}?${next}` : path}
            >
              #{tag} ×
            </Link>
          </span>
        );
      })}
      {selected.length < 10 && (
        <>
          <input
            required
            aria-label={t("workspace.addTagFilter")}
            className={fieldRecipe({ size: "sm" })}
            maxLength={64}
            name="tag"
            type="text"
          />
          <button
            className={buttonRecipe({ size: "sm", variant: "secondary" })}
            type="submit"
          >
            {t("workspace.addTagFilter")}
          </button>
        </>
      )}
    </form>
  );
}
