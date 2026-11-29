"use client";

import type { getSpaceProposal } from "@/lib/spaces/proposals";
import type { ReactElement } from "react";

import { Button } from "@heroui/react";
import { useTranslations } from "next-intl";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { readSpaceApiErrorKey } from "@/lib/spaces/ui-helpers";

type Proposal = Awaited<ReturnType<typeof getSpaceProposal>>;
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
  eventSeq,
}: {
  discussionId: string;
  proposalId: string;
  scopeGeneration: number;
  eventSeq: string;
}): ReactElement | null {
  const t = useTranslations("spaces");
  const router = useRouter();
  const [value, setValue] = useState<{
    sequence: string;
    proposal: Proposal;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sendKey = useRef<{ revision: number; key: string } | null>(null);
  const endpoint = `/api/space-discussions/${discussionId}/proposals/${proposalId}`;
  const proposal = value?.sequence === eventSeq ? value.proposal : null;

  useEffect(() => {
    const controller = new AbortController();

    void (async () => {
      try {
        const response = await fetch(endpoint, { signal: controller.signal });
        const proposal = response.ok
          ? ((await response.json()) as Proposal)
          : null;

        if (!controller.signal.aborted)
          setValue(proposal ? { sequence: eventSeq, proposal } : null);
      } catch (error) {
        if (
          !(error instanceof DOMException && error.name === "AbortError") &&
          !controller.signal.aborted
        )
          setValue(null);
      }
    })();

    return () => controller.abort();
  }, [endpoint, eventSeq]);

  if (!proposal) return null;
  const initiativeHref = proposal.linkedInitiative
    ? `/product/spaces/${proposal.spaceId}/initiatives/${proposal.linkedInitiative.id}`
    : null;

  async function confirm(current: Proposal): Promise<void> {
    if (busy) return;
    setError(null);
    setBusy(true);
    if (sendKey.current?.revision !== current.revision) {
      sendKey.current = {
        revision: current.revision,
        key: crypto.randomUUID(),
      };
    }
    try {
      const response = await fetch(
        initiativeHref
          ? `${initiativeHref.replace("/product/", "/api/")}/amendments`
          : `${endpoint}/confirm`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": sendKey.current.key,
          },
          body: JSON.stringify(
            current.linkedInitiative
              ? {
                  expectedAgreementRevision:
                    current.linkedInitiative.agreementRevision,
                  proposalId: current.proposalId,
                  expectedProposalRevision: current.revision,
                  payloadDigest: current.payloadDigest,
                }
              : {
                  expectedRevision: current.revision,
                  expectedScopeGeneration: scopeGeneration,
                  payloadDigest: current.payloadDigest,
                },
          ),
        },
      );

      if (!response.ok) {
        setError((await readSpaceApiErrorKey(response)).key);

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
      <details>
        <summary className="cursor-pointer text-sm text-ink">
          {t("proposal.contributions")}
        </summary>
        <ul className="ml-4 mt-2 space-y-1 text-sm">
          {proposal.items.map((item) => (
            <li key={item.itemId}>
              <strong>{item.title}</strong> · {item.summary}
            </li>
          ))}
          {proposal.edges.map((edge) => (
            <li key={`${edge.fromItemId}:${edge.kind}:${edge.toItemId}`}>
              {edge.reason}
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
          <p className="m-0 text-xs text-mute">{t("proposal.publication")}</p>
          <Button
            isDisabled={busy}
            type="button"
            variant="primary"
            onPress={() => void confirm(proposal)}
          >
            {t(
              proposal.linkedInitiative
                ? "proposal.confirmAmendment"
                : "proposal.confirm",
            )}
          </Button>
        </div>
      ) : null}
    </section>
  );
}
