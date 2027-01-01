"use client";

import type { ReactElement } from "react";
import type {
  AgentConversationChangesProps,
  ChangeErrorKind,
  ChangeReview,
} from "./agent-conversation-change-editor";

import { useTranslations } from "next-intl";
import { useId, useLayoutEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";

import { ChangeEditor } from "./agent-conversation-change-editor";

/** Local drafts survive non-revoking refreshes and wipe immediately when the thread unmounts on revocation. */
export function AgentConversationChanges(
  props: AgentConversationChangesProps,
): ReactElement | null {
  const t = useTranslations("agentChange");
  const [open, setOpen] = useState(false);
  const [retainedConfirm, setRetainedConfirm] = useState<{
    review: ChangeReview;
    error: ChangeErrorKind;
  } | null>(null);
  const openerId = useId();
  const restore = useRef(false);

  useLayoutEffect(() => {
    if (open || !restore.current) return;
    restore.current = false;
    document.getElementById(openerId)?.focus();
  }, [open, openerId]);

  return open ? (
    <ChangeEditor
      {...props}
      retainedConfirm={retainedConfirm}
      onDismiss={() => {
        restore.current = true;
        setOpen(false);
      }}
      onRetainedConfirmChange={setRetainedConfirm}
    />
  ) : (
    <Button
      data-testid="conversation-change-open"
      id={openerId}
      size="sm"
      onClick={() => setOpen(true)}
    >
      {retainedConfirm ? t("retry") : t("open")}
    </Button>
  );
}
