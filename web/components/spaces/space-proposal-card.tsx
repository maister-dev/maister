"use client";

import type { getSpaceProposal } from "@/lib/spaces/proposals";
import type { ReactElement } from "react";

import { useTranslations } from "next-intl";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { TextField, TextareaField } from "@/components/ui/text-field";
import { readSpaceApiErrorKey } from "@/lib/spaces/ui-helpers";

type Proposal = Awaited<ReturnType<typeof getSpaceProposal>>;
type PublicationText = { title: string; summary: string };
const EMPTY_PUBLICATION: PublicationText = { title: "", summary: "" };
const CHANGE_FIELDS = [
  "addedItems",
  "updatedItems",
  "removedItems",
  "addedCriteria",
  "removedCriteria",
  "addedEdges",
  "removedEdges",
] as const;

export function SpaceProposalCard({
  discussionId,
  proposalId,
  scopeGeneration,
  expectedRevision,
  projects,
}: {
  discussionId: string;
  proposalId: string;
  scopeGeneration: number;
  expectedRevision: number;
  projects: readonly { projectId: string; name: string }[];
}): ReactElement | null {
  const t = useTranslations("spaces");
  const router = useRouter();
  const [value, setValue] = useState<{
    requestedRevision: number;
    proposal: Proposal;
  } | null>(null);
  const [publications, setPublications] = useState<
    Readonly<Record<string, PublicationText>>
  >({});
  const [review, setReview] = useState<{
    target: string;
    previewId: string;
    taskPublications: Proposal["items"];
    audience: string[];
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const sendKey = useRef<{ payload: string; key: string } | null>(null);
  const endpoint = `/api/space-discussions/${discussionId}/proposals/${proposalId}`;
  const proposal = value?.proposal;
  const refreshing = value?.requestedRevision !== expectedRevision;

  useEffect(() => {
    const controller = new AbortController();

    void (async () => {
      try {
        const response = await fetch(endpoint, {
          cache: "no-store",
          signal: controller.signal,
        });
        const proposal = response.ok
          ? ((await response.json()) as Proposal)
          : null;

        if (!controller.signal.aborted)
          setValue(
            proposal ? { requestedRevision: expectedRevision, proposal } : null,
          );
      } catch (error) {
        if (
          !(error instanceof DOMException && error.name === "AbortError") &&
          !controller.signal.aborted
        )
          setValue(null);
      }
    })();

    return () => controller.abort();
  }, [endpoint, expectedRevision, reloadNonce]);

  if (!proposal) return null;
  const initiativeHref = proposal.linkedInitiative
    ? `/product/spaces/${proposal.spaceId}/initiatives/${proposal.linkedInitiative.id}`
    : null;
  const projectNames = new Map(
    projects.map(({ projectId, name }) => [projectId, name]),
  );
  const itemsById = new Map(proposal.items.map((item) => [item.itemId, item]));
  const requiredIds = new Set(proposal.nativeTaskPublicationRequiredItemIds);
  const publicationKey = (itemId: string): string =>
    `${proposal.proposalId}:${proposal.revision}:${itemId}`;
  const taskPublications = proposal.items
    .filter((item) => requiredIds.has(item.itemId))
    .map(({ itemId, projectId }) => ({
      itemId,
      projectId,
      ...(publications[publicationKey(itemId)] ?? EMPTY_PUBLICATION),
    }));
  const hasPublicationText = taskPublications.every(
    ({ title }) => title.trim().length > 0,
  );

  function updatePublication(
    itemId: string,
    field: keyof PublicationText,
    text: string,
  ): void {
    const key = publicationKey(itemId);

    setReview(null);
    setPublications((previous) => ({
      ...previous,
      [key]: { ...(previous[key] ?? EMPTY_PUBLICATION), [field]: text },
    }));
  }

  const current = proposal;
  const selection = {
    ...(current.linkedInitiative
      ? {
          expectedAgreementRevision: current.linkedInitiative.agreementRevision,
          proposalId: current.proposalId,
          expectedProposalRevision: current.revision,
        }
      : { expectedRevision: current.revision }),
    expectedScopeGeneration: scopeGeneration,
    contextEpoch: current.contextEpoch,
    payloadDigest: current.payloadDigest,
    taskPublications,
  };
  const target = JSON.stringify([endpoint, selection]);
  const reviewed = review?.target === target ? review : null;
  const amendment = initiativeHref
    ? initiativeHref.replace("/product/", "/api/") + "/amendments"
    : null;

  async function confirm(): Promise<void> {
    if (busy || refreshing || !hasPublicationText) return;
    const payload = JSON.stringify({
      ...selection,
      ...(reviewed ? { previewId: reviewed.previewId } : {}),
    });

    setError(null);
    setBusy(true);
    if (sendKey.current?.payload !== target) {
      sendKey.current = {
        payload: target,
        key: crypto.randomUUID(),
      };
    }
    try {
      const response = await fetch(
        reviewed
          ? (amendment ?? endpoint + "/confirm")
          : (amendment ?? endpoint) + "/preview",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(reviewed ? { "Idempotency-Key": sendKey.current.key } : {}),
          },
          body: payload,
        },
      );

      if (!response.ok) {
        if (response.status === 409) {
          setReview(null);
          setReloadNonce((n) => n + 1);
          router.refresh();
        }
        setError((await readSpaceApiErrorKey(response)).key);

        return;
      }
      if (!reviewed) {
        const result = (await response.json()) as {
          previewId: string;
          taskPublications: Proposal["items"];
          audience: string[];
        };

        setReview({ ...result, target });

        return;
      }
      const receipt = (await response.json()) as { initiativeId: string };

      router.push(
        `/product/spaces/${current.spaceId}/initiatives/${receipt.initiativeId}`,
      );
    } catch {
      setError("errors.generic");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      aria-busy={refreshing || busy}
      className="mb-4 grid gap-3 rounded-xl border border-line bg-paper px-4 py-4"
      data-testid="space-proposal"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-mute">
          {t("proposal.label", { revision: proposal.revision })}
        </span>
        {proposal.status === "confirmed" && initiativeHref ? (
          <Link className="text-sm text-amber" href={initiativeHref}>
            {t("proposal.openInitiative")}
          </Link>
        ) : null}
      </div>
      <h2 className="m-0 font-semibold text-ink">{proposal.title}</h2>
      <p className="m-0 whitespace-pre-wrap text-sm text-mute">
        {proposal.outcomeSummary}
      </p>
      <ul className="m-0 list-disc space-y-1 pl-5 text-sm">
        {proposal.criteria.map((criterion) => (
          <li key={criterion.criterionId}>{criterion.summary}</li>
        ))}
      </ul>
      <details open={taskPublications.length ? true : undefined}>
        <summary className="cursor-pointer text-sm text-ink">
          {t("proposal.contributions")}
        </summary>
        {taskPublications.length &&
        proposal.status === "draft" &&
        proposal.canConfirm ? (
          <p className="mb-0 mt-2 text-xs text-mute">
            {t("proposal.protectedPublication")}
          </p>
        ) : null}
        <ul className="ml-4 mt-2 space-y-1 text-sm">
          {proposal.items.map((item) => (
            <li key={item.itemId}>
              <strong>{item.title}</strong> · {item.summary}
              <span className="block text-xs text-mute">
                {projectNames.get(item.projectId) ??
                  t("proposal.projectUnavailable")}
              </span>
              {proposal.status === "draft" &&
              proposal.canConfirm &&
              requiredIds.has(item.itemId) ? (
                <div
                  className="my-2 grid gap-2"
                  data-testid={`task-publication-${item.itemId}`}
                >
                  <TextField
                    isRequired
                    disabled={busy || refreshing}
                    label={t("proposal.publicationTitle")}
                    maxLength={200}
                    testId={`task-publication-title-${item.itemId}`}
                    value={
                      publications[publicationKey(item.itemId)]?.title ?? ""
                    }
                    onChange={(text) =>
                      updatePublication(item.itemId, "title", text)
                    }
                  />
                  <TextareaField
                    disabled={busy || refreshing}
                    label={t("proposal.publicationSummary")}
                    maxLength={4000}
                    testId={`task-publication-summary-${item.itemId}`}
                    value={
                      publications[publicationKey(item.itemId)]?.summary ?? ""
                    }
                    onChange={(text) =>
                      updatePublication(item.itemId, "summary", text)
                    }
                  />
                </div>
              ) : null}
            </li>
          ))}
          {proposal.edges.map((edge) => (
            <li key={`${edge.fromItemId}:${edge.kind}:${edge.toItemId}`}>
              <span className="block font-medium">
                {t(`proposal.relations.${edge.kind}`, {
                  from:
                    itemsById.get(edge.fromItemId)?.title ?? edge.fromItemId,
                  to: itemsById.get(edge.toItemId)?.title ?? edge.toItemId,
                })}
              </span>
              <span className="text-xs text-mute">{edge.reason}</span>
            </li>
          ))}
        </ul>
      </details>
      {proposal.diff ? (
        <details>
          <summary className="cursor-pointer text-sm">
            {t("proposal.history")}
          </summary>
          <ul className="my-2 list-disc space-y-1 pl-4 text-sm">
            {CHANGE_FIELDS.map((field) => {
              const changed = proposal.diff?.[field] ?? [];

              if (!changed.length) return null;
              const labels = changed.map(
                (id) =>
                  proposal.items.find((item) => item.itemId === id)?.title ??
                  proposal.criteria.find((item) => item.criterionId === id)
                    ?.summary ??
                  id,
              );

              return (
                <li key={field}>
                  {t(`proposal.changes.${field}`)} · {labels.join(", ")}
                </li>
              );
            })}
          </ul>
          {proposal.changeLog.map((entry) => (
            <Link
              key={entry.revision}
              className="block text-sm text-amber"
              href={`?anchor=${entry.sourceMessageId}`}
            >
              {t("proposal.revision", { revision: entry.revision })}
            </Link>
          ))}
        </details>
      ) : null}
      {error ? (
        <p className="m-0 text-sm text-danger" role="alert">
          {t(error)}
        </p>
      ) : null}
      {proposal.status === "draft" && proposal.canConfirm ? (
        <div className="grid justify-items-start gap-2">
          {taskPublications.length ? null : (
            <p className="m-0 text-xs text-mute">{t("proposal.publication")}</p>
          )}
          {reviewed ? (
            <div
              className="w-full space-y-2 rounded-lg border border-line bg-ivory p-3 text-xs text-ink-2"
              data-testid="publication-review"
              role="status"
            >
              <p className="m-0 font-semibold text-ink">
                {t("proposal.publication")}
              </p>
              <p className="m-0 text-mute">
                {reviewed.audience
                  .map(
                    (id) =>
                      projectNames.get(id) ?? t("proposal.projectUnavailable"),
                  )
                  .join(", ")}
              </p>
              {reviewed.taskPublications.map((item) => (
                <p
                  key={item.itemId}
                  className="m-0 whitespace-pre-wrap break-words rounded-md border border-line bg-paper p-2"
                >
                  <strong className="text-ink">
                    {projectNames.get(item.projectId) ??
                      t("proposal.projectUnavailable")}{" "}
                    · {item.title}
                  </strong>
                  {"\n"}
                  {item.summary || item.title}
                </p>
              ))}
            </div>
          ) : null}
          <Button
            isDisabled={busy || refreshing || !hasPublicationText}
            type="button"
            variant="primary"
            onPress={() => void confirm()}
          >
            {t(
              !reviewed
                ? "proposal.reviewPublication"
                : proposal.linkedInitiative
                  ? "proposal.confirmAmendment"
                  : "proposal.confirm",
            )}
          </Button>
        </div>
      ) : null}
    </section>
  );
}
