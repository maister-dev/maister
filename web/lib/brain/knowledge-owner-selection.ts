import type { Owner } from "@/lib/company/types";
import type { KnowledgeKind } from "./record-types";

import { KNOWLEDGE_KINDS } from "./record-types";

import { ownerSchema } from "@/lib/company/types";
import { MaisterError } from "@/lib/errors-core";

export type KnowledgeOwnerChoice = Readonly<{
  value: string;
  owner: Owner;
  projectName: string | null;
}>;

export type DirectKnowledgeOwnerChoice = KnowledgeOwnerChoice & {
  readonly kinds: readonly KnowledgeKind[];
};

export function directKnowledgeRequiresReview(
  owner: Owner,
  kind: KnowledgeKind,
): boolean {
  return owner.kind === "company" || kind === "procedure";
}

export function directKnowledgeOwnerChoices(
  readable: readonly KnowledgeOwnerChoice[],
  proposable: readonly KnowledgeOwnerChoice[],
  reviewable: readonly KnowledgeOwnerChoice[],
): readonly DirectKnowledgeOwnerChoice[] {
  const read = new Set(readable.map(({ value }) => value));
  const review = new Set(reviewable.map(({ value }) => value));

  return proposable.flatMap((choice) => {
    if (!read.has(choice.value)) return [];
    const kinds = KNOWLEDGE_KINDS.filter(
      (kind) =>
        !directKnowledgeRequiresReview(choice.owner, kind) ||
        review.has(choice.value),
    );

    return kinds.length ? [{ ...choice, kinds }] : [];
  });
}

export function knowledgeOwnerValue(owner: Owner): string {
  return owner.kind === "company"
    ? `c:${owner.companyId}`
    : `p:${owner.projectId}`;
}

export function knowledgeOwnerSelection(
  value: string | undefined,
): Owner | undefined {
  if (value === undefined || value === "") return undefined;
  const parsed = ownerSchema.safeParse(
    value.startsWith("c:")
      ? { kind: "company", companyId: value.slice(2) }
      : value.startsWith("p:")
        ? { kind: "project", projectId: value.slice(2) }
        : null,
  );

  if (!parsed.success)
    throw new MaisterError("CONFIG", "Select a valid knowledge owner");

  return parsed.data;
}
