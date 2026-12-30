"use client";

import type { ReactElement } from "react";
import type { ProjectAgentConversationDetail } from "@/lib/agent-conversations/projection";
import type { ConversationFailure } from "./conversation-request";

import { useTranslations } from "next-intl";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { LocalTime } from "@/components/ui/local-time";
import { useLatestRef } from "@/lib/use-latest-ref";

import { ConversationAnswer, SourceButton } from "./conversation-answer";
import { AgentConversationChanges } from "./agent-conversation-changes";
import { ConversationComposer, ScopeLabel } from "./conversation-composer";
import { EvidenceLabel } from "./conversation-evidence-label";
import { conversationCommand } from "./conversation-request";
import { useAgentWorkRead } from "./use-agent-work-read";

type Turn = ProjectAgentConversationDetail["turns"]["items"][number];

function sameProjectTask(
  base: string,
  href: string | undefined,
): string | null {
  const project = href?.match(/^(\/projects\/[^/\\]+)\/tasks\/[1-9]\d*$/u)?.[1];

  return href && project && base.startsWith(project + "/agents/") ? href : null;
}

/** Only authorized GETs carry content. Never project a reply from event data. */
function usePrivateStream(
  endpoint: string,
  version: string | undefined,
  reload: () => void,
) {
  const latest = useLatestRef(reload);
  const [interrupted, setInterrupted] = useState(false);

  useEffect(() => {
    if (!interrupted || !version) return;
    const timer = window.setTimeout(() => setInterrupted(false), 5000);

    return () => window.clearTimeout(timer);
  }, [interrupted, version]);

  useEffect(() => {
    if (!version || interrupted) return;
    const source = new EventSource(
      `${endpoint}/stream?lastEventId=${encodeURIComponent(version)}`,
    );
    const wake = () => latest.current();
    const disconnect = () => {
      source.close();
      setInterrupted(true);
      wake();
    };

    source.addEventListener("conversation.changed", wake);
    source.addEventListener("conversation.reset", wake);
    source.addEventListener("error", disconnect);

    return () => {
      source.removeEventListener("conversation.changed", wake);
      source.removeEventListener("conversation.reset", wake);
      source.removeEventListener("error", disconnect);
      source.close();
    };
  }, [endpoint, version, interrupted, latest]);

  return {
    interrupted,
    reconnect: () => {
      setInterrupted(false);
      reload();
    },
  };
}

