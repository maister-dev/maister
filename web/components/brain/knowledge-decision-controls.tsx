"use client";

import type { ReactElement } from "react";
import type { DirectKnowledgeEditorProps } from "./direct-knowledge-editor";
import type { KnowledgeDelivery } from "./knowledge-client";
import type { DirectKnowledgeOwnerChoice } from "@/lib/brain/knowledge-owner-selection";
import type { KnowledgeRecordDto } from "@/lib/brain/knowledge-read-types";
import type { Owner } from "@/lib/company/types";

import {
  CheckCircleIcon,
  ExclamationTriangleIcon,
  PencilSquareIcon,
  PlusIcon,
} from "@heroicons/react/24/outline";
import { useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { useTranslations } from "next-intl";

import {
  knowledgeDeliveryKey,
  sendKnowledgeRequest,
  knowledgeClientErrorKey,
} from "./knowledge-client";

import { knowledgeOwnerValue } from "@/lib/brain/knowledge-owner-selection";
import { DirectKnowledgeEditor } from "@/components/brain/direct-knowledge-editor";
import { LibrarianMemoryDialog } from "@/components/librarian/librarian-memory-dialog";
import { Tabs } from "@/components/navigation/tabs";
import { TextareaField } from "@/components/ui/text-field";
import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { ModalSurface } from "@/components/ui/modal";
import { knowledgeRecordSchema } from "@/lib/brain/knowledge-read-types";
import { knowledgeMutationReceiptSchema } from "@/lib/brain/knowledge-write-types";
import { useFeedback } from "@/components/feedback/feedback-provider";
import { ConfirmDialog } from "@/components/feedback/confirm-dialog";

export function KnowledgeConfirmation({
  record,
}: {
  record: KnowledgeRecordDto;
}): ReactElement {
  const t = useTranslations("knowledge");
  const router = useRouter();
  const feedback = useFeedback();
  const delivery = useRef<KnowledgeDelivery | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [selected, setSelected] = useState<readonly string[]>([]);
  const [revoking, setRevoking] = useState(false);
  const supporting = record.evidence.flatMap((entry) =>
    "witness" in entry &&
    entry.relation === "supports" &&
    entry.witness.availability === "available"
      ? [entry.witness]
      : [],
  );

  async function decide(decision: "confirm" | "revoke"): Promise<void> {
    if (busy) return;
    const input = {
      expectedRevision: record.revision,
      decision,
      witnessIds: decision === "confirm" ? selected : [],
      reason,
    };
    const idempotencyKey = knowledgeDeliveryKey(delivery, input);

    setBusy(true);
    setError(null);
    try {
      await sendKnowledgeRequest(
        `/api/knowledge/${encodeURIComponent(record.id)}/confirmations`,
        "POST",
        { ...input, idempotencyKey },
        knowledgeMutationReceiptSchema,
      );
      feedback.success({ message: t("title"), mutationId: idempotencyKey });
      setRevoking(false);
      router.refresh();
    } catch (failure) {
      const message = t(knowledgeClientErrorKey(failure));

      setError(message);
      feedback.error({ message, mutationId: idempotencyKey });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3">
      <p className="text-sm text-mute">{t("publicationSeparate")}</p>
      <fieldset className="space-y-2" disabled={busy}>
        <legend className="text-sm font-semibold">
          {t("confirmationEvidence")}
        </legend>
        {supporting.map((witness) => (
          <CheckboxField
            key={witness.id}
            isSelected={selected.includes(witness.id)}

            onChange={(checked) =>
              setSelected((current) =>
                checked
                  ? [...current, witness.id]
                  : current.filter((id) => id !== witness.id),
              )
            }
          >
            <span>
              {t("useWitness")}
              <span className="block break-all font-mono text-xs text-mute">
                {witness.sourceVersion} · {witness.id}
              </span>
            </span>
          </CheckboxField>
        ))}
      </fieldset>
      <TextareaField
        required
        aria-label={t("confirmationReason")}
        disabled={busy}
        maxLength={2000}
        rows={3}
        size="sm"
        value={reason}
        onChange={(nextValue) => setReason(nextValue)}
      />
      {record.confirmation.state === "confirmed" ? (
        <Button
          isDisabled={busy || !reason.trim()}
          variant="danger-soft"
          onPress={() => setRevoking(true)}
        >
          {t("revokeConfirmation")}
        </Button>
      ) : (
        <Button
          isDisabled={busy || !reason.trim() || selected.length === 0}
          onPress={() => void decide("confirm")}
        >
          {t(busy ? "busy" : "confirm")}
        </Button>
      )}
      {supporting.length === 0 && record.confirmation.state !== "confirmed" ? (
        <p className="text-sm text-mute">{t("confirmationUnavailable")}</p>
      ) : null}
      {error ? (
        <p className="text-sm text-danger" role="alert">
          {error}
        </p>
      ) : null}
      {revoking ? (
        <ConfirmDialog
          body={t("publicationSeparate")}
          busy={busy}
          cancelLabel={t("cancel")}
          testId="knowledge-confirmation-revoke"
          title={t("revokeConfirmation")}
          titleId="knowledge-confirmation-revoke-title"
          onClose={() => setRevoking(false)}
        >
          <Button
            isDisabled={busy}
            variant="danger-soft"
            onPress={() => void decide("revoke")}
          >
            {t("revokeConfirmation")}
          </Button>
        </ConfirmDialog>
      ) : null}
    </div>
  );
}

function DirectKnowledgeDialog({
  open,
  onClose,
  record,
  ...ownerProps
}: Pick<DirectKnowledgeEditorProps, "record" | "fixedOwner" | "owners"> & {
  open: boolean;
  onClose: () => void;
}): ReactElement {
  const t = useTranslations("knowledge");
  const router = useRouter();
  const [pending, setPending] = useState(false);

  return (
    <ModalSurface
      bodyClassName="space-y-4"
      busy={pending}
      closeLabel={t("cancel")}
      isOpen={open}
      size="lg"
      testId={record ? "record-edit-modal" : "knowledge-add-note-modal"}
      title={t(
        record ? "directEditor.editHeading" : "directEditor.createHeading",
      )}
      onClose={onClose}
    >
      <DirectKnowledgeEditor
        {...ownerProps}
        record={record}
        onCancel={onClose}
        onPendingChange={setPending}
        onSuccess={() => {
          onClose();
          router.refresh();
        }}
      />
    </ModalSurface>
  );
}

export function KnowledgeAddNoteButton({
  owners,
  defaultOwner,
}: {
  owners: readonly DirectKnowledgeOwnerChoice[];
  defaultOwner?: Owner;
}): ReactElement | null {
  const t = useTranslations("knowledge");
  const [open, setOpen] = useState(false);

  if (
    owners.length === 0 ||
    (defaultOwner &&
      !owners.some(
        (choice) => choice.value === knowledgeOwnerValue(defaultOwner),
      ))
  )
    return null;

  return (
    <>
      <Button
        data-testid="knowledge-add-note-btn"
        size="sm"
        variant="primary"
        onPress={() => setOpen(true)}
      >
        <PlusIcon className="h-3.5 w-3.5" />
        {t("addNote")}
      </Button>
      <DirectKnowledgeDialog
        fixedOwner={defaultOwner}
        open={open}
        owners={owners}
        onClose={() => setOpen(false)}
      />
    </>
  );
}

export function KnowledgeRecordActions({
  record,
  canEdit,
  canToggleFreshness,
}: {
  record: KnowledgeRecordDto;
  canEdit: boolean;
  canToggleFreshness: boolean;
}): ReactElement | null {
  const t = useTranslations("knowledge");
  const router = useRouter();
  const feedback = useFeedback();
  const delivery = useRef<KnowledgeDelivery | null>(null);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);

  if (!canEdit && !canToggleFreshness) return null;

  const isStale = record.freshness.state === "stale";
  const nextState = isStale ? "current" : "stale";

  async function toggleFreshness(): Promise<void> {
    if (busy) return;
    const baseInput = {
      state: nextState,
      expectedRevision: record.revision,
      reason: isStale
        ? "Marked current from record detail"
        : "Marked stale from record detail",
    };
    const idempotencyKey = knowledgeDeliveryKey(delivery, {
      recordId: record.id,
      ...baseInput,
    });

    setBusy(true);
    try {
      await sendKnowledgeRequest(
        `/api/knowledge/${encodeURIComponent(record.id)}/freshness`,
        "POST",
        { ...baseInput, idempotencyKey },
        knowledgeRecordSchema,
      );
      feedback.success({
        message: isStale ? t("markedCurrent") : t("disclosure.markedStale"),
        mutationId: idempotencyKey,
      });
      router.refresh();
    } catch (failure) {
      feedback.error({
        message: t(knowledgeClientErrorKey(failure)),
        mutationId: idempotencyKey,
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {canEdit ? (
        <Button
          data-testid="record-edit-btn"
          size="sm"
          variant="secondary"
          onPress={() => setEditing(true)}
        >
          <PencilSquareIcon className="h-3.5 w-3.5" />
          {t("editRecord")}
        </Button>
      ) : null}
      {canToggleFreshness ? (
        <Button
          data-testid={
            isStale ? "record-mark-current-btn" : "record-mark-stale-btn"
          }
          isDisabled={busy}
          size="sm"
          variant="secondary"
          onPress={() => void toggleFreshness()}
        >
          {isStale ? (
            <CheckCircleIcon className="h-3.5 w-3.5" />
          ) : (
            <ExclamationTriangleIcon className="h-3.5 w-3.5" />
          )}
          {busy ? t("busy") : isStale ? t("markCurrent") : t("markStale")}
        </Button>
      ) : null}
      {editing ? (
        <DirectKnowledgeDialog
          open={editing}
          record={record}
          onClose={() => setEditing(false)}
        />
      ) : null}
    </>
  );
}

export function PersonalMemoryTrigger(): ReactElement {
  const t = useTranslations("knowledge");
  const [open, setOpen] = useState(false);

  return (
    <>
      <Button
        data-testid="open-personal-memory"
        size="sm"
        variant="secondary"
        onPress={() => setOpen(true)}
      >
        {t("openPersonalMemory")}
      </Button>
      <LibrarianMemoryDialog open={open} onClose={() => setOpen(false)} />
    </>
  );
}

function inferKnowledgeTab(pathname: string | null): string {
  if (!pathname) return "";
  if (
    pathname.startsWith("/knowledge/reviews") ||
    pathname.startsWith("/knowledge/proposals")
  ) {
    return "reviews";
  }
  if (pathname.startsWith("/knowledge/memory")) {
    return pathname.startsWith("/knowledge/memory/personal")
      ? "personal"
      : "memory";
  }
  if (pathname === "/knowledge") {
    return "browse";
  }

  return "";
}

export function KnowledgeNavTabs({
  activeTab,
}: {
  activeTab?: "browse" | "reviews" | "memory" | "personal";
}): ReactElement {
  const t = useTranslations("knowledge");
  const pathname = usePathname();
  const activeKey = activeTab ?? inferKnowledgeTab(pathname);

  return (
    <Tabs
      activeKey={activeKey}
      ariaLabel={t("navigation")}
      items={[
        {
          key: "browse",
          href: "/knowledge",
          label: t("browseSearch"),
        },
        {
          key: "reviews",
          href: "/knowledge/reviews",
          label: t("reviewWorkspace"),
        },
        {
          key: "memory",
          href: "/knowledge/memory",
          label: t("agentMemory"),
        },
        {
          key: "personal",
          href: "/knowledge/memory/personal",
          label: t("workspace.myMemory"),
        },
      ]}
      mode="nav"
      size="sm"
      testId="knowledge-nav-tabs"
      tone="sans"
    />
  );
}
