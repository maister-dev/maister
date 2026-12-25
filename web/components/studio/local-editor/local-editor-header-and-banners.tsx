"use client";

import type {
  LocalPackageEditorLabels,
  SaveStatus,
} from "@/components/studio/local-editor/local-editor-types";
import type { DivergenceCutOption } from "@/components/studio/upstream-divergence-drawer";
import type {
  SyncOptions,
  SyncPendingState,
} from "@/components/studio/upstream-sync-controls";
import type { ReactElement, ReactNode } from "react";

import { SparklesIcon } from "@heroicons/react/24/outline";
import Link from "next/link";
import { useTranslations } from "next-intl";

import { formatHolderLabel } from "@/components/flows/use-editor-lock";
import {
  UpstreamSyncBanner,
  UpstreamSyncButton,
} from "@/components/studio/upstream-sync-controls";
import { Button } from "@/components/ui/button";

export function LocalEditorHeaderAndBanners({
  packageId,
  initialTitle,
  crumbLeaf,
  flowPath,
  canManage,
  readOnly,
  lockHeldByMe,
  holderLabel,
  sessionId,
  status,
  blockingValidationMessage,
  hasBlockingArtifactIssues,
  changedCount,
  divergence,
  sync,
  recoveryStatus,
  recoveringCreation,
  recoveryError,
  assistantBusy,
  aiOpen,
  labels,
  onOpenReview,
  onOpenPublish,
  onOpenDivergence,
  onToggleAi,
  onEndEdit,
  onRecoverCreation,
  onReload,
  onOpenImport,
}: {
  packageId: string;
  initialTitle: string;
  crumbLeaf: string | null;
  flowPath: string | null;
  canManage: boolean;
  readOnly: boolean;
  lockHeldByMe: boolean;
  holderLabel: string | null;
  sessionId: string;
  status: SaveStatus;
  blockingValidationMessage: string | null;
  hasBlockingArtifactIssues: boolean;
  changedCount: number | null;
  divergence: { cuts: DivergenceCutOption[] } | null;
  sync: { pending: SyncPendingState | null; options: SyncOptions } | null;
  recoveryStatus: "ready" | "recovering" | "recovery_required";
  recoveringCreation: boolean;
  recoveryError: string | null;
  assistantBusy: boolean;
  aiOpen: boolean;
  labels: LocalPackageEditorLabels;
  onOpenReview: () => void;
  onOpenPublish: () => void;
  onOpenDivergence: () => void;
  onToggleAi: () => void;
  onEndEdit: () => void;
  onRecoverCreation: () => void;
  onReload: () => void;
  onOpenImport: () => void;
}): ReactElement {
  const tStudio = useTranslations("studio");
  const tPublish = useTranslations("publishDialog");

  return (
    <>
      <nav
        aria-label="breadcrumb"
        className="flex shrink-0 items-center justify-between gap-2"
      >
        <div className="flex min-w-0 items-center gap-1.5 font-mono text-[11px] text-mute">
          <Link className="hover:text-ink" href="/studio">
            {labels.crumbStudio}
          </Link>
          <span aria-hidden>›</span>
          <Link className="hover:text-ink" href="/studio/local">
            {labels.crumbLocal}
          </Link>
          <span aria-hidden>›</span>
          {crumbLeaf === null ? (
            <span
              className="truncate text-ink"
              data-testid="local-editor-crumb-name"
            >
              {initialTitle}
            </span>
          ) : (
            <>
              <Link
                className="truncate text-ink hover:text-amber"
                data-testid="local-editor-crumb-name"
                href={`/studio/edit/${packageId}`}
              >
                {initialTitle}
              </Link>
              <span aria-hidden>›</span>
              <span
                className="truncate text-ink-2"
                data-testid="local-editor-crumb-leaf"
              >
                {crumbLeaf}
              </span>
            </>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {canManage ? (
            <Button
              data-testid="local-editor-commit-state"
              disabled={
                readOnly ||
                blockingValidationMessage !== null ||
                hasBlockingArtifactIssues ||
                (changedCount ?? 0) === 0
              }
              size="sm"
              title={
                hasBlockingArtifactIssues
                  ? labels.changeReview.invalidTitle
                  : labels.commitState
              }
              type="button"
              variant="secondary"
              onClick={onOpenReview}
            >
              <span aria-hidden>⎇</span>
              <span>{labels.commitState}</span>
              {changedCount && changedCount > 0 ? (
                <span
                  className="rounded-full bg-amber px-1.5 text-[10px] font-bold text-on-amber"
                  data-testid="local-editor-dirty"
                >
                  {changedCount}
                </span>
              ) : null}
            </Button>
          ) : null}
          {canManage ? (
            <Button
              data-testid="local-editor-publish"
              disabled={
                readOnly ||
                blockingValidationMessage !== null ||
                hasBlockingArtifactIssues
              }
              size="sm"
              title={
                hasBlockingArtifactIssues
                  ? labels.changeReview.invalidTitle
                  : tPublish("openButton")
              }
              type="button"
              variant="secondary"
              onClick={onOpenPublish}
            >
              <span aria-hidden>↥</span>
              <span>{tPublish("openButton")}</span>
            </Button>
          ) : null}
          {divergence ? (
            <Button
              data-testid="local-editor-divergence"
              size="sm"
              title={tStudio("divergence.compareButton")}
              type="button"
              variant="secondary"
              onClick={onOpenDivergence}
            >
              <span aria-hidden>⇄</span>
              <span>{tStudio("divergence.compareButton")}</span>
            </Button>
          ) : null}
          {sync && canManage ? (
            <UpstreamSyncButton
              disabled={readOnly}
              options={sync.options}
              packageId={packageId}
              sessionId={sessionId}
            />
          ) : null}
          {flowPath !== null ? (
            <Button
              aria-pressed={aiOpen}
              data-testid="local-editor-ai-toggle"
              size="sm"
              title={labels.tabAi}
              type="button"
              variant="secondary"
              onClick={onToggleAi}
            >
              <SparklesIcon aria-hidden className="h-3.5 w-3.5" />
              <span>{labels.tabAi}</span>
              {assistantBusy ? (
                <span
                  className="h-1.5 w-1.5 rounded-full bg-amber"
                  data-testid="local-editor-ai-toggle-busy"
                />
              ) : null}
            </Button>
          ) : null}
          <Button
            data-testid="local-editor-end-edit"
            size="sm"
            type="button"
            variant="secondary"
            onClick={onEndEdit}
          >
            {labels.endEdit}
          </Button>
        </div>
      </nav>

      {blockingValidationMessage ? (
        <p
          className="shrink-0 rounded-lg border border-danger-line bg-danger-soft px-3 py-2 font-mono text-[11px] text-danger"
          data-testid="local-editor-blocking-validation"
          role="alert"
        >
          {blockingValidationMessage}
        </p>
      ) : null}
      {sync?.pending ? (
        <UpstreamSyncBanner
          disabled={readOnly || !canManage}
          packageId={packageId}
          pending={sync.pending}
          sessionId={sessionId}
        />
      ) : null}
      {recoveryStatus !== "ready" ? (
        <div
          className="flex shrink-0 flex-wrap items-center gap-2 rounded-lg border border-danger-line bg-danger-soft px-3 py-2 text-[12px] text-danger"
          data-testid="local-editor-creation-recovery"
          role="alert"
        >
          <span>{tStudio("local.createFlow.recoveryRequired")}</span>
          {canManage && lockHeldByMe ? (
            <Button
              disabled={recoveringCreation}
              size="sm"
              type="button"
              variant="danger-soft"
              onClick={onRecoverCreation}
            >
              {recoveringCreation
                ? tStudio("local.createFlow.recovering")
                : tStudio("local.createFlow.recover")}
            </Button>
          ) : null}
          {recoveryError ? <span>{recoveryError}</span> : null}
        </div>
      ) : null}
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1">
          <LockBanner
            holderLabel={holderLabel}
            labels={labels}
            lockHeldByMe={lockHeldByMe}
            status={status}
            onReload={onReload}
          />
        </div>
        {assistantBusy ? (
          <span
            className="shrink-0 rounded-full border border-amber-line bg-amber-soft px-2.5 py-1 font-mono text-[10.5px] font-semibold text-amber"
            data-testid="local-editor-ai-working"
            role="status"
          >
            {labels.aiWorking}
          </span>
        ) : null}
        <Button
          className="shrink-0"
          data-testid="local-editor-import"
          disabled={readOnly}
          size="sm"
          type="button"
          variant="secondary"
          onClick={onOpenImport}
        >
          ⤓ {tStudio("import.action")}
        </Button>
      </div>
    </>
  );
}

function LockBanner({
  lockHeldByMe,
  holderLabel,
  status,
  labels,
  onReload,
}: {
  lockHeldByMe: boolean;
  holderLabel: string | null;
  status: SaveStatus;
  labels: LocalPackageEditorLabels;
  onReload: () => void;
}): ReactElement | null {
  if (status.kind === "conflict") {
    return (
      <Banner testid="local-editor-conflict" tone="danger">
        <span>{labels.lockLost}</span>
        <Button
          data-testid="local-editor-reload"
          size="sm"
          type="button"
          variant="danger-soft"
          onClick={onReload}
        >
          {labels.reload}
        </Button>
      </Banner>
    );
  }

  if (!lockHeldByMe) {
    return (
      <Banner testid="local-editor-readonly" tone="amber">
        {holderLabel
          ? formatHolderLabel(labels.readOnlyHeld, holderLabel)
          : labels.readOnlyUnknownHolder}
      </Banner>
    );
  }

  if (status.kind === "saving") {
    return (
      <Banner testid="local-editor-saving" tone="mute">
        {labels.saving}
      </Banner>
    );
  }
  if (status.kind === "saved") {
    return (
      <Banner testid="local-editor-saved" tone="good">
        <span aria-hidden>✓</span> {labels.saved}
      </Banner>
    );
  }
  if (status.kind === "error") {
    return (
      <Banner testid="local-editor-error" tone="danger">
        {labels.saveFailed} — {status.message}
      </Banner>
    );
  }

  return null;
}

function Banner({
  tone,
  testid,
  children,
}: {
  tone: "amber" | "danger" | "good" | "mute";
  testid: string;
  children: ReactNode;
}): ReactElement {
  const toneClass: Record<typeof tone, string> = {
    amber: "border-amber-line bg-amber-soft text-amber",
    danger: "border-danger-line bg-danger-soft text-danger",
    good: "border-line bg-ivory text-good",
    mute: "border-line bg-paper text-mute",
  };

  return (
    <div
      className={`flex shrink-0 flex-wrap items-center gap-2 rounded-lg border px-3 py-2 font-mono text-[11px] ${toneClass[tone]}`}
      data-testid={testid}
      role="status"
    >
      {children}
    </div>
  );
}
