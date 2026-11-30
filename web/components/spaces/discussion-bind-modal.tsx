"use client";

import type { ReactElement } from "react";
import type {
  SpaceDiscussionBindPreviewDTO,
  SpaceDiscussionBindReceiptDTO,
  SpaceDiscussionTargetScopeKind,
} from "@/lib/spaces/types";

import {
  CheckCircleIcon,
  LinkIcon,
  ShieldExclamationIcon,
} from "@heroicons/react/24/outline";
import { Button, Modal } from "@heroui/react";
import { useTranslations } from "next-intl";
import { useId, useState } from "react";

import { useFeedback } from "@/components/feedback/feedback-provider";

export interface DiscussionBindTargetOption {
  id: string;
  name: string;
  slug: string;
}

export interface DiscussionBindModalProps {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  spaces: readonly DiscussionBindTargetOption[];
  projects: readonly DiscussionBindTargetOption[];
  hasActiveTurn: boolean;
  onPreview: (
    targetScopeKind: SpaceDiscussionTargetScopeKind,
    targetScopeId: string,
  ) => Promise<{
    preview: SpaceDiscussionBindPreviewDTO | null;
    errorKey: string | null;
  }>;
  onConfirm: (
    previewToken: string,
    expectedScopeGeneration: number,
  ) => Promise<{
    receipt: SpaceDiscussionBindReceiptDTO | null;
    errorKey: string | null;
  }>;
  onBound: () => void;
}

