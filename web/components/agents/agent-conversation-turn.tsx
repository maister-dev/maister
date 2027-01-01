"use client";

import type { ReactElement } from "react";
import type { ProjectAgentConversationDetail } from "@/lib/agent-conversations/projection";
import type { ConversationFailure } from "./conversation-request";

import { useTranslations } from "next-intl";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { LocalTime } from "@/components/ui/local-time";
import { StatusChip, type StatusChipTone } from "@/components/ui/status-chip";

import { AgentConversationChanges } from "./agent-conversation-changes";
import { ConversationAnswer, SourceButton } from "./conversation-answer";
import {
  compactId,
  ConversationComposer,
  ScopeLabel,
} from "./conversation-composer";
import { EvidenceLabel } from "./conversation-evidence-label";
import { conversationCommand } from "./conversation-request";

export type ConversationTurn =
  ProjectAgentConversationDetail["turns"]["items"][number];

function sameProjectTask(
  base: string,
  href: string | undefined,
): string | null {
  const project = href?.match(/^(\/projects\/[^/\\]+)\/tasks\/[1-9]\d*$/u)?.[1];

  return href && project && base.startsWith(project + "/agents/") ? href : null;
}

function dispositionTone(disposition: string): StatusChipTone {
  if (disposition === "answered") return "good";
  if (disposition === "queued" || disposition === "running") return "attention";
  if (
    disposition === "failed" ||
    disposition === "crashed" ||
    disposition === "invalid_answer"
  )
    return "danger";

  return "neutral";
}

