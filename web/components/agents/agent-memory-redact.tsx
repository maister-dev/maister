"use client";

import { useTranslations } from "next-intl";
import { useState } from "react";

import {
  displayIssue,
  memoryAccessDenied,
  vaultRequest,
} from "./agent-memory-requests";

import { ModalSurface } from "@/components/ui/modal";
import { TextField } from "@/components/ui/text-field";
import { Button } from "@/components/ui/button";

export function AgentMemoryRedact({
  revisionId,
  onRedacted,
  onUnavailable,
}: {
  onUnavailable: () => void;
  revisionId: string;
  onRedacted: () => void;
}) {
  const t = useTranslations("agentVault");
  const [requestKey, setRequestKey] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  async function submit() {
    if (!requestKey || !reason.trim()) return;
    setBusy(true);
    setFailed(false);
    try {
      await vaultRequest(
        `/api/agent-memory/revisions/${encodeURIComponent(revisionId)}/redact`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ reason, requestKey }),
        },
      );
      setRequestKey(null);
      onRedacted();
    } catch (error) {
      const issue = displayIssue(error);
      if (memoryAccessDenied(issue)) return onUnavailable();
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button
        size="sm"
        variant="secondary"
        onPress={() => {
          setRequestKey(crypto.randomUUID());
          setReason("");
          setFailed(false);
        }}
      >
        {t("redact")}
      </Button>
      <ModalSurface
        busy={busy}
        closeLabel={t("cancel")}
        footer={
          <Button
            disabled={busy || !reason.trim()}
            variant="danger"
            onPress={() => void submit()}
          >
            {t("redact")}
          </Button>
        }
        isOpen={requestKey !== null}
        size="lg"
        title={t("redact")}
        onClose={() => setRequestKey(null)}
      >
        <p>{t("redactConfirm")}</p>
        <TextField
          disabled={busy}
          label={t("redactReason")}
          maxLength={1024}
          value={reason}
          onChange={(value) => setReason(value)}
        />
        {failed ? <p role="alert">{t("loadError")}</p> : null}
      </ModalSurface>
    </>
  );
}
