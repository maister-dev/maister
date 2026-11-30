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
import { useTranslations } from "next-intl";
import { useId, useState } from "react";

import { Button } from "@/components/ui/button";
import { ModalSurface } from "@/components/ui/modal";
import { SelectField } from "@/components/ui/select-field";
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

  function close(): void {
    if (busy) return;
    reset();
    onOpenChange(false);
  }

  return (
    <ModalSurface
      bodyClassName="flex flex-col gap-4"
      busy={busy}
      closeLabel={t("cancel")}
      footer={
        <>
          <Button
            isDisabled={busy}
            size="sm"
            type="button"
            variant="secondary"
            onClick={close}
          >
            {t("cancel")}
          </Button>
          {!preview ? (
            <Button
              data-testid="discussion-bind-preview-btn"
              isDisabled={busy || hasActiveTurn || !targetId}
              size="sm"
              type="button"
              variant="primary"
              onClick={() => void handlePreview()}
            >
              <LinkIcon aria-hidden="true" className="size-3.5" />
              {busy
                ? t("discussions.bindPreviewing")
                : t("discussions.bindPreviewAction")}
            </Button>
          ) : (
            <Button
              data-testid="discussion-bind-confirm-btn"
              isDisabled={busy || hasActiveTurn}
              size="sm"
              type="button"
              variant="primary"
              onClick={() => void handleConfirm()}
            >
              <CheckCircleIcon aria-hidden="true" className="size-3.5" />
              {busy
                ? t("discussions.bindConfirming")
                : t("discussions.bindConfirmAction")}
            </Button>
          )}
        </>
      }
      isOpen={isOpen}
      size="md"
      testId="discussion-bind-modal"
      title={t("discussions.bindModalTitle")}
      titleId={headingId}
      onClose={close}
    >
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
          isDisabled={busy || spaces.length === 0}
          size="sm"
          type="button"
          variant={targetKind === "space" ? "primary" : "ghost"}
          onClick={() => switchKind("space")}
        >
          {t("discussions.bindKindSpace")}
        </Button>
        <Button
          aria-pressed={targetKind === "project"}
          isDisabled={busy || projects.length === 0}
          size="sm"
          type="button"
          variant={targetKind === "project" ? "primary" : "ghost"}
          onClick={() => switchKind("project")}
        >
          {t("discussions.bindKindProject")}
        </Button>
      </div>

      <SelectField
        disabled={busy || options.length === 0}
        label={
          targetKind === "space"
            ? t("discussions.bindSelectSpaceLabel")
            : t("discussions.bindSelectProjectLabel")
        }
        options={[
          {
            value: "",
            label:
              targetKind === "space"
                ? t("discussions.bindSpacePlaceholder")
                : t("selectProjectPlaceholder"),
          },
          ...options.map((option) => ({
            value: option.id,
            label: `${option.name} (${option.slug})`,
          })),
        ]}
        testId="discussion-bind-target-select"
        value={targetId}
        onChange={(nextValue) => {
          setTargetId(nextValue);
          setPreview(null);
          setErrorKey(null);
        }}
      />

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
    </ModalSurface>
  );
}
