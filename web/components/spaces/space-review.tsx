"use client";

import type { FormEvent, ReactElement } from "react";
import type {
  getSpaceReviewInputs,
  readSpaceReviewBasis,
} from "@/lib/spaces/evidence";

import { Button } from "@heroui/react";
import { useTranslations } from "next-intl";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { readSpaceApiErrorKey } from "@/lib/spaces/ui-helpers";

type ReviewInputs = Awaited<ReturnType<typeof getSpaceReviewInputs>>;
type ReviewBasis = Awaited<ReturnType<typeof readSpaceReviewBasis>>;

export function SpaceReview({
  spaceId,
  initiativeId,
  agreementRevision,
  reviewGeneration,
  inputs,
  basis,
}: {
  spaceId: string;
  initiativeId: string;
  agreementRevision: number;
  reviewGeneration: number;
  inputs: ReviewInputs;
  basis: ReviewBasis;
}): ReactElement {
  const t = useTranslations("spaces");
  const router = useRouter();
  const [returning, setReturning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const returnButton = useRef<HTMLButtonElement>(null);
  const returnComment = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (returning) returnComment.current?.focus();
  }, [returning]);
  const key = useRef<{ payload: string; value: string } | null>(null);
  const endpoint = `/api/spaces/${spaceId}/initiatives/${initiativeId}`;

  async function submit(
    kind: "evidence" | "review-decisions",
    fields: object,
  ): Promise<void> {
    if (busy) return;
    const payload = JSON.stringify(fields);

    if (key.current?.payload !== payload)
      key.current = { payload, value: crypto.randomUUID() };
    setBusy(true);
    setError(null);
    try {
      const result = await fetch(`${endpoint}/${kind}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": key.current.value,
        },
        body: payload,
      });

      if (!result.ok) {
        setError((await readSpaceApiErrorKey(result)).key);

        return;
      }
      setReturning(false);
      router.refresh();
    } catch {
      setError("errors.generic");
    } finally {
      setBusy(false);
    }
  }

  function bindEvidence(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const form = new FormData(event.currentTarget);

    void submit("evidence", {
      expectedAgreementRevision: agreementRevision,
      expectedReviewGeneration: reviewGeneration,
      artifactRevisionId: form.get("artifact"),
      criterionIds: [form.get("criterion")],
    });
  }

  function returnOutcome(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (!basis) return;
    const form = new FormData(event.currentTarget);

    void submit("review-decisions", {
      reviewBasisId: basis.reviewBasisId,
      decision: "return",
      comment: form.get("comment"),
      affectedIds: form.getAll("affected"),
    });
  }

  return (
    <section
      aria-labelledby="initiative-review"
      className="grid gap-3 border-t border-line pt-4"
    >
      <h2 className="m-0 text-base font-semibold" id="initiative-review">
        {t("review.title")}
      </h2>
      <ul className="divide-y divide-line">
        {inputs.criteria.map((criterion) => {
          const proof =
            basis?.evidence.filter(
              (row) => row.criterionId === criterion.criterionId,
            ) ?? [];

          return (
            <li
              key={criterion.criterionId}
              className="flex flex-wrap items-baseline justify-between gap-2 py-2 text-sm"
            >
              <span>{criterion.summary}</span>
              {proof.length ? (
                proof.map((entry) =>
                  entry.previewHref ? (
                    <Link
                      key={entry.evidenceId}
                      className="text-amber"
                      href={entry.previewHref}
                      prefetch={false}
                    >
                      {t("review.sample")}
                    </Link>
                  ) : (
                    <span key={entry.evidenceId}>{t("review.recorded")}</span>
                  ),
                )
              ) : (
                <span className="text-xs text-mute">{t("review.waiting")}</span>
              )}
            </li>
          );
        })}
      </ul>
      {inputs.candidates.length > 0 ? (
        <details className="text-sm">
          <summary className="cursor-pointer">{t("review.attach")}</summary>
          <form className="my-3 grid max-w-lg gap-3" onSubmit={bindEvidence}>
            <label className="grid gap-1">
              {t("review.criterion")}
              <select
                required
                className="rounded-md border border-line bg-paper p-2"
                name="criterion"
              >
                {inputs.criteria.map((item) => (
                  <option key={item.criterionId} value={item.criterionId}>
                    {item.summary}
                  </option>
                ))}
              </select>
            </label>
            <label className="grid gap-1">
              {t("review.revision")}
              <select
                required
                className="rounded-md border border-line bg-paper p-2"
                name="artifact"
              >
                {inputs.candidates.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.title}
                  </option>
                ))}
              </select>
            </label>
            <Button
              className="justify-self-start"
              isDisabled={busy}
              type="submit"
              variant="secondary"
            >
              {t("review.attach")}
            </Button>
          </form>
        </details>
      ) : null}
      {basis?.eligibleToDecide ? (
        returning ? (
          <form
            className="grid max-w-lg gap-3 rounded-lg border border-line p-3 text-sm"
            onSubmit={returnOutcome}
          >
            <label className="grid gap-1">
              {t("review.explainReturn")}
              <textarea
                ref={returnComment}
                required
                className="rounded-md border border-line bg-paper p-2"
                maxLength={4000}
                name="comment"
                rows={3}
              />
            </label>
            <fieldset className="grid gap-1">
              <legend>{t("review.affected")}</legend>
              {inputs.criteria.map((item) => (
                <label
                  key={item.criterionId}
                  className="flex items-baseline gap-2"
                >
                  <input
                    name="affected"
                    type="checkbox"
                    value={item.criterionId}
                  />{" "}
                  {item.summary}
                </label>
              ))}
            </fieldset>
            <div className="flex flex-wrap gap-2">
              <Button isDisabled={busy} type="submit">
                {t("review.return")}
              </Button>
              <Button
                isDisabled={busy}
                type="button"
                variant="ghost"
                onPress={() => {
                  setReturning(false);
                  requestAnimationFrame(() => returnButton.current?.focus());
                }}
              >
                {t("review.cancel")}
              </Button>
            </div>
          </form>
        ) : (
          <div className="flex flex-wrap gap-2">
            <Button
              isDisabled={busy}
              type="button"
              onPress={() =>
                void submit("review-decisions", {
                  reviewBasisId: basis.reviewBasisId,
                  decision: "accept",
                })
              }
            >
              {t("review.accept")}
            </Button>
            <Button
              ref={returnButton}
              isDisabled={busy}
              type="button"
              variant="ghost"
              onPress={() => setReturning(true)}
            >
              {t("review.return")}
            </Button>
          </div>
        )
      ) : null}
      {basis?.priorDecisions.map((decision) => (
        <p key={decision.decisionId} className="m-0 text-sm text-mute">
          {t(`review.decision.${decision.decision}`)}
          {decision.comment ? ` · ${decision.comment}` : null}
        </p>
      ))}
      {error ? (
        <p className="m-0 text-sm text-danger" role="alert">
          {t(error)}
        </p>
      ) : null}
    </section>
  );
}
