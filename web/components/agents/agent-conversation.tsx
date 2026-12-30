"use client";

import type { ReactElement } from "react";
import type { ProjectAgentConversationDetail } from "@/lib/agent-conversations/projection";
import type { ConversationFailure } from "./conversation-request";

import { useTranslations } from "next-intl";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { LocalTime } from "@/components/ui/local-time";
import { useLatestRef } from "@/lib/use-latest-ref";

import { ConversationAnswer } from "./conversation-answer";
import { ScopeLabel } from "./conversation-composer";
import { conversationCommand } from "./conversation-request";
import { useAgentWorkRead } from "./use-agent-work-read";

type Turn = ProjectAgentConversationDetail["turns"]["items"][number];

/** Only authorized GETs carry content. Never project a reply from event data. */
function usePrivateStream(
  endpoint: string,
  version: string | undefined,
  reload: () => void,
) {
  const latest = useLatestRef(reload);
  const [interrupted, setInterrupted] = useState(false);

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
  turn,
  endpoint,
  version,
  reload,
}: {
  turn: Turn;
  endpoint: string;
  version: string;
  reload: () => void;
}): ReactElement {
  const t = useTranslations("agentActivity.conversation");
  const [issue, setIssue] = useState<ConversationFailure | null>(null);
  const [stopping, setStopping] = useState(false);
  const stop = useRef<AbortController | null>(null);
  const { receipt, profile } = turn;
  const target = `${endpoint}/turns/${encodeURIComponent(receipt.turnId)}`;
  const current = useLatestRef(reload);
  const [invalidate] = useState(() => () => current.current());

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
          answer={turn.answer}
          endpoint={target}
          onUnavailable={invalidate}
        />
      ) : null}
      <details className="text-sm text-mute">
        <summary className="cursor-pointer">{t("context")}</summary>
        <p>
          {profile.agentId} · {profile.definitionRevision} · {profile.runnerId}{" "}
          · {profile.model}
        </p>
        <ul>
          {turn.sources.map((source) => (
            <li key={source.handle}>
              {source.handle} · {t(`source.${source.kind}`)} · {source.label}{" "}
              {source.revision}
            </li>
          ))}
        </ul>
        {turn.limitations.map((limit) => (
          <p key={limit}>{limit}</p>
        ))}
      </details>
    </article>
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

  if (result.kind === "unavailable")
    return <p role="alert">{t("error.unavailable")}</p>;
  if (!detail)
    return result.kind === "pending" ? (
      <p role="status">{t("loading")}</p>
    ) : (
      <Button onClick={reconnect}>{t("reconnect")}</Button>
    );
  const { conversation, turns } = detail;

  return (
    <section
      className="mx-auto max-w-3xl space-y-5"
      data-testid="conversation-thread"
    >
      <Link className="text-sm text-mute underline" href={base}>
        {t("back")}
      </Link>
      <header className="space-y-2 wrap-anywhere">
        <p className="text-sm text-mute">
          {t("private")} · {conversation.agentId}
        </p>
        <h1 className="text-xl font-semibold">{conversation.label}</h1>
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
          endpoint={endpoint}
          reload={result.retry}
          turn={turn}
          version={conversation.version}
        />
      ))}
    </section>
  );
}
