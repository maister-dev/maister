"use client";

import type { ReactElement } from "react";
import type { AnswerV1 } from "@/lib/agent-conversations/answer";
import type { AuthorizedSource } from "./conversation-request";

import {
  ArchiveBoxIcon,
  BookOpenIcon,
  CheckBadgeIcon,
  InboxArrowDownIcon,
  QuestionMarkCircleIcon,
} from "@heroicons/react/24/outline";
import { useTranslations } from "next-intl";
import Link from "next/link";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { LocalTime } from "@/components/ui/local-time";
import { ModalSurface } from "@/components/ui/modal";

import { compactId } from "./conversation-composer";
import { useAgentWorkRead } from "./use-agent-work-read";
import { EvidenceLabel } from "./conversation-evidence-label";

type Citation = AnswerV1["facts"][number]["citations"][number];
type MemoryEvidenceState = AuthorizedSource["memoryEvidence"][number];

const MEMORY_BADGE_STYLE: Record<
  MemoryEvidenceState,
  { className: string; icon: typeof ArchiveBoxIcon }
> = {
  available: {
    className: "border-line bg-ivory text-mute",
    icon: ArchiveBoxIcon,
  },
  injected: {
    className:
      "border-[color-mix(in_oklab,var(--accent-2)_35%,var(--line))] bg-accent-2-soft text-accent-2",
    icon: InboxArrowDownIcon,
  },
  consulted: {
    className: "border-memory-border bg-memory-chip-bg text-memory-accent",
    icon: BookOpenIcon,
  },
  applied: {
    className:
      "border-[color-mix(in_oklab,var(--good)_35%,var(--line))] bg-good-soft text-good",
    icon: CheckBadgeIcon,
  },
  unknown: {
    className:
      "border-[color-mix(in_oklab,var(--attention)_38%,var(--line))] bg-attention-soft text-attention",
    icon: QuestionMarkCircleIcon,
  },
};