export function ConversationTurnView({
  base,
  conversationId,
  turn,
  endpoint,
  version,
  reload,
  onUnavailable,
}: {
  turn: ConversationTurn;
  base: string;
  conversationId: string;
  endpoint: string;
  version: string;
  reload: () => void;
  onUnavailable: () => void;
}): ReactElement {
  const t = useTranslations("agentActivity.conversation");
  const [issue, setIssue] = useState<ConversationFailure | null>(null);
  const [stopping, setStopping] = useState(false);
  const stop = useRef<AbortController | null>(null);
  const { receipt, profile } = turn;
  const taskException =
    "taskId" in turn.scope && turn.scope.taskException === true;
  const taskHref = sameProjectTask(base, turn.taskHref);
  const target = `${endpoint}/turns/${encodeURIComponent(receipt.turnId)}`;
  const context = {
    endpoint: target,
    model: profile.model,
    ordinal: turn.ordinal,
    onUnavailable,
  };

  useEffect(() => () => stop.current?.abort(), []);

  async function cancel(): Promise<void> {
    if (stop.current) return;
    const controller = new AbortController();

    stop.current = controller;
    setStopping(true);
    setIssue(null);
    try {
      const result = await conversationCommand(
        target + "/cancel",
        { expectedVersion: version },
        controller.signal,
      );

      if (controller.signal.aborted) return;
      if (!result.ok && result.error === "unavailable") return onUnavailable();
      if (result.ok || result.error === "stale") return reload();
      setIssue(result.error === "uncertain" ? "failed" : result.error);
    } finally {
      stop.current = null;
      if (!controller.signal.aborted) setStopping(false);
    }
  }

  return (
    <article
      className="space-y-3 rounded-xl border border-line bg-paper p-4 wrap-anywhere"
      data-testid="conversation-turn"
    >
      <header className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <h2 className="font-semibold">{t("turn", { number: turn.ordinal })}</h2>
        <LocalTime iso={turn.createdAt} />
      </header>
      <ScopeLabel scope={turn.scope} />
      {taskException ? (
        <div className="space-y-1 text-sm">
          <strong>{t("taskException")}</strong>
          <p>{t("taskExceptionHint")}</p>
          {taskHref ? (
            <Link className="underline" href={taskHref} prefetch={false}>
              {t("openTask")}
            </Link>
          ) : null}
        </div>
      ) : null}
      <p className="whitespace-pre-wrap">{turn.question}</p>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <div className="flex flex-wrap items-center gap-2" role="status">
          <StatusChip
            casing="normal"
            tone={dispositionTone(receipt.disposition)}
          >
            {t(`status.${receipt.disposition}`)}
          </StatusChip>
          {!receipt.released && receipt.stopRequested ? (
            <span>{t("stopping")}</span>
          ) : null}
          {!receipt.released &&
          !["queued", "running", "reconciliation_required"].includes(
            receipt.disposition,
          ) ? (
            <span>{t("releasing")}</span>
          ) : null}
        </div>
        {turn.actions.includes("cancel") && !receipt.stopRequested ? (
          <Button
            data-testid="conversation-stop"
            disabled={stopping}
            size="sm"
            onClick={() => void cancel()}
          >
            {t("stop")}
          </Button>
        ) : null}
      </div>
      {issue ? <p role="alert">{t(`error.${issue}`)}</p> : null}
      {receipt.disposition === "answered" && turn.answer?.version === 1 ? (
        <ConversationAnswer
          answer={
            taskException ? { ...turn.answer, suggestions: [] } : turn.answer
          }
          context={context}
        />
      ) : null}
      <details className="text-sm text-mute">
        <summary className="cursor-pointer" data-testid="conversation-context">
          {t("context")}
        </summary>
        <p>
          {[
            profile.agentId,
            profile.definitionRevision,
            profile.runnerId,
            t("configured"),
            profile.model,
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
        <ul>
          {turn.sources.map((source) => (
            <li key={source.handle}>
              <SourceButton
                citation={{ handle: source.handle, span: null }}
                context={context}
              />{" "}
              · {t(`source.${source.kind}`)} ·{" "}
              <EvidenceLabel token={source.label} />
              {source.revision ? (
                <>
                  {" "}
                  <code title={source.revision}>
                    {compactId(source.revision)}
                  </code>
                </>
              ) : null}
            </li>
          ))}
        </ul>
        {turn.limitations.map((limit) => (
          <p key={limit}>
            <EvidenceLabel token={limit} />
          </p>
        ))}
      </details>
      {!taskException && turn.actions.includes("preview_change") ? (
        <AgentConversationChanges
          base={base}
          context={context}
          sources={turn.sources}
        />
      ) : null}
      {turn.actions.includes("retry") && receipt.released ? (
        <details className="space-y-3 text-sm">
          <summary className="cursor-pointer font-semibold">
            {t("retry")}
          </summary>
          <ConversationComposer
            base={base}
            position={{
              conversationId,
              expectedVersion: version,
              retryOfTurnId: receipt.turnId,
            }}
            scope={turn.scope}
            onSent={reload}
            onUnavailable={onUnavailable}
          />
        </details>
      ) : null}
    </article>
  );
}

export function ThreadStateAction({
  detail,
  endpoint,
  reload,
  onUnavailable,
}: {
  detail: ProjectAgentConversationDetail;
  endpoint: string;
  reload: () => void;
  onUnavailable: () => void;
}): ReactElement | null {
  const t = useTranslations("agentActivity.conversation");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ConversationFailure | null>(null);
  const active = useRef<AbortController | null>(null);

  useEffect(() => () => active.current?.abort(), []);
  const action = detail.actions.find((a) => a === "archive" || a === "reopen");

  if (!action) return null;
  async function change(): Promise<void> {
    if (active.current) return;
    const controller = new AbortController();

    active.current = controller;
    setBusy(true);
    setError(null);
    try {
      const result = await conversationCommand(
        endpoint,
        { action, expectedVersion: detail.conversation.version },
        controller.signal,
        { method: "PATCH" },
      );

      if (controller.signal.aborted) return;
      if (!result.ok && result.error === "unavailable") return onUnavailable();
      if (result.ok || result.error === "stale" || result.error === "uncertain")
        return reload();
      setError(result.error);
    } finally {
      active.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return (
    <div>
      <Button
        data-testid={"conversation-" + action}
        disabled={busy}
        size="sm"
        onClick={() => void change()}
      >
        {t(action)}
      </Button>
      {error ? <p role="alert">{t(`error.${error}`)}</p> : null}
    </div>
  );
}
