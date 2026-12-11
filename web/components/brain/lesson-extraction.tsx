"use client";

import type { ReactElement } from "react";
import type { KnowledgeDelivery } from "./knowledge-client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import { useRef, useState } from "react";
import { z } from "zod";

import {
  knowledgeClientErrorKey,
  knowledgeDeliveryKey,
  sendKnowledgeRequest,
} from "./knowledge-client";

import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";

const previewSchema = z.object({
  outcome: z.enum(["ready", "insufficient_evidence"]),
  previewToken: z.string().optional(),
  candidates: z.array(
    z.object({
      candidateId: z.string(),
      title: z.string(),
      diff: z.string(),
      target: z
        .object({ id: z.string(), revision: z.number(), label: z.string() })
        .optional(),
      evidence: z.array(
        z.object({
          kind: z.string(),
          href: z
            .string()
            .startsWith("/")
            .refine((href) => !href.startsWith("//")),
          excerpt: z.string(),
          anchor: z.string(),
        }),
      ),
    }),
  ),
});
const receiptsSchema = z.object({
  items: z.array(
    z.object({
      candidateId: z.string(),
      reviewId: z.string(),
      reused: z.boolean(),
    }),
  ),
});

type Preview = z.infer<typeof previewSchema>;
type Receipt = z.infer<typeof receiptsSchema>;

export function LessonExtraction({
  runId,
  scratch,
}: {
  runId: string;
  scratch?: {
    audience: "project" | "personal";
    selection:
      | { messageId: string }
      | { resultRevision: number }
      | { selection: "completed_run" };
  };
}): ReactElement {
  const t = useTranslations("knowledge");
  const encoded = encodeURIComponent(runId);
  const personal = scratch?.audience === "personal";
  const root = scratch
    ? `/api/scratch-runs/${encoded}/${personal ? "personal-lessons" : "lessons"}`
    : `/api/runs/${encoded}/lessons`;
  const label = !scratch
    ? "extractLessons"
    : !personal
      ? "suggestProjectLesson"
      : "selection" in scratch.selection
        ? "extractPersonalLessons"
        : "suggestPersonalLesson";
  const delivery = useRef<KnowledgeDelivery | null>(null);
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [selected, setSelected] = useState<readonly string[]>([]);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function extract(): Promise<void> {
    if (inFlight.current) return;
    inFlight.current = true;
    setError(null);
    setBusy(true);
    try {
      const next = await sendKnowledgeRequest(
        `${root}/preview`,
        "POST",
        scratch?.selection ?? {},
        previewSchema,
      );

      setPreview(next);
      setSelected([]);
      setReceipt(null);
    } catch (failure) {
      setError(t(knowledgeClientErrorKey(failure)));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  async function submit(): Promise<void> {
    if (inFlight.current || !preview?.previewToken || selected.length === 0)
      return;
    inFlight.current = true;
    const input = {
      previewToken: preview.previewToken,
      selected: selected.map((candidateId) => ({ candidateId })),
    };

    setError(null);
    setBusy(true);
    try {
      const next = await sendKnowledgeRequest(
        `${root}/submit`,
        "POST",
        {
          ...input,
          idempotencyKey: knowledgeDeliveryKey(delivery, input),
        },
        receiptsSchema,
      );

      setReceipt(next);
    } catch (failure) {
      setError(t(knowledgeClientErrorKey(failure)));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return (
    <section className="grid gap-2">
      <Button
        className="justify-self-start"
        isDisabled={busy}
        onClick={() => void extract()}
      >
        {t(`workspace.${label}`)}
      </Button>
      {error && (
        <p className="text-sm text-danger" role="alert">
          {error}
        </p>
      )}
      {preview?.outcome === "insufficient_evidence" && (
        <p className="text-sm text-mute" role="status">
          {t("workspace.lessonInsufficient")}
        </p>
      )}
      {receipt && (
        <ul aria-live="polite" className="grid gap-1">
          {receipt.items.map(({ reviewId, reused, candidateId }) => (
            <li key={candidateId}>
              <Link
                className="text-sm text-amber underline"
                href={
                  personal
                    ? `/knowledge/memory/personal/review/${encoded}/${encodeURIComponent(reviewId)}`
                    : `/knowledge/proposals/${encodeURIComponent(reviewId)}`
                }
              >
                {t(
                  reused
                    ? "workspace.lessonReviewReused"
                    : "workspace.lessonReview",
                )}
              </Link>
            </li>
          ))}
        </ul>
      )}
      {!receipt && preview?.outcome === "ready" && (
        <fieldset className="grid gap-3" disabled={busy}>
          <legend className="font-medium text-ink">
            {t("workspace.lessonCandidates")}
          </legend>
          {preview.candidates.map((candidate) => (
            <article
              key={candidate.candidateId}
              className="grid gap-2 rounded-xl border border-line p-3"
            >
              <CheckboxField
                isSelected={selected.includes(candidate.candidateId)}
                onChange={(checked) => {
                  setSelected((previous) =>
                    checked
                      ? [...previous, candidate.candidateId]
                      : previous.filter((id) => id !== candidate.candidateId),
                  );
                }}
              >
                {candidate.title}
              </CheckboxField>
              {candidate.target && (
                <Link
                  className="text-sm text-amber underline"
                  href={`${personal ? "/knowledge/memory/personal" : "/knowledge"}/${encodeURIComponent(candidate.target.id)}?revision=${candidate.target.revision}`}
                >
                  {candidate.target.label} · {t("revision")}{" "}
                  {candidate.target.revision}
                </Link>
              )}
              <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words text-xs text-ink">
                {candidate.diff}
              </pre>
              <ul className="grid gap-2">
                {candidate.evidence.map((entry) => (
                  <li key={entry.anchor}>
                    <Link
                      className="text-sm text-amber underline"
                      href={entry.href}
                    >
                      {t("workspace.lessonEvidence")}
                    </Link>
                    <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words text-xs text-mute">
                      {entry.excerpt}
                    </pre>
                  </li>
                ))}
              </ul>
            </article>
          ))}
          <Button
            className="justify-self-start"
            isDisabled={busy || selected.length === 0}
            onClick={() => void submit()}
          >
            {t("workspace.lessonSubmit")}
          </Button>
        </fieldset>
      )}
    </section>
  );
}
