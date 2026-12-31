"use client";

import type { ReactElement } from "react";
import type { ProjectAgentConversationDetail } from "@/lib/agent-conversations/projection";
import type { ConversationScope } from "@/lib/agent-conversations/inputs";
import type { RunStreamLifecycleEvent } from "@/lib/run-stream-controller";

import { useTranslations } from "next-intl";
import Link from "next/link";
import { useEffect, useState } from "react";

import { RunStreamLiveness } from "@/components/feedback/run-stream-liveness";
import { Button } from "@/components/ui/button";
import { StatusChip, type StatusChipTone } from "@/components/ui/status-chip";
import {
  advanceRunStreamLifecycle,
  initialRunStreamLifecycle,
  reconnectDelayMs,
} from "@/lib/run-stream-controller";
import {
  isDocumentHidden,
  subscribeDocumentVisibility,
} from "@/lib/sse-visibility";
import { useLatestRef } from "@/lib/use-latest-ref";

import {
  ConversationTurnView,
  ThreadStateAction,
} from "./agent-conversation-turn";
import { ConversationComposer } from "./conversation-composer";
import { ConversationEntry } from "./conversation-entry";
import { useAgentWorkRead } from "./use-agent-work-read";

const MAX_CONVERSATION_TURNS = 64;

function attachmentTone(state: string): StatusChipTone {
  if (state === "attached") return "good";
  if (state === "deleted") return "danger";

  return "attention";
}

function nextConversationScope(
  scope: ConversationScope | undefined,
): ConversationScope {
  if (!scope) return { kind: "general" };
  if ("taskId" in scope) {
    const { taskException: _omit, ...clean } = scope;

    return clean;
  }

  return scope;
}

