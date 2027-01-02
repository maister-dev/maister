"use client";

import type { View } from "./agent-memory-requests";

import Link from "next/link";
import { useState } from "react";
import { useTranslations } from "next-intl";

import {
  displayIssue,
  memoryAccessDenied,
  vaultRequest,
} from "./agent-memory-requests";

import { Button } from "@/components/ui/button";
import { TextField } from "@/components/ui/text-field";
import { SelectField } from "@/components/ui/select-field";

export type MemoryPromotionTarget = Readonly<{
  kind: "brain" | "knowledge";
  ownerKind: "project" | "company";
  ownerId: string;
  label: string;
}>;
type Receipt = Readonly<{
  operationId: string;
  proposalId: string;
  proposalHref: string;
}>;

function targetValue(target: MemoryPromotionTarget): string {
  return `${target.kind}:${target.ownerKind}:${target.ownerId}`;
}

export function AgentMemoryPromotion({
  api,
  note,
  targets,
  onUnavailable,
}: {
  onUnavailable: () => void;
  api: string;
  note: Extract<View, { kind: "note" }>;
  targets: readonly MemoryPromotionTarget[];
}) {
  const t = useTranslations("agentVault");
  const [open, setOpen] = useState(false);
  const [selection, setSelection] = useState("");
  const [targetError, setTargetError] = useState(false);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [receipt, setReceipt] = useState<Receipt>();
  const [failure, setFailure] = useState<"conflict" | "promotionFailed">();
  const chosen = targets.find((target) => targetValue(target) === selection);

  async function submit() {
    if (busy) return;
    if (!chosen) {
      setTargetError(true);

      return;
    }
    setTargetError(false);
    setBusy(true);
    setFailure(undefined);
    const command =
      body ??
      JSON.stringify({
        path: note.path,
        ifRevisionId: note.revisionId,
        ifHash: note.hash,
        requestKey: crypto.randomUUID(),
        ...(title.trim() && { title: title.trim() }),
        target: {
          kind: chosen.kind,
          ownerKind: chosen.ownerKind,
          ownerId: chosen.ownerId,
        },
      });

    setBody(command);
    try {
      setReceipt(
        await vaultRequest<Receipt>(`${api}/promote`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: command,
        }),
      );
    } catch (error) {
      const issue = displayIssue(error);
      if (memoryAccessDenied(issue)) return onUnavailable();
      setFailure(issue.code === "CONFLICT" ? "conflict" : "promotionFailed");
    } finally {
      setBusy(false);
    }
  }

  if (!open)
    return (
      <Button size="sm" variant="secondary" onPress={() => setOpen(true)}>
        {t("promote")}
      </Button>
    );
  if (receipt)
    return (
      <div className="space-y-2 rounded border border-line p-3" role="status">
        <p>{t("promotionPending")}</p>
        <Link className="underline" href={receipt.proposalHref}>
          {t("openPromotion")}
        </Link>
      </div>
    );

  return (
    <form
      className="space-y-3 rounded border border-line p-3"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <SelectField
        required
        disabled={busy}
        errorMessage={targetError ? t("choosePromotionTarget") : undefined}
        label={t("promotionTarget")}
        options={[
          { value: "", label: t("choosePromotionTarget") },
          ...targets.map((target) => ({
            value: targetValue(target),
            label: `${target.label} · ${t(target.kind === "brain" ? "promoteBrain" : "promoteKnowledge")}`,
          })),
        ]}
        value={selection}
        onChange={(value) => {
          setSelection(value);
          setTargetError(false);
          setBody(undefined);
        }}
      />
      <TextField
        disabled={busy}
        label={t("promotionTitle")}
        maxLength={256}
        value={title}
        onChange={(value) => {
          setTitle(value);
          setBody(undefined);
        }}
      />
      <p className="break-all font-mono text-xs">
        {note.path} · {note.revisionId} · {note.hash}
      </p>
      <blockquote className="max-h-32 overflow-auto whitespace-pre-wrap break-words text-sm">
        {note.content.slice(0, 512)}
      </blockquote>
      {chosen ? (
        <p className="text-sm">
          {t(
            chosen.kind === "brain"
              ? "brainPromotionEffect"
              : "knowledgePromotionEffect",
          )}
        </p>
      ) : null}
      {failure ? <p role="alert">{t(failure)}</p> : null}
      <div className="flex flex-wrap gap-2">
        <Button
          isDisabled={busy || failure === "conflict"}
          isPending={busy}
          size="sm"
          type="submit"
        >
          {t("submitPromotion")}
        </Button>
        <Button
          isDisabled={busy}
          size="sm"
          variant="secondary"
          onPress={() => setOpen(false)}
        >
          {t("cancel")}
        </Button>
      </div>
    </form>
  );
}
