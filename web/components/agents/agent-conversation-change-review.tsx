"use client";

import type { ComponentProps, ReactElement } from "react";
import type { ChangeReceipt } from "@/lib/agent-conversations/change-contract";
import type { previewProjectAgentChange } from "@/lib/agent-conversations/changes";

import { useTranslations } from "next-intl";
import Link from "next/link";

import { LocalTime } from "@/components/ui/local-time";

import { boundedTextDiff } from "./agent-change-diff";
import { SourceButton } from "./conversation-answer";

export type ChangePreview = Awaited<ReturnType<typeof previewProjectAgentChange>>;
export type ChangeSourceContext = ComponentProps<typeof SourceButton>["context"];

function diffLineClass(line: string): string {
  if (line.startsWith("+") && !line.startsWith("+++"))
    return "bg-good-soft text-good";
  if (line.startsWith("-") && !line.startsWith("---"))
    return "bg-danger-soft text-danger";
  if (line.startsWith("@@")) return "bg-ivory text-mute";

  return "text-ink-2";
}

function ColoredDiff({ diff }: { diff: string }): ReactElement {
  return (
    <pre className="mb-4 max-h-[420px] overflow-auto rounded-lg border border-line-soft bg-paper p-3 font-mono text-[11px] leading-[1.45]">
      {diff.split("\n").map((line, index) => (
        <span
          key={index}
          className={`block px-1.5 whitespace-pre-wrap ${diffLineClass(line)}`}
        >
          {line || " "}
        </span>
      ))}
    </pre>
  );
}

export function ChangeReviewPanel({
  value,
  base,
  context,
}: {
  value: ChangePreview;
  base: string;
  context: ChangeSourceContext;
}): ReactElement {
  const t = useTranslations("agentChange");
  const { intent, instructions, before, after } = value;
  const diff = boundedTextDiff(before ?? "", after ?? "");
  const destination =
    intent.action === "promote" ? intent.destination : value.destination;

  return (
    <div className="space-y-3" data-testid="conversation-change-review">
      <h4 className="font-semibold">{t(`action.${intent.action}`)}</h4>
      <p>{t(`audience.${destination}`)}</p>
      <p>
        {t("rationale")} · {intent.rationale}
      </p>
      {"path" in intent ? (
        <p className="font-mono text-xs">{intent.path}</p>
      ) : null}
      {intent.base && "revisionId" in intent.base ? (
        <p>
          {t("base")} ·{" "}
          <code>
            {intent.base.revisionId} · {intent.base.contentSha256}
          </code>
        </p>
      ) : null}
      {instructions ? (
        <>
          <details>
            <summary className="cursor-pointer">
              {t("historical")} · {t(`origin.${instructions.historicalOrigin}`)}
            </summary>
            {instructions.historical !== null ? (
              <>
                <code>{instructions.historicalSha256}</code>
                <pre className="whitespace-pre-wrap">
                  {instructions.historical}
                </pre>
              </>
            ) : (
              <p>{t("noHistory")}</p>
            )}
          </details>
          <details>
            <summary className="cursor-pointer">{t("inherited")}</summary>
            <pre className="whitespace-pre-wrap">{instructions.inherited}</pre>
          </details>
          <details>
            <summary className="cursor-pointer">
              {t("current")} · {t(`origin.${instructions.currentOrigin}`)}
            </summary>
            <code>{instructions.currentSha256}</code>
            <pre className="whitespace-pre-wrap">{before}</pre>
          </details>
          <p>{t("projectOnly")}</p>
        </>
      ) : null}
      <div data-testid="conversation-change-diff">
        <h5 className="font-semibold">{t("diff")}</h5>
        {diff ? <ColoredDiff diff={diff} /> : <p>{t("same")}</p>}
      </div>
      {destination === "vault" && value.limitations.length ? (
        <div>
          <p>{t("related")}</p>
          <ul>
            {value.limitations.map((path) => (
              <li key={path}>
                <Link
                  className="underline"
                  href={
                    base +
                    "?" +
                    new URLSearchParams({ tab: "memory", memoryPath: path })
                  }
                  prefetch={false}
                  rel="noopener noreferrer"
                  target="_blank"
                >
                  {path}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <p>
        {t("sources")} ·{" "}
        {value.transferableSources.map((source) => (
          <SourceButton
            key={source.handle}
            openInNewTab
            citation={{ handle: source.handle, span: null }}
            context={context}
            position="review-change"
          />
        ))}
      </p>
      <p className="text-xs text-mute">
        {t("expires")} <LocalTime iso={value.expiresAt} />
      </p>
    </div>
  );
}

export function DestinationReceipt({
  base,
  receipt,
}: {
  base: string;
  receipt: ChangeReceipt;
}): ReactElement {
  const t = useTranslations("agentChange");
  const prompt = receipt.destination === "project_instructions";
  const target = prompt
    ? base + "?tab=definition"
    : "/knowledge/reviews?" +
      new URLSearchParams({
        proposalKind:
          receipt.destination === "knowledge_add"
            ? "knowledge"
            : receipt.destination,
        proposalId: receipt.id,
      });

  return (
    <div className="space-y-2" data-testid="conversation-change-receipt">
      <div className="space-y-1" role="status">
        <strong>
          {receipt.destination === "knowledge_add" && receipt.state === "applied"
            ? t("published")
            : t(`state.${receipt.state}`)}
        </strong>
        <p>
          {t(`receipt.${receipt.destination}`)}{" "}
          {receipt.revision ? <code>{receipt.revision}</code> : null}
        </p>
        <p className="text-xs text-mute">
          {t("receiptId")} · <code>{receipt.id}</code>
        </p>
      </div>
      <Link className="inline-block underline" href={target} prefetch={false}>
        {prompt ? t("definition") : t("openReview")}
      </Link>
    </div>
  );
}
