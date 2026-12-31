"use client";

import type { ReactElement } from "react";
import type { ConversationScope } from "@/lib/agent-conversations/inputs";

import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { useLayoutEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { ModalSurface } from "@/components/ui/modal";

import { ConversationComposer } from "./conversation-composer";

export function ConversationEntry({
  base,
  scope,
  id,
  label,
  beforeLeaving,
  onUnavailable,
}: {
  base: string;
  scope: ConversationScope;
  id?: string;
  label?: string;
  beforeLeaving?: () => void;
  onUnavailable?: () => void;
}): ReactElement {
  const t = useTranslations("agentActivity.conversation");
  const router = useRouter();
  const [opened, setOpened] = useState(false);
  const [busy, setBusy] = useState(false);
  const title = label ?? t(`entry.${scope.kind}`);

  useLayoutEffect(() => {
    if (!id || beforeLeaving || window.history.state?.discussionFocus !== id)
      return;
    const state = { ...window.history.state };
    delete state.discussionFocus;
    window.history.replaceState(state, "");
    const trigger = document.getElementById(id);
    const disclosure = trigger?.closest("details");
    if (disclosure) disclosure.open = true;
    trigger?.focus();
  }, [id, beforeLeaving]);

  return (
    <>
      <Button
        data-testid={`conversation-entry-${scope.kind}`}
        id={id}
        size="sm"
        onClick={() => setOpened(true)}
      >
        {title}
      </Button>
      {opened ? (
        <ModalSurface
          isOpen
          busy={busy}
          closeLabel={t("close")}
          subtitle={t("private")}
          title={title}
          onClose={() => setOpened(false)}
        >
          <ConversationComposer
            key={JSON.stringify([base, scope])}
            base={base}
            scope={scope}
            onBusy={setBusy}
            onSent={(conversationId) => {
              if (beforeLeaving) beforeLeaving();
              else if (id)
                window.history.replaceState(
                  { ...window.history.state, discussionFocus: id },
                  "",
                );
              setOpened(false);
              router.push(
                `${base}/conversations/${encodeURIComponent(conversationId)}`,
              );
            }}
            onUnavailable={() => {
              setOpened(false);
              if (onUnavailable) onUnavailable();
              else router.refresh?.();
            }}
          />
        </ModalSurface>
      ) : null}
    </>
  );
}