function MemoryBadges({
  states,
}: {
  states: AuthorizedSource["memoryEvidence"];
}): ReactElement | null {
  const t = useTranslations("agentActivity.conversation");

  if (!states.length) return null;

  return (
    <div className="space-y-2">
      <ul
        className="flex flex-wrap gap-2"
        data-testid="conversation-memory-evidence"
      >
        {states.map((state) => {
          const style = MEMORY_BADGE_STYLE[state] ?? MEMORY_BADGE_STYLE.unknown;
          const Icon = style.icon;

          return (
            <li
              key={state}
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium ${style.className}`}
              data-memory-state={state}
            >
              <Icon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
              {t(`memory.${state}`)}
            </li>
          );
        })}
      </ul>
      <p className="text-xs text-mute">{t("memoryCausality")}</p>
    </div>
  );
}

function SourceView({
  endpoint,
  citation,
  onUnavailable,
  model,
  focusId,
  openInNewTab = false,
}: {
  endpoint: string;
  citation: Citation;
  onUnavailable: () => void;
  model: string | null;
  focusId: string;
  openInNewTab?: boolean;
}): ReactElement {
  const t = useTranslations("agentActivity.conversation");
  const activity = useTranslations("agentActivity");
  const read = useAgentWorkRead<AuthorizedSource>(
    `${endpoint}/sources/${encodeURIComponent(citation.handle)}`,
    undefined,
    onUnavailable,
    { listenToPageTick: false },
  );

  if (read.kind === "error")
    return (
      <div className="space-y-2">
        <p role="alert">{t("error.failed")}</p>
        <Button onClick={read.retry}>{activity("refresh")}</Button>
      </div>
    );
  if (read.kind === "pending") return <p role="status">{t("loading")}</p>;
  if (read.kind !== "ready" || read.staleValue?.handle !== citation.handle)
    return <p role="alert">{t("error.unavailable")}</p>;
  const source = read.staleValue;
  const span = citation.span;
  const text = [...(source.excerpt ?? "")];
  const href = source.href;
  const previous = historicalModel(source);

  return (
    <section
      className="space-y-3 text-sm wrap-anywhere"
      data-testid="conversation-source"
    >
      <h3 className="font-semibold">
        {t(`source.${source.kind}`)} · <EvidenceLabel token={source.label} />
      </h3>
      {source.taskId && source.runId ? (
        <p
          className="font-mono text-xs text-mute"
          data-testid="conversation-source-work"
          title={`${source.taskId} · ${source.runId}`}
        >
          {t("compare.pair", {
            task: compactId(source.taskId),
            run: compactId(source.runId),
          })}
        </p>
      ) : null}
      {source.kind === "configuration" && (!previous || previous !== model) ? (
        <p data-testid="conversation-model-change" role="status">
          {previous && model
            ? t("modelChange", { past: previous, current: model })
            : t("unconfirmed")}
        </p>
      ) : null}
      <p>
        <EvidenceLabel token={source.provenance} />{" "}
        {source.author ? (
          <span className="font-mono text-xs text-mute" title={source.author}>
            {compactId(source.author)}
          </span>
        ) : null}{" "}
        {source.recordedAt ? <LocalTime iso={source.recordedAt} /> : null}
      </p>
      {source.revision ? (
        <p>
          {t("revision")}{" "}
          <code title={source.revision}>{compactId(source.revision)}</code>{" "}
          {source.range}
        </p>
      ) : null}
      {source.excerpt ? (
        <blockquote className="border-l-2 border-amber pl-3 whitespace-pre-wrap">
          {span ? (
            <>
              {text.slice(0, span.start).join("")}
              <mark className="rounded bg-attention-soft px-0.5 text-ink">
                {text.slice(span.start, span.end).join("")}
              </mark>
              {text.slice(span.end).join("")}
            </>
          ) : (
            source.excerpt
          )}
        </blockquote>
      ) : (
        <p>{t("missing")}</p>
      )}
      <MemoryBadges states={source.memoryEvidence} />
      {source.truncated ? <p>{t("truncated")}</p> : null}
      {source.limitation ? (
        <p>
          <EvidenceLabel token={source.limitation} />
        </p>
      ) : null}
      {href && /^\/(?!\/)/u.test(href) && !href.includes("\\") ? (
        <Link
          className="underline"
          href={href}
          prefetch={false}
          rel={openInNewTab ? "noopener noreferrer" : undefined}
          target={openInNewTab ? "_blank" : undefined}
          onNavigate={
            openInNewTab
              ? undefined
              : () => {
                  window.history.replaceState(
                    { ...window.history.state, conversationFocus: focusId },
                    "",
                  );
                }
          }
        >
          {t("openSource")}
        </Link>
      ) : null}
    </section>
  );
}

function historicalModel(source: AuthorizedSource): string | null {
  if (
    source.kind !== "configuration" ||
    source.provenance !== "launch_configuration" ||
    source.truncated ||
    !source.excerpt
  )
    return null;
  try {
    const value: unknown = JSON.parse(source.excerpt);

    return value &&
      typeof value === "object" &&
      "configuredModel" in value &&
      typeof value.configuredModel === "string"
      ? value.configuredModel
      : null;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;

    return null;
  }
}

type SourceContext = {
  endpoint: string;
  onUnavailable: () => void;
  model: string | null;
  ordinal: number;
};

export function SourceButton({
  context,
  citation,
  position,
  openInNewTab = false,
}: {
  context: SourceContext;
  citation: Citation;
  position?: string;
  openInNewTab?: boolean;
}): ReactElement {
  const t = useTranslations("agentActivity.conversation");
  const [opened, setOpened] = useState(false);
  const focusId = `conversation-${context.ordinal}-${position ?? "context"}-${citation.handle}`;
  const title = t("showSource", { handle: citation.handle });

  return (
    <>
      <Button
        aria-label={title}
        data-testid={
          position
            ? "conversation-citation"
            : "conversation-source-" + citation.handle
        }
        id={focusId}
        size="sm"
        onClick={() => setOpened(true)}
      >
        {citation.handle}
      </Button>
      {opened ? (
        <ModalSurface
          isOpen
          closeLabel={t("close")}
          title={title}
          onClose={() => setOpened(false)}
        >
          <SourceView
            citation={citation}
            endpoint={context.endpoint}
            focusId={focusId}
            model={context.model}
            openInNewTab={openInNewTab}
            onUnavailable={context.onUnavailable}
          />
        </ModalSurface>
      ) : null}
    </>
  );
}

export function ConversationAnswer({
  answer,
  context,
}: {
  answer: AnswerV1;
  context: SourceContext;
}): ReactElement {
  const t = useTranslations("agentActivity.conversation");

  return (
    <section
      className="space-y-3 text-sm wrap-anywhere"
      data-testid="conversation-answer"
    >
      {(["facts", "rationale", "interpretations", "suggestions"] as const).map(
        (section) =>
          answer[section].length ? (
            <div key={section}>
              <h4 className="font-semibold">{t(section)}</h4>
              <ul className="space-y-1">
                {answer[section].map((claim, index) => (
                  <li key={index} className="whitespace-pre-wrap">
                    {claim.text}{" "}
                    {claim.citations.map((entry, position) => (
                      <SourceButton
                        key={position}
                        citation={entry}
                        context={context}
                        position={`${section}-${index}-${position}`}
                      />
                    ))}
                  </li>
                ))}
              </ul>
            </div>
          ) : null,
      )}
      {answer.missingEvidence.length ? (
        <div>
          <h4 className="font-semibold">{t("missingEvidence")}</h4>
          <ul>
            {answer.missingEvidence.map((gap, index) => (
              <li key={index}>{gap}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {answer.generalAdvice ? (
        <p>
          {t("advice")} · {answer.generalAdvice}
        </p>
      ) : null}
      {answer.clarification ? (
        <p>
          {t("clarification")} · {answer.clarification}
        </p>
      ) : null}
    </section>
  );
}