export function DiscussionBindModal({
  isOpen,
  onOpenChange,
  spaces,
  projects,
  hasActiveTurn,
  onPreview,
  onConfirm,
  onBound,
}: DiscussionBindModalProps): ReactElement {
  const t = useTranslations("spaces");
  const feedback = useFeedback();
  const headingId = useId();

  const defaultKind: SpaceDiscussionTargetScopeKind =
    spaces.length > 0 ? "space" : "project";
  const [targetKind, setTargetKind] =
    useState<SpaceDiscussionTargetScopeKind>(defaultKind);
  const [targetId, setTargetId] = useState<string>("");
  const [preview, setPreview] = useState<SpaceDiscussionBindPreviewDTO | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [errorKey, setErrorKey] = useState<string | null>(null);

  const options = targetKind === "space" ? spaces : projects;

  function reset(): void {
    setTargetKind(spaces.length > 0 ? "space" : "project");
    setTargetId("");
    setPreview(null);
    setErrorKey(null);
  }

  function switchKind(next: SpaceDiscussionTargetScopeKind): void {
    setTargetKind(next);
    setTargetId("");
    setPreview(null);
    setErrorKey(null);
  }

  async function handlePreview(): Promise<void> {
    if (!targetId || busy || hasActiveTurn) return;
    setBusy(true);
    setErrorKey(null);
    try {
      const result = await onPreview(targetKind, targetId);

      if (result.errorKey || !result.preview) {
        setErrorKey(result.errorKey ?? "errors.generic");

        return;
      }
      setPreview(result.preview);
    } finally {
      setBusy(false);
    }
  }

  async function handleConfirm(): Promise<void> {
    if (!preview || busy || hasActiveTurn) return;
    setBusy(true);
    setErrorKey(null);
    try {
      const result = await onConfirm(
        preview.previewToken,
        preview.oldScopeGeneration,
      );

      if (result.errorKey || !result.receipt) {
        setErrorKey(result.errorKey ?? "errors.generic");
        if (
          result.errorKey === "errors.audience_changed" ||
          result.errorKey === "errors.scope_generation_mismatch"
        ) {
          setPreview(null);
        }

        return;
      }

      feedback.success({
        message: t("discussions.bindSuccess"),
        mutationId: `discussion-bind-${result.receipt.discussionId}-${result.receipt.newScopeGeneration}`,
      });
      reset();
      onOpenChange(false);
      onBound();
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      isOpen={isOpen}
      onOpenChange={(next) => {
        if (!busy) {
          if (!next) reset();
          onOpenChange(next);
        }
      }}
    >
      <Modal.Backdrop
        className="z-[200]"
        isDismissable={!busy}
        isKeyboardDismissDisabled={busy}
      >
        <Modal.Container placement="center" scroll="inside">
          <Modal.Dialog
            aria-labelledby={headingId}
            className="max-h-[calc(100dvh-2rem)] w-full max-w-[520px] overflow-hidden rounded-[14px] border border-line bg-paper"
            data-testid="discussion-bind-modal"
            render={(props) => (
              <section {...props} aria-modal="true" role="dialog" />
            )}
          >
            <Modal.Header className="shrink-0 border-b border-line py-4 pl-5 pr-12">
              <Modal.Heading
                className="m-0 font-sans text-base font-bold text-ink"
                id={headingId}
              >
                {t("discussions.bindModalTitle")}
              </Modal.Heading>
              <Modal.CloseTrigger aria-label={t("cancel")} isDisabled={busy} />
            </Modal.Header>

            <Modal.Body className="flex min-h-0 flex-col gap-4 overflow-y-auto px-5 py-5">
              <p className="m-0 text-xs text-mute">
                {t("discussions.bindModalDescription")}
              </p>

              {hasActiveTurn ? (
                <div
                  className="flex items-start gap-2 rounded-lg border border-amber-line bg-amber-soft px-3 py-2 text-xs text-amber"
                  role="alert"
                >
                  <ShieldExclamationIcon
                    aria-hidden="true"
                    className="mt-0.5 size-4 shrink-0"
                  />
                  <span>{t("errors.turn_active")}</span>
                </div>
              ) : null}

              <div
                aria-label={t("discussions.bindTargetKindLabel")}
                className="inline-flex w-fit rounded-lg border border-line bg-paper p-0.5"
                role="group"
              >
                <Button
                  aria-pressed={targetKind === "space"}
                  className={
                    targetKind === "space"
                      ? "rounded-md bg-ivory px-3 py-1 text-xs font-semibold text-ink"
                      : "rounded-md px-3 py-1 text-xs text-mute hover:text-ink"
                  }
                  isDisabled={busy || spaces.length === 0}
                  size="sm"
                  type="button"
                  variant="ghost"
                  onPress={() => switchKind("space")}
                >
                  {t("discussions.bindKindSpace")}
                </Button>
                <Button
                  aria-pressed={targetKind === "project"}
                  className={
                    targetKind === "project"
                      ? "rounded-md bg-ivory px-3 py-1 text-xs font-semibold text-ink"
                      : "rounded-md px-3 py-1 text-xs text-mute hover:text-ink"
                  }
                  isDisabled={busy || projects.length === 0}
                  size="sm"
                  type="button"
                  variant="ghost"
                  onPress={() => switchKind("project")}
                >
                  {t("discussions.bindKindProject")}
                </Button>
              </div>

              <label className="flex flex-col gap-1.5">
                <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-mute">
                  {targetKind === "space"
                    ? t("discussions.bindSelectSpaceLabel")
                    : t("discussions.bindSelectProjectLabel")}
                </span>
                <select
                  className="rounded-lg border border-line bg-paper px-3 py-2 text-xs text-ink outline-none focus:border-amber"
                  data-testid="discussion-bind-target-select"
                  disabled={busy || options.length === 0}
                  value={targetId}
                  onChange={(event) => {
                    setTargetId(event.target.value);
                    setPreview(null);
                    setErrorKey(null);
                  }}
                >
                  <option value="">
                    {targetKind === "space"
                      ? t("discussions.bindSpacePlaceholder")
                      : t("selectProjectPlaceholder")}
                  </option>
                  {options.map((option) => (
                    <option key={option.id} value={option.id}>
                      {option.name} ({option.slug})
                    </option>
                  ))}
                </select>
              </label>

              {preview ? (
                <div
                  className="grid gap-2 rounded-xl border border-line bg-ivory/60 p-3.5 text-xs text-ink"
                  data-testid="discussion-bind-preview"
                >
                  <p className="m-0 font-semibold text-ink">
                    {t("discussions.bindPreviewHeading")}
                  </p>
                  <ul className="m-0 grid gap-1 pl-4 text-ink-2">
                    <li>
                      {t("discussions.bindPreviewAdmitted", {
                        count: preview.newlyAdmittedUserCount,
                      })}
                    </li>
                    <li>
                      {t("discussions.bindPreviewRestricted", {
                        count: preview.restrictedMessageCount,
                      })}
                    </li>
                  </ul>
                  <p className="m-0 text-[11px] text-mute">
                    {t("discussions.bindPreviewPolicy")}
                  </p>
                </div>
              ) : null}

              {errorKey ? (
                <div
                  className="rounded-lg border border-amber-line bg-amber-soft px-3 py-2 font-mono text-[11px] font-semibold text-amber"
                  data-testid="discussion-bind-error"
                  role="alert"
                >
                  {t(errorKey)}
                </div>
              ) : null}
            </Modal.Body>

            <Modal.Footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-line px-5 py-4">
              <Button
                className="rounded-lg border border-line bg-paper px-3.5 py-2 font-mono text-[11px] font-semibold text-mute hover:border-mute hover:text-ink-2"
                isDisabled={busy}
                size="sm"
                type="button"
                variant="outline"
                onPress={() => {
                  reset();
                  onOpenChange(false);
                }}
              >
                {t("cancel")}
              </Button>
              {!preview ? (
                <Button
                  className="inline-flex items-center gap-1.5 rounded-lg border border-amber bg-amber px-3.5 py-2 font-mono text-[11px] font-semibold text-white hover:bg-amber-2"
                  data-testid="discussion-bind-preview-btn"
                  isDisabled={busy || hasActiveTurn || !targetId}
                  size="sm"
                  type="button"
                  onPress={() => void handlePreview()}
                >
                  <LinkIcon aria-hidden="true" className="size-3.5" />
                  {busy
                    ? t("discussions.bindPreviewing")
                    : t("discussions.bindPreviewAction")}
                </Button>
              ) : (
                <Button
                  className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-600 bg-emerald-600 px-3.5 py-2 font-mono text-[11px] font-semibold text-white hover:bg-emerald-700"
                  data-testid="discussion-bind-confirm-btn"
                  isDisabled={busy || hasActiveTurn}
                  size="sm"
                  type="button"
                  onPress={() => void handleConfirm()}
                >
                  <CheckCircleIcon aria-hidden="true" className="size-3.5" />
                  {busy
                    ? t("discussions.bindConfirming")
                    : t("discussions.bindConfirmAction")}
                </Button>
              )}
            </Modal.Footer>
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
    </Modal>
  );
}
