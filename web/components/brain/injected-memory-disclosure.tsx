"use client";

import type { KeyboardEvent, ReactElement } from "react";

import {
  ChevronDownIcon,
  ChevronRightIcon,
  ExclamationTriangleIcon,
  EyeSlashIcon,
  LockClosedIcon,
  PencilSquareIcon,
  TrashIcon,
} from "@heroicons/react/24/outline";
import clsx from "clsx";
import Link from "next/link";
import { useEffect, useId, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";

import { ConfirmDialog } from "@/components/feedback/confirm-dialog";
import { useFeedback } from "@/components/feedback/feedback-provider";
import { Button } from "@/components/ui/button";
import { StatusChip, type StatusChipTone } from "@/components/ui/status-chip";
import { isMaisterErrorCode, MaisterError } from "@/lib/errors-core";

export type InjectedMemoryScopeView =
  "personal" | "project" | "company" | "vault";

export type InjectedMemoryStatusBadgeView =
  "note" | "active" | "verified" | "stale";

export type MaskedInjectedMemoryItemView = Readonly<{
  itemKey: string;
  scope: InjectedMemoryScopeView;
  masked: true;
  maskReason?: string | null;
  canMarkStale?: boolean;
  canEdit?: boolean;
  canForget?: boolean;
  canDismiss?: boolean;
}>;

export type VisibleInjectedMemoryItemView = Readonly<{
  itemKey: string;
  scope: InjectedMemoryScopeView;
  masked: false;
  title?: string | null;
  excerpt?: string | null;
  capturedText?: false;
  statusBadge?: InjectedMemoryStatusBadgeView | null;
  sourceHref?: string | null;
  recordId?: string | null;
  recordRevision?: number | null;
  canMarkStale?: boolean;
  canEdit?: boolean;
  canForget?: boolean;
  canDismiss?: boolean;
}>;

export type InjectedMemoryItemView =
  MaskedInjectedMemoryItemView | VisibleInjectedMemoryItemView;

export type InjectedMemoryBlockView = Readonly<{
  snapshotId: string;
  evidenceKind?: "ambient" | "explicit_lookup" | "vault_manifest";
  originalMessageUnrecorded?: true;
  surface: string;
  nodeAttemptId?: string | null;
  retrievalMode: "hybrid" | "lexical-only";
  totalFacts: number;
  renderedChars: number;
  scopeCounts: Readonly<Record<string, number>>;
  items: readonly InjectedMemoryItemView[];
}>;

export type PersonalMemoryForgetTarget = Readonly<{
  itemKey: string;
  recordId: string;
}>;

export interface InjectedMemoryDisclosureProps {
  block: InjectedMemoryBlockView;
  className?: string;
  defaultExpanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  onCurated?: () => void;
  onRequestForget?: (target: PersonalMemoryForgetTarget) => void;
  onMarkStale?: (item: VisibleInjectedMemoryItemView) => Promise<void> | void;
  onEdit?: (item: VisibleInjectedMemoryItemView) => Promise<void> | void;
  onForget?: (item: VisibleInjectedMemoryItemView) => Promise<void> | void;
  onDismiss?: (
    item: VisibleInjectedMemoryItemView,
    snapshotId: string,
  ) => Promise<void> | void;
}

type DisclosureChange =
  | { action: "stale"; itemKey: string; revision: number | null | undefined }
  | { action: "forget"; itemKey: string }
  | { action: "dismiss"; itemKey: string; snapshotId: string };

// A run can render one snapshot in both its transcript and inspector.
const disclosureListeners = new Set<(change: DisclosureChange) => void>();

function publishDisclosureChange(change: DisclosureChange): void {
  for (const listener of disclosureListeners) listener(change);
}

/** Keep only expansion choices while a live conversation rechecks access and replaces its rows. */
export function useConversationMemoryDisclosure(
  viewerId: string,
  actions?: Pick<
    InjectedMemoryDisclosureProps,
    "onRequestForget" | "onCurated"
  >,
): (
  block: InjectedMemoryBlockView | null | undefined,
  className: string,
) => ReactElement | null {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  return (block, className) => {
    if (!block?.items.length) return null;
    const key = JSON.stringify([viewerId, block.snapshotId]);

    return (
      <InjectedMemoryDisclosure
        key={key}
        block={block}
        className={className}
        defaultExpanded={expanded.has(key)}
        onCurated={actions?.onCurated}
        onExpandedChange={(open) =>
          setExpanded((current) => {
            const next = new Set(current);

            if (open) next.add(key);
            else next.delete(key);

            return next;
          })
        }
        onRequestForget={actions?.onRequestForget}
      />
    );
  };
}

const SCOPE_ORDER: readonly InjectedMemoryScopeView[] = [
  "personal",
  "project",
  "company",
  "vault",
];

const KNOWN_MASK_REASONS = new Set([
  "company_access_revoked",
  "project_access_revoked",
  "personal_memory_forgotten",
  "personal_memory_unavailable",
  "vault_revision_redacted",
  "vault_access_revoked",
  "record_unavailable",
  "access_revoked",
]);

function badgeTone(badge: InjectedMemoryStatusBadgeView): StatusChipTone {
  switch (badge) {
    case "verified":
      return "good";
    case "stale":
      return "attention";
    case "note":
      return "info";
    case "active":
      return "neutral";
  }
}

async function readFailureError(
  response: Response,
  fallbackMessage: string,
): Promise<MaisterError> {
  const payload: unknown = await response.json().catch(() => null);
  const code =
    typeof payload === "object" && payload !== null && "code" in payload
      ? payload.code
      : null;
  const reason =
    typeof payload === "object" &&
    payload !== null &&
    "details" in payload &&
    typeof payload.details === "object" &&
    payload.details !== null &&
    "reason" in payload.details &&
    typeof payload.details.reason === "string"
      ? payload.details.reason
      : undefined;

  return new MaisterError(
    isMaisterErrorCode(code) ? code : "CRASH",
    fallbackMessage,
    reason ? { details: { reason } } : undefined,
  );
}

export function InjectedMemoryDisclosure({
  block,
  className,
  defaultExpanded = false,
  onCurated,
  onRequestForget,
  onExpandedChange,
  onDismiss,
  onEdit,
  onForget,
  onMarkStale,
}: InjectedMemoryDisclosureProps): ReactElement | null {
  const t = useTranslations("knowledge");
  const router = useRouter();
  const feedback = useFeedback();
  const panelId = useId();
  const [forgetTarget, setForgetTarget] = useState<{
    snapshotId: string;
    itemKey: string;
  } | null>(null);
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [itemChanges, setItemChanges] = useState<
    ReadonlyMap<string, "dismiss" | "forget">
  >(() => new Map());
  const [staleItems, setStaleItems] = useState(
    () => new WeakSet<VisibleInjectedMemoryItemView>(),
  );
  const [busyKey, setBusyKey] = useState<string | null>(null);

  useEffect(() => {
    function applyChange(change: DisclosureChange): void {
      if (change.action === "dismiss" && change.snapshotId !== block.snapshotId)
        return;
      const item = block.items.find(
        (entry) => entry.itemKey === change.itemKey,
      );

      if (!item || item.masked) return;
      if (change.action === "stale") {
        if (item.recordRevision !== change.revision) return;
        setStaleItems(
          (previous) =>
            new WeakSet(
              block.items.filter(
                (entry): entry is VisibleInjectedMemoryItemView =>
                  !entry.masked && (previous.has(entry) || entry === item),
              ),
            ),
        );
      } else {
        setItemChanges((previous) => {
          const last = previous.get(item.itemKey);

          if (last === "dismiss" || last === change.action) return previous;

          return new Map(previous).set(item.itemKey, change.action);
        });
      }
    }

    disclosureListeners.add(applyChange);

    return () => {
      disclosureListeners.delete(applyChange);
    };
  }, [block]);

  const activeItems = block.items.flatMap<InjectedMemoryItemView>(
    (item, index) => {
      switch (itemChanges.get(item.itemKey)) {
        case "dismiss":
          return [];
        case "forget":
          // A retained reference becomes a masked row when the server rechecks it.
          return [
            {
              itemKey: `forgotten:${index}`,
              scope: item.scope,
              masked: true,
              maskReason: "personal_memory_forgotten",
            },
          ];
        default:
          return [item];
      }
    },
  );

  if (activeItems.length === 0) return null;
  const pendingForget = activeItems.find(
    (item): item is VisibleInjectedMemoryItemView =>
      !item.masked &&
      item.canForget === true &&
      !!item.recordId &&
      forgetTarget?.snapshotId === block.snapshotId &&
      item.itemKey === forgetTarget.itemKey,
  );

  const activeScopeCounts = activeItems.reduce<
    Record<InjectedMemoryScopeView, number>
  >(
    (acc, item) => {
      acc[item.scope] += 1;

      return acc;
    },
    { personal: 0, project: 0, company: 0, vault: 0 },
  );

  function toggleExpanded(): void {
    setExpanded(!expanded);
    onExpandedChange?.(!expanded);
  }

  function handleToggleKeyDown(event: KeyboardEvent<HTMLButtonElement>): void {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      toggleExpanded();
    }
  }

  async function handleMarkStale(
    item: VisibleInjectedMemoryItemView,
  ): Promise<void> {
    if (busyKey !== null) return;
    setBusyKey(item.itemKey);

    try {
      if (onMarkStale) {
        await onMarkStale(item);
      } else if (item.recordId && typeof item.recordRevision === "number") {
        const response = await fetch(
          `/api/knowledge/${encodeURIComponent(item.recordId)}/freshness`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              state: "stale",
              expectedRevision: item.recordRevision,
              reason: "Marked stale from memory context disclosure",
              idempotencyKey: crypto.randomUUID(),
            }),
          },
        );

        if (!response.ok) {
          throw await readFailureError(response, "Failed to mark stale");
        }
      }
      publishDisclosureChange({
        action: "stale",
        itemKey: item.itemKey,
        revision: item.recordRevision,
      });
      onCurated?.();
      feedback.success({
        mutationId: `brain:stale:success:${item.itemKey}:${crypto.randomUUID()}`,
        message: t("disclosure.markedStale"),
      });
    } catch (error) {
      const key =
        error instanceof MaisterError &&
        (error.code === "UNAUTHORIZED" || error.code === "UNAUTHENTICATED")
          ? "errorAccess"
          : "disclosure.actionError";

      feedback.error({
        mutationId: `brain:stale:error:${item.itemKey}:${crypto.randomUUID()}`,
        message: t(key),
      });
    } finally {
      setBusyKey(null);
    }
  }

  async function handleEdit(
    item: VisibleInjectedMemoryItemView,
  ): Promise<void> {
    if (onEdit) {
      await onEdit(item);

      return;
    }

    if (item.sourceHref) {
      router.push(item.sourceHref);
    }
  }

  async function handleDismiss(
    item: VisibleInjectedMemoryItemView,
  ): Promise<void> {
    if (busyKey !== null) return;
    setBusyKey(item.itemKey);

    try {
      if (onDismiss) {
        await onDismiss(item, block.snapshotId);
      } else {
        const response = await fetch(
          `/api/brain/snapshots/${encodeURIComponent(block.snapshotId)}/feedback`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              itemKey: item.itemKey,
              action: "dismiss",
            }),
          },
        );

        if (!response.ok) {
          throw await readFailureError(response, "Failed to dismiss item");
        }
      }
      publishDisclosureChange({
        action: "dismiss",
        itemKey: item.itemKey,
        snapshotId: block.snapshotId,
      });
      onCurated?.();
      feedback.success({
        mutationId: `brain:dismiss:success:${item.itemKey}:${crypto.randomUUID()}`,
        message: t("disclosure.dismissed"),
      });
    } catch (error) {
      const key =
        error instanceof MaisterError &&
        (error.code === "UNAUTHORIZED" || error.code === "UNAUTHENTICATED")
          ? "errorAccess"
          : "disclosure.actionError";

      feedback.error({
        mutationId: `brain:dismiss:error:${item.itemKey}:${crypto.randomUUID()}`,
        message: t(key),
      });
    } finally {
      setBusyKey(null);
    }
  }

  return (
    <section
      className={clsx(
        "rounded-lg border border-memory-border bg-memory-surface text-memory-ink",
        className,
      )}
      data-testid="injected-memory-disclosure"
    >
      <button
        aria-controls={expanded ? panelId : undefined}
        aria-expanded={expanded}
        className="flex w-full flex-wrap items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-xs transition-colors hover:bg-memory-surface-hover"
        type="button"
        onClick={toggleExpanded}
        onKeyDown={handleToggleKeyDown}
      >
        <span className="flex items-center gap-1.5 font-medium text-memory-ink">
          {expanded ? (
            <ChevronDownIcon className="h-3.5 w-3.5 shrink-0 text-memory-accent" />
          ) : (
            <ChevronRightIcon className="h-3.5 w-3.5 shrink-0 text-memory-accent" />
          )}
          <span>
            {t(
              block.evidenceKind === "explicit_lookup"
                ? "disclosure.lookupHeader"
                : "disclosure.headerLabel",
              { count: activeItems.length },
            )}
          </span>
        </span>
        <span className="flex flex-wrap items-center gap-1.5">
          {SCOPE_ORDER.filter((scope) => activeScopeCounts[scope] > 0).map(
            (scope) => (
              <span
                key={scope}
                className="inline-flex items-center rounded-full bg-memory-chip-bg px-2 py-0.5 text-[11px] font-medium text-memory-accent"
              >
                {t(`disclosure.scope.${scope}`)} · {activeScopeCounts[scope]}
              </span>
            ),
          )}
          <span className="inline-flex items-center rounded-full border border-memory-border px-2 py-0.5 text-[11px] font-medium text-memory-muted">
            {block.retrievalMode === "hybrid"
              ? t("disclosure.modeHybrid")
              : t("disclosure.modeLexical")}
          </span>
        </span>
      </button>

      {expanded && block.originalMessageUnrecorded ? (
        <p className="px-3 text-xs text-memory-muted">
          {t("disclosure.originalMessageUnrecorded")}
        </p>
      ) : null}
      {expanded ? (
        <ul
          className="divide-y divide-memory-border border-t border-memory-border px-3 py-2"
          id={panelId}
        >
          {activeItems.map((item) => {
            if (item.masked) {
              const reasonKey =
                item.maskReason && KNOWN_MASK_REASONS.has(item.maskReason)
                  ? item.maskReason
                  : "access_revoked";

              return (
                <li
                  key={item.itemKey}
                  className="flex items-start gap-2 py-2 text-xs text-memory-muted"
                  data-item-key={item.itemKey}
                  data-masked="true"
                >
                  <LockClosedIcon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-memory-muted" />
                  <div className="min-w-0 flex-1">
                    <div className="font-medium text-memory-ink">
                      {t("disclosure.maskedTitle")}
                    </div>
                    <p className="text-[11px] text-memory-muted">
                      {t("disclosure.maskedBody", {
                        reason: t(`disclosure.maskReason.${reasonKey}`),
                      })}
                    </p>
                  </div>
                </li>
              );
            }

            const effectiveBadge: InjectedMemoryStatusBadgeView | null =
              staleItems.has(item) ? "stale" : (item.statusBadge ?? null);
            const isBusy = busyKey === item.itemKey;

            return (
              <li
                key={item.itemKey}
                className="flex flex-col gap-1.5 py-2 text-xs"
                data-item-key={item.itemKey}
                data-masked="false"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span className="rounded bg-memory-chip-bg px-1.5 py-0.5 text-[10.5px] font-medium text-memory-accent">
                      {t(`disclosure.scope.${item.scope}`)}
                    </span>
                    {effectiveBadge ? (
                      <StatusChip
                        casing="normal"
                        size="sm"
                        tone={badgeTone(effectiveBadge)}
                      >
                        {t(`disclosure.badge.${effectiveBadge}`)}
                      </StatusChip>
                    ) : null}
                    <span className="truncate font-medium text-memory-ink">
                      {item.title}
                    </span>
                  </div>
                  {item.sourceHref ? (
                    <Link
                      className="text-[11px] font-medium text-memory-accent underline-offset-2 hover:underline"
                      href={item.sourceHref}
                    >
                      {t("disclosure.openSource")}
                    </Link>
                  ) : null}
                </div>

                {item.capturedText === false ? (
                  <p className="text-xs text-memory-muted">
                    {t("disclosure.originalTextUnrecorded")}
                  </p>
                ) : item.excerpt ? (
                  <p className="line-clamp-3 text-[11.5px] leading-relaxed text-memory-muted">
                    {item.excerpt}
                  </p>
                ) : null}

                {item.canMarkStale ||
                item.canEdit ||
                item.canForget ||
                item.canDismiss ? (
                  <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                    {item.canMarkStale && effectiveBadge !== "stale" ? (
                      <Button
                        data-action="mark-stale"
                        isDisabled={isBusy}
                        size="sm"
                        variant="ghost"
                        onClick={() => void handleMarkStale(item)}
                      >
                        <ExclamationTriangleIcon className="h-3.5 w-3.5" />
                        {isBusy
                          ? t("disclosure.markingStale")
                          : t("disclosure.markStale")}
                      </Button>
                    ) : null}
                    {item.canEdit ? (
                      <Button
                        data-action="edit"
                        isDisabled={isBusy}
                        size="sm"
                        variant="ghost"
                        onClick={() => void handleEdit(item)}
                      >
                        <PencilSquareIcon className="h-3.5 w-3.5" />
                        {t("disclosure.edit")}
                      </Button>
                    ) : null}
                    {item.canDismiss ? (
                      <Button
                        data-action="dismiss"
                        isDisabled={isBusy}
                        size="sm"
                        variant="ghost"
                        onClick={() => void handleDismiss(item)}
                      >
                        <EyeSlashIcon className="h-3.5 w-3.5" />
                        {isBusy
                          ? t("disclosure.dismissing")
                          : t("disclosure.dismiss")}
                      </Button>
                    ) : null}
                    {item.canForget && item.recordId ? (
                      <Button
                        data-action="forget"
                        isDisabled={isBusy}
                        size="sm"
                        variant="danger-soft"
                        onClick={() => {
                          if (onRequestForget && item.recordId) {
                            onRequestForget({
                              itemKey: item.itemKey,
                              recordId: item.recordId,
                            });
                          } else {
                            setForgetTarget({
                              snapshotId: block.snapshotId,
                              itemKey: item.itemKey,
                            });
                          }
                        }}
                      >
                        <TrashIcon className="h-3.5 w-3.5" />
                        {isBusy
                          ? t("disclosure.forgetting")
                          : t("disclosure.forget")}
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      {pendingForget?.recordId ? (
        <PersonalMemoryForgetDialog
          target={{
            itemKey: pendingForget.itemKey,
            recordId: pendingForget.recordId,
          }}
          onClose={() => setForgetTarget(null)}
          onCurated={onCurated}
          onForget={onForget ? () => onForget(pendingForget) : undefined}
        />
      ) : null}
    </section>
  );
}

export function PersonalMemoryForgetDialog({
  target,
  onClose,
  onCurated,
  onForget,
}: {
  target: PersonalMemoryForgetTarget;
  onClose: () => void;
  onCurated?: () => void;
  onForget?: () => Promise<void> | void;
}): ReactElement {
  const titleId = useId();
  const t = useTranslations("knowledge");
  const feedback = useFeedback();
  const [busy, setBusy] = useState(false);

  async function confirm(): Promise<void> {
    if (busy) return;
    setBusy(true);
    try {
      if (onForget) {
        await onForget();
      } else {
        const response = await fetch(
          `/api/librarian/memory/${encodeURIComponent(target.recordId)}`,
          { method: "DELETE" },
        );

        if (!response.ok)
          throw await readFailureError(
            response,
            "Failed to forget personal memory",
          );
      }
      publishDisclosureChange({ action: "forget", itemKey: target.itemKey });
      onCurated?.();
      feedback.success({
        mutationId: `brain:forget:success:${target.itemKey}:${crypto.randomUUID()}`,
        message: t("disclosure.forgotten"),
      });
      onClose();
    } catch (error) {
      const denied =
        error instanceof MaisterError &&
        (error.code === "UNAUTHORIZED" || error.code === "UNAUTHENTICATED");

      feedback.error({
        mutationId: `brain:forget:error:${target.itemKey}:${crypto.randomUUID()}`,
        message: t(denied ? "errorAccess" : "disclosure.actionError"),
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <ConfirmDialog
      body={t("disclosure.forgetConfirmBody")}
      busy={busy}
      cancelLabel={t("cancel")}
      testId="memory-disclosure-confirm-forget"
      title={t("disclosure.forget")}
      titleId={titleId}
      onClose={onClose}
    >
      <div className="flex justify-end gap-2">
        <Button
          data-action="cancel"
          isDisabled={busy}
          variant="secondary"
          onPress={onClose}
        >
          {t("cancel")}
        </Button>
        <Button
          data-action="confirm"
          isDisabled={busy}
          variant="danger"
          onPress={() => void confirm()}
        >
          {t("disclosure.forget")}
        </Button>
      </div>
    </ConfirmDialog>
  );
}