/** Only authorized GETs carry content. Never project a reply from event data. */
function usePrivateStream(
  endpoint: string,
  version: string | undefined,
  reload: () => void,
) {
  const cursor = useLatestRef(version);
  const enabled = version !== undefined;
  const [manual, setManual] = useState(0);
  const [liveness, setLiveness] = useState(initialRunStreamLifecycle.kind);

  useEffect(() => {
    if (!enabled) return;
    let lifecycle = initialRunStreamLifecycle;
    let timer: number | undefined;
    let active: EventSource | undefined;

    function advance(event: RunStreamLifecycleEvent): void {
      lifecycle = advanceRunStreamLifecycle(lifecycle, event);
      setLiveness(lifecycle.kind);
    }
    function close(): void {
      window.clearTimeout(timer);
      active?.close();
      active = undefined;
    }
    function connect(): void {
      if (!cursor.current || isDocumentHidden() || active) return;
      const source = new EventSource(
        `${endpoint}/stream?lastEventId=${encodeURIComponent(cursor.current)}`,
      );
      active = source;
      const wake = () => {
        if (active === source) reload();
      };

      source.addEventListener("open", () => {
        if (active === source) advance("opened");
      });
      source.addEventListener("conversation.changed", wake);
      source.addEventListener("conversation.reset", wake);
      source.addEventListener("error", () => {
        if (active !== source) return;
        close();
        reload();
        const delay = reconnectDelayMs(lifecycle.retryAttempt);

        advance("unexpected_close");
        if (delay !== null) {
          timer = window.setTimeout(() => {
            advance("retrying");
            connect();
          }, delay);
        }
      });
    }

    advance("manual_reconnect");
    connect();
    const unsubscribe = subscribeDocumentVisibility({
      onHide: close,
      onShow: () => {
        close();
        advance("manual_reconnect");
        reload();
        connect();
      },
    });

    return () => {
      unsubscribe();
      close();
    };
  }, [endpoint, enabled, cursor, reload, manual]);

  return {
    liveness,
    reconnect: () => {
      setManual((generation) => generation + 1);
      reload();
    },
  };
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
  // Private threads own a dedicated SSE stream and opt out of global pageTick resets.
  const activity = useTranslations("agentActivity");
  const result = useAgentWorkRead<ProjectAgentConversationDetail>(
    endpoint + "?limit=64",
    undefined,
    undefined,
    { listenToPageTick: false },
  );
  const detail = result.staleValue;
  const { liveness, reconnect } = usePrivateStream(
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
      <section aria-busy="true" className="mx-auto max-w-3xl space-y-4">
        <p className="text-sm text-mute" role="status">
          {t("loading")}
        </p>
        <div className="h-20 animate-pulse rounded-xl border border-line/60 bg-ivory" />
        <div className="h-32 animate-pulse rounded-xl border border-line/60 bg-ivory" />
      </section>
    ) : (
      <div className="mx-auto max-w-3xl space-y-3">
        <p role="alert">{t("error.failed")}</p>
        <Button onClick={reconnect}>{t("reconnect")}</Button>
      </div>
    );
  const { conversation, turns } = detail;
  const latest = turns.items.at(-1);
  const reachedLimit =
    turns.items.length >= MAX_CONVERSATION_TURNS &&
    !detail.actions.includes("append") &&
    !conversation.readOnly;

  return (
    <section
      aria-busy={result.refreshing}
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
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm text-mute">
            {t("private")} · {conversation.agentId}
          </p>
          <RunStreamLiveness
            labels={{
              disconnected: t("disconnected"),
              live: t("live"),
              reconnect: t("reconnect"),
              reconnecting: t("reconnecting"),
            }}
            liveness={liveness}
            onReconnect={reconnect}
          />
        </div>
        {result.kind === "error" ? (
          <div
            className="flex items-center gap-2"
            data-testid="conversation-refresh-error"
          >
            <p role="alert">{t("error.failed")}</p>
            <Button size="sm" onClick={result.retry}>
              {activity("refresh")}
            </Button>
          </div>
        ) : null}
        <h1 className="text-xl font-semibold">{conversation.label}</h1>
        <div className="flex flex-wrap items-center gap-2">
          <StatusChip
            casing="normal"
            tone={attachmentTone(conversation.attachmentState)}
          >
            {t(`attachment.${conversation.attachmentState}`)}
          </StatusChip>
          {conversation.archivedAt ? (
            <StatusChip casing="normal" tone="neutral">
              {t("archived")}
            </StatusChip>
          ) : null}
          {conversation.readOnly ? (
            <StatusChip casing="normal" tone="attention">
              {t("readOnly")}
            </StatusChip>
          ) : null}
          {latest?.profile.model ? (
            <span className="text-xs text-mute">
              {latest.profile.runnerId} · {t("configured")} ·{" "}
              <code>{latest.profile.model}</code>
            </span>
          ) : null}
        </div>
        <ThreadStateAction
          detail={detail}
          endpoint={endpoint}
          reload={result.retry}
          onUnavailable={result.revoke}
        />
      </header>
      {turns.items.map((turn) => (
        <ConversationTurnView
          key={turn.receipt.turnId}
          base={base}
          conversationId={conversationId}
          endpoint={endpoint}
          reload={result.retry}
          onUnavailable={result.revoke}
          turn={turn}
          version={conversation.version}
        />
      ))}
      {latest && detail.actions.includes("append") && !conversation.readOnly ? (
        <ConversationComposer
          key={conversationId}
          base={base}
          position={{ conversationId, expectedVersion: conversation.version }}
          scope={latest.scope}
          onSent={result.retry}
          onUnavailable={result.revoke}
        />
      ) : null}
      {reachedLimit ? (
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-ivory p-4 text-sm"
          data-testid="conversation-turn-limit"
        >
          <p className="m-0" role="status">
            {t("error.threadFull")}
          </p>
          <ConversationEntry
            base={base}
            label={t("startNew")}
            onUnavailable={result.revoke}
            scope={nextConversationScope(latest?.scope)}
          />
        </div>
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