function TurnView({
  base,
  conversationId,
  turn,
  endpoint,
  version,
  reload,
}: {
  turn: Turn;
  base: string;
  conversationId: string;
  endpoint: string;
  version: string;
  reload: () => void;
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
  const current = useLatestRef(reload);
  const invalidate = useCallback(() => current.current(), [current]);
  const context = {
    endpoint: target,
    model: profile.model,
    ordinal: turn.ordinal,
    onUnavailable: invalidate,
  };

  useEffect(() => () => stop.current?.abort(), []);

  async function cancel(): Promise<void> {
    if (stop.current) return;
    const controller = new AbortController();

    stop.current = controller;
    setStopping(true);
    const result = await conversationCommand(
      target + "/cancel",
      { expectedVersion: version },
      controller.signal,
    );

    if (controller.signal.aborted) return;
    stop.current = null;
    if (result.ok || result.error === "unavailable" || result.error === "stale")
      return reload();
    setIssue(result.error === "uncertain" ? "failed" : result.error);
    setStopping(false);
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
      <div className="flex flex-wrap items-center gap-2 text-sm" role="status">
        <span>{t(`status.${receipt.disposition}`)}</span>
        {!receipt.released && receipt.stopRequested ? (
          <span>{t("stopping")}</span>
        ) : null}
        {!receipt.released &&
        !["queued", "running", "reconciliation_required"].includes(
          receipt.disposition,
        ) ? (
          <span>{t("releasing")}</span>
        ) : null}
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
          {profile.agentId} · {profile.definitionRevision} · {profile.runnerId}{" "}
          · {t("configured")} · {profile.model}
        </p>
        <ul>
          {turn.sources.map((source) => (
            <li key={source.handle}>
              <SourceButton
                citation={{ handle: source.handle, span: null }}
                context={context}
              />{" "}
              · {t(`source.${source.kind}`)} ·{" "}
              <EvidenceLabel token={source.label} /> {source.revision}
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
          key={version}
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
            onUnavailable={reload}
          />
        </details>
      ) : null}
    </article>
  );
}

function ThreadStateAction({
  detail,
  endpoint,
  reload,
}: {
  detail: ProjectAgentConversationDetail;
  endpoint: string;
  reload: () => void;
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
    const result = await conversationCommand(
      endpoint,
      { action, expectedVersion: detail.conversation.version },
      controller.signal,
      { method: "PATCH" },
    );

    if (controller.signal.aborted) return;
    active.current = null;
    if (
      result.ok ||
      result.error === "unavailable" ||
      result.error === "stale" ||
      result.error === "uncertain"
    )
      return reload();
    setError(result.error);
    setBusy(false);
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

export function AgentConversation({
  base,
  conversationId,
}: {
  base: string;
  conversationId: string;
}): ReactElement {
  const t = useTranslations("agentActivity.conversation");
  const endpoint = `/api${base}/conversations/${encodeURIComponent(conversationId)}`;
  // The contract caps a thread at 64 turns. Request one current snapshot.
  const result = useAgentWorkRead<ProjectAgentConversationDetail>(
    endpoint + "?limit=64",
  );
  const detail = result.kind === "ready" ? result.value : null;
  const { interrupted, reconnect } = usePrivateStream(
    endpoint,
    detail?.conversation.version,
    result.retry,
  );

  useEffect(() => {
    const id = window.history.state?.conversationFocus;

    if (!detail || typeof id !== "string" || !id.startsWith("conversation-"))
      return;
    const frame = requestAnimationFrame(() => {
      const state = { ...window.history.state };

      delete state.conversationFocus;
      window.history.replaceState(state, "");
      const node = document.getElementById(id);
      const details = node?.closest("details");

      if (details) details.open = true;
      node?.focus();
    });

    return () => cancelAnimationFrame(frame);
  }, [detail]);

  if (result.kind === "unavailable")
    return <p role="alert">{t("error.unavailable")}</p>;
  if (!detail)
    return result.kind === "pending" ? (
      <p role="status">{t("loading")}</p>
    ) : (
      <Button onClick={reconnect}>{t("reconnect")}</Button>
    );
  const { conversation, turns } = detail;
  const latest = turns.items.at(-1);

  return (
    <section
      className="mx-auto max-w-3xl space-y-5"
      data-testid="conversation-thread"
    >
      <Link
        className="text-sm text-mute underline"
        href={base + "?tab=conversations"}
      >
        {t("back")}
      </Link>
      <header className="space-y-2 wrap-anywhere">
        <p className="text-sm text-mute">
          {t("private")} · {conversation.agentId}
        </p>
        <h1 className="text-xl font-semibold">{conversation.label}</h1>
        <ThreadStateAction
          detail={detail}
          endpoint={endpoint}
          reload={result.retry}
        />
        {conversation.readOnly ? (
          <p>
            {t("readOnly")} · {t(`attachment.${conversation.attachmentState}`)}
          </p>
        ) : null}
        {interrupted ? (
          <p role="status">
            {t("disconnected")}{" "}
            <Button onClick={reconnect}>{t("reconnect")}</Button>
          </p>
        ) : null}
      </header>
      {turns.items.map((turn) => (
        <TurnView
          key={turn.receipt.turnId}
          base={base}
          conversationId={conversationId}
          endpoint={endpoint}
          reload={result.retry}
          turn={turn}
          version={conversation.version}
        />
      ))}
      {latest && detail.actions.includes("append") && !conversation.readOnly ? (
        <ConversationComposer
          key={JSON.stringify([conversationId, conversation.version])}
          base={base}
          position={{ conversationId, expectedVersion: conversation.version }}
          scope={latest.scope}
          onSent={result.retry}
          onUnavailable={result.retry}
        />
      ) : null}
      <nav aria-label={t("workflows")} className="flex flex-wrap gap-4 text-sm">
        <Link className="underline" href={base + "?tab=work"}>
          {t("work")}
        </Link>
        <Link className="underline" href={base + "?tab=memory"}>
          {t("memoryLink")}
        </Link>
        <Link className="underline" href={base + "?tab=definition"}>
          {t("definition")}
        </Link>
      </nav>
    </section>
  );
}
