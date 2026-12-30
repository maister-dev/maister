"use client";

import type { ReactElement } from "react";
import type { ConversationScope } from "@/lib/agent-conversations/inputs";

import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { useState } from "react";

import { useSharedAttentionStream } from "@/components/attention/attention-stream-provider";
import { Button } from "@/components/ui/button";
import { ModalSurface } from "@/components/ui/modal";

import { ConversationComposer } from "./conversation-composer";

export function ConversationEntry({
  base,
  scope,
  id,
  beforeLeaving,
  onUnavailable,
}: {
  base: string;
  scope: ConversationScope;
  id?: string;
  beforeLeaving?: () => void;
  onUnavailable?: () => void;
}): ReactElement {
  const t = useTranslations("agentActivity.conversation");
  const router = useRouter();
  const [opened, setOpened] = useState(false);
  const [busy, setBusy] = useState(false);
  const { pageTick } = useSharedAttentionStream();
  const title = t(`entry.${scope.kind}`);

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
            key={JSON.stringify([base, scope, pageTick])}
            base={base}
            scope={scope}
            onBusy={setBusy}
            onSent={(conversationId) => {
              beforeLeaving?.();
              setOpened(false);
              router.push(
                `${base}/conversations/${encodeURIComponent(conversationId)}`,
              );
            }}
            onUnavailable={onUnavailable}
          />
        </ModalSurface>
      ) : null}
    </>
  );
}
