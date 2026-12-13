import type { KnowledgeSearch } from "./knowledge-read-types";
import type { KnowledgeProposalList } from "./knowledge-write-types";

import { knowledgeOwnerSelection } from "./knowledge-ui";
import {
  knowledgeSearchFromUrl,
  knowledgeProposalsFromUrl,
} from "./knowledge-url";

import { MaisterError } from "@/lib/errors";

export type KnowledgePageQuery = Readonly<
  Record<string, string | readonly string[] | undefined>
>;

export function knowledgePageParams(
  query: KnowledgePageQuery,
  cursorKeys: readonly string[] = [],
): URLSearchParams {
  const params = new URLSearchParams();

  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;
    if (cursorKeys.includes(key) || key === "tag") {
      for (const occurrence of typeof value === "string" ? [value] : value)
        params.append(key, occurrence);
    } else if (typeof value !== "string") {
      throw new MaisterError("CONFIG", "Repeated knowledge filter");
    } else if (value !== "") {
      params.set(key, value);
    }
  }

  return params;
}

function nativeParams(query: URLSearchParams): URLSearchParams {
  const params = new URLSearchParams(query);
  const owner = knowledgeOwnerSelection(params.get("owner") ?? undefined);

  params.delete("owner");
  if (params.has("ownerKind") || params.has("ownerId"))
    throw new MaisterError("CONFIG", "Use the knowledge owner selector");
  if (owner !== undefined) {
    params.set("ownerKind", owner.kind);
    params.set(
      "ownerId",
      owner.kind === "company" ? owner.companyId : owner.projectId,
    );
  }

  return params;
}

export function knowledgeSearchPageQuery(
  query: URLSearchParams,
): KnowledgeSearch {
  return knowledgeSearchFromUrl(nativeParams(query));
}
export function knowledgeReviewPageQuery(
  query: URLSearchParams,
): KnowledgeProposalList {
  return knowledgeProposalsFromUrl(nativeParams(query));
}

export function knowledgeContinuationHref(
  path: string,
  params: URLSearchParams,
  cursor?: string,
): string {
  const next = new URLSearchParams(params);

  if (cursor !== undefined) next.set("cursor", cursor);
  else next.delete("cursor");

  return next.size ? `${path}?${next.toString()}` : path;
}

export function knowledgeNumberedHref(
  path: string,
  params: URLSearchParams,
  page: number,
): string {
  const next = new URLSearchParams(params);

  next.delete("cursor");
  if (page > 1) next.set("page", String(page));
  else next.delete("page");

  return next.size ? `${path}?${next.toString()}` : path;
}
