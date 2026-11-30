"use client";

import type { ReactElement } from "react";
import type {
  SpaceDiscussionDetail,
  SpaceDiscussionMessageDTO,
} from "@/lib/spaces/types";
import type { DiscussionBindTargetOption } from "./discussion-bind-modal";

import {
  ArchiveBoxIcon,
  ArrowPathIcon,
  ArrowUturnLeftIcon,
  DocumentTextIcon,
  FolderIcon,
  LinkIcon,
  LockClosedIcon,
  PaperAirplaneIcon,
  ShieldExclamationIcon,
  StopIcon,
} from "@heroicons/react/24/outline";
import { Button } from "@heroui/react";
import clsx from "clsx";
import { useTranslations } from "next-intl";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";

import { SpaceProposalCard } from "./space-proposal-card";
import { DiscussionBindModal } from "./discussion-bind-modal";
import { useSpaceDiscussion } from "./use-space-discussion";

import { useFeedback } from "@/components/feedback/feedback-provider";
import { useLibrarianHostComposer } from "@/components/librarian/librarian-provider";

export interface DiscussionScopeProjectOption {
  projectId: string;
  slug: string;
  name: string;
}

export interface DiscussionViewProps {
  viewerId: string;
  initialDetail: SpaceDiscussionDetail;
  initialMessages: SpaceDiscussionMessageDTO[];
  initialHasMoreBefore: boolean;
  initialViewerRevision: number;
  anchorMessageId?: string | null;
  scopeSpace?: { id: string; slug: string; name: string } | null;
  scopeProject?: { id: string; slug: string; name: string } | null;
  spaceProjects?: readonly DiscussionScopeProjectOption[];
  bindableSpaces?: readonly DiscussionBindTargetOption[];
  bindableProjects?: readonly DiscussionBindTargetOption[];
}

function formatMessageTime(iso: string): string {
  const date = new Date(iso);

  if (Number.isNaN(date.getTime())) return "";

  return date.toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function DiscussionView({
  viewerId,
  initialDetail,
  initialMessages,
  initialHasMoreBefore,
  initialViewerRevision,
  anchorMessageId = null,
  scopeSpace = null,
  scopeProject = null,
  spaceProjects = [],
  bindableSpaces = [],
  bindableProjects = [],
}: DiscussionViewProps): ReactElement {
  const t = useTranslations("spaces");
  const feedback = useFeedback();
  const router = useRouter();
  const [, startTransition] = useTransition();

  // Keep the upper-right Librarian panel in sheet mode beside this composer.
  useLibrarianHostComposer(true);

  const thread = useSpaceDiscussion({
    discussionId: initialDetail.discussion.id,
    viewerId,
    enabled: true,
    initialDetail,
    initialMessages,
    initialHasMoreBefore,
    initialViewerRevision,
    anchorMessageId,
  });

  const [bindOpen, setBindOpen] = useState(false);
  const [hashAnchorId, setHashAnchorId] = useState<string | null>(null);
  const scrolledAnchorRef = useRef<string | null>(null);

  useEffect(() => {
    const readHash = (): void => {
      const hash = window.location.hash;

      if (hash.startsWith("#msg-")) {
        setHashAnchorId(hash.slice("#msg-".length));
      }
    };

    readHash();
    window.addEventListener("hashchange", readHash);

    return () => window.removeEventListener("hashchange", readHash);
  }, []);

  const effectiveAnchorId = anchorMessageId ?? hashAnchorId;

  useEffect(() => {
    if (!effectiveAnchorId || scrolledAnchorRef.current === effectiveAnchorId) {
      return;
    }
    const element = document.getElementById(`msg-${effectiveAnchorId}`);

    if (!element) return;
    scrolledAnchorRef.current = effectiveAnchorId;
    if (typeof element.scrollIntoView === "function") {
      element.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [effectiveAnchorId, thread.messages]);

  const latestSeq = thread.messages.at(-1)?.seq ?? null;

  useEffect(() => {
    if (!latestSeq || thread.accessLost) return;
    void thread.markReadThrough(latestSeq);
  }, [latestSeq, thread.accessLost, thread.markReadThrough]);

  const detail = thread.detail ?? initialDetail;
  const { discussion } = detail;
  const activeTurn =
    detail.activeTurn &&
    (detail.activeTurn.status === "queued" ||
      detail.activeTurn.status === "running")
      ? detail.activeTurn
      : null;
  const retryableTurn = thread.retryableTurn;

  async function handleArchiveToggle(): Promise<void> {
    const desired = !discussion.archived;
    const ok = await thread.toggleArchive(desired);

    if (ok) {
      feedback.success({
        message: desired
          ? t("discussions.toastArchived")
          : t("discussions.toastRestored"),
        mutationId: `discussion-archive-${discussion.id}-${desired}`,
      });
      startTransition(() => router.refresh());
    }
  }

  async function handleSend(): Promise<void> {
    if (!detail.canSend || thread.accessLost || thread.sending) return;
    await thread.sendMessage();
  }

  return (
    <div
      className="mx-auto flex w-full max-w-4xl min-w-0 flex-col gap-4 text-ink"
      data-testid="discussion-view"
    >
      <header className="flex flex-wrap items-start justify-between gap-3 border-b border-line pb-4">
        <div className="min-w-0 flex-1 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="m-0 min-w-0 break-words text-xl font-semibold text-ink sm:text-2xl">
              {discussion.title}
            </h1>
            {discussion.scopeKind === "unbound" ? (
              <span
                className="rounded-full border border-line bg-ivory px-2.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-mute"
                data-testid="discussion-scope-badge"
              >
                {t("discussions.scopeUnbound")}
              </span>
            ) : discussion.scopeKind === "space" && discussion.spaceId ? (
              <Link
                className="inline-flex items-center gap-1 rounded-full border border-amber-line bg-amber-soft px-2.5 py-0.5 font-mono text-[10px] font-semibold text-amber hover:underline"
                data-testid="discussion-scope-badge"
                href={`/product/spaces/${discussion.spaceId}`}
                prefetch={false}
              >
                <FolderIcon aria-hidden="true" className="size-3" />
                <span>
                  {scopeSpace?.name ?? t("discussions.scopeSpaceFallback")}
                </span>
              </Link>
            ) : discussion.scopeKind === "project" && scopeProject ? (
              <Link
                className="inline-flex items-center gap-1 rounded-full border border-line bg-paper px-2.5 py-0.5 font-mono text-[10px] font-semibold text-ink hover:border-amber"
                data-testid="discussion-scope-badge"
                href={`/product/projects/${scopeProject.slug}`}
                prefetch={false}
              >
                <FolderIcon aria-hidden="true" className="size-3" />
                <span>{scopeProject.name}</span>
              </Link>
            ) : (
              <span
                className="rounded-full border border-line bg-ivory px-2.5 py-0.5 font-mono text-[10px] font-semibold text-mute"
                data-testid="discussion-scope-badge"
              >
                {t("discussions.scopeProjectFallback")}
              </span>
            )}
            {discussion.status === "closed" ? (
              <span className="rounded-full border border-line bg-ivory px-2 py-0.5 font-mono text-[10px] uppercase text-mute">
                {t("discussions.statusClosed")}
              </span>
            ) : null}
            {discussion.archived ? (
              <span className="rounded-full border border-line bg-ivory px-2 py-0.5 font-mono text-[10px] uppercase text-mute">
                {t("discussions.archivedBadge")}
              </span>
            ) : null}
          </div>
          <p className="m-0 font-mono text-[11px] text-mute">
            {thread.streamState === "live"
              ? t("discussions.streamLive")
              : thread.streamState === "reconnecting"
                ? t("discussions.streamReconnecting")
                : thread.streamState === "closed"
                  ? t("discussions.streamClosed")
                  : t("discussions.streamConnecting")}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {detail.canBind ? (
            <Button
              className="inline-flex items-center gap-1.5 rounded-lg border border-amber bg-amber px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-2"
              data-testid="discussion-bind-btn"
              isDisabled={Boolean(activeTurn) || thread.accessLost}
              size="sm"
              type="button"
              onPress={() => setBindOpen(true)}
            >
              <LinkIcon aria-hidden="true" className="size-3.5" />
              {t("discussions.bindAction")}
            </Button>
          ) : null}
          <Button
            className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-paper px-3 py-1.5 text-xs font-medium text-ink hover:bg-ivory"
            data-testid="discussion-archive-toggle"
            isDisabled={thread.archiveBusy || thread.accessLost}
            size="sm"
            type="button"
            variant="outline"
            onPress={() => void handleArchiveToggle()}
          >
            {discussion.archived ? (
              <>
                <ArrowUturnLeftIcon aria-hidden="true" className="size-3.5" />
                {t("discussions.restoreAction")}
              </>
            ) : (
              <>
                <ArchiveBoxIcon aria-hidden="true" className="size-3.5" />
                {t("discussions.archiveAction")}
              </>
            )}
          </Button>
        </div>
      </header>

      {thread.accessLost ? (
        <section
          className="flex items-start gap-2 rounded-xl border border-amber-line bg-amber-soft px-4 py-3 text-xs text-amber"
          data-testid="discussion-access-lost"
          role="alert"
        >
          <ShieldExclamationIcon
            aria-hidden="true"
            className="mt-0.5 size-4 shrink-0"
          />
          <p className="m-0">{t("errors.notFound")}</p>
        </section>
      ) : null}

      <section
        aria-label={t("discussions.transcriptLabel")}
        aria-live="polite"
        className="grid gap-3 rounded-xl border border-line bg-paper p-4"
        data-testid="discussion-messages"
        role="log"
      >
        {thread.hasMoreBefore ? (
          <div>
            <Button
              isDisabled={thread.loadingOlder}
              size="sm"
              type="button"
              variant="outline"
              onPress={() => void thread.loadOlder()}
            >
              {thread.loadingOlder
                ? t("discussions.loadingOlder")
                : t("discussions.loadOlder")}
            </Button>
          </div>
        ) : null}

        {thread.messages.length === 0 ? (
          <p className="m-0 py-6 text-center text-sm text-mute">
            {t("discussions.emptyMessages")}
          </p>
        ) : (
          thread.messages.map((message) => {
            const isAnchor = effectiveAnchorId === message.id;

            return (
              <article
                key={message.id}
                className={clsx(
                  "min-w-0 rounded-xl border p-3.5 text-sm",
                  message.role === "user"
                    ? "border-line bg-ivory/60"
                    : message.role === "system"
                      ? "border-line-soft bg-paper text-xs text-mute"
                      : "border-line bg-paper",
                  isAnchor && "ring-2 ring-amber",
                )}
                data-anchor-match={isAnchor ? "true" : undefined}
                data-seq={message.seq}
                data-testid="discussion-message"
                id={`msg-${message.id}`}
              >
                <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-mute">
                  <span className="font-mono font-semibold uppercase tracking-[0.06em] text-ink-2">
                    {message.role === "user"
                      ? t("discussions.roleUser")
                      : message.role === "assistant"
                        ? t("discussions.roleAssistant")
                        : t("discussions.roleSystem")}
                  </span>
                  <span className="font-mono">
                    #{message.seq}
                    {formatMessageTime(message.createdAt)
                      ? ` · ${formatMessageTime(message.createdAt)}`
                      : ""}
                  </span>
                </div>

                {message.restricted ? (
                  <p
                    className="m-0 inline-flex items-center gap-1.5 text-xs italic text-mute"
                    data-testid="discussion-message-restricted"
                  >
                    <LockClosedIcon
                      aria-hidden="true"
                      className="size-3.5 shrink-0"
                    />
                    <span>{t("discussions.messageRestricted")}</span>
                  </p>
                ) : (
                  <p className="m-0 whitespace-pre-wrap break-words leading-relaxed text-ink">
                    {message.body}
                  </p>
                )}

                {!message.restricted && message.citations.length > 0 ? (
                  <div
                    aria-label={t("discussions.citationsLabel")}
                    className="mt-2.5 flex flex-wrap gap-1.5"
                  >
                    {message.citations.map((citation, index) => (
                      <span
                        key={`${citation.sourceKind}-${citation.sourceId}-${index}`}
                        className={clsx(
                          "inline-flex max-w-full items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[10px]",
                          citation.available
                            ? "border-line bg-ivory text-ink-2"
                            : "border-line-soft bg-paper text-mute",
                        )}
                        data-available={citation.available ? "true" : "false"}
                        data-testid="discussion-citation"
                      >
                        <DocumentTextIcon
                          aria-hidden="true"
                          className="size-3 shrink-0"
                        />
                        <span
                          className="truncate"
                          title={
                            citation.available
                              ? (citation.sourceRevision ?? undefined)
                              : undefined
                          }
                        >
                          {citation.available &&
                          citation.sourceKind === "repo_file"
                            ? `${spaceProjects.find((project) => project.projectId === citation.projectId)?.slug ?? citation.sourceKind}/${citation.sourceId}`
                            : citation.sourceKind}
                          {citation.sourceRevision
                            ? ` · ${citation.sourceRevision}`
                            : ""}
                        </span>
                        {!citation.available ? (
                          <span className="shrink-0">
                            · {t("discussions.citationUnavailable")}
                          </span>
                        ) : null}
                      </span>
                    ))}
                  </div>
                ) : null}
              </article>
            );
          })
        )}
      </section>

      {detail.currentProposalId &&
      detail.currentProposalRevision &&
      !thread.accessLost ? (
        <SpaceProposalCard
          key={`${detail.currentProposalId}:${detail.discussion.scopeGeneration}:${detail.discussion.contextEpoch}:${thread.proposalAccessEpoch}`}
          discussionId={detail.discussion.id}
          expectedRevision={detail.currentProposalRevision}
          projects={spaceProjects}
          proposalId={detail.currentProposalId}
          scopeGeneration={detail.discussion.scopeGeneration}
        />
      ) : null}

      {activeTurn ? (
        <section
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-line bg-amber-soft/70 px-4 py-3 text-xs text-ink"
          data-testid="discussion-active-turn"
          role="status"
        >
          <span className="font-medium">
            {activeTurn.status === "queued"
              ? t("discussions.turnQueued")
              : t("discussions.turnRunning")}
          </span>
          <Button
            className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-paper px-3 py-1 text-xs font-medium text-ink hover:bg-ivory"
            data-testid="discussion-turn-cancel"
            isDisabled={thread.turnBusy}
            size="sm"
            type="button"
            variant="outline"
            onPress={() => void thread.cancelTurn(activeTurn)}
          >
            <StopIcon aria-hidden="true" className="size-3.5" />
            {t("discussions.turnCancel")}
          </Button>
        </section>
      ) : null}

      {!activeTurn && retryableTurn ? (
        <section
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-ivory px-4 py-3 text-xs text-ink"
          data-testid="discussion-turn-retry-banner"
          role="alert"
        >
          <span className="font-medium">
            {retryableTurn.status === "cancelled"
              ? t("discussions.turnCancelled")
              : retryableTurn.status === "timed_out"
                ? t("discussions.turnTimedOut")
                : retryableTurn.status === "stale_scope"
                  ? t("discussions.turnStaleScope")
                  : t("discussions.turnFailed")}
          </span>
          {detail.canSend && !thread.accessLost ? (
            <Button
              className="inline-flex items-center gap-1.5 rounded-lg border border-amber bg-amber px-3 py-1 text-xs font-semibold text-white hover:bg-amber-2"
              data-testid="discussion-turn-retry"
              isDisabled={thread.turnBusy}
              size="sm"
              type="button"
              onPress={() => void thread.retryTurn(retryableTurn)}
            >
              <ArrowPathIcon aria-hidden="true" className="size-3.5" />
              {t("discussions.turnRetry")}
            </Button>
          ) : null}
        </section>
      ) : null}

      <form
        className="grid gap-3 rounded-xl border border-line bg-paper p-4"
        onSubmit={(event) => {
          event.preventDefault();
          void handleSend();
        }}
      >
        {discussion.scopeKind === "space" && spaceProjects.length > 0 ? (
          <div
            aria-label={t("discussions.projectScopeLabel")}
            className="flex flex-wrap items-center gap-1.5"
            data-testid="discussion-scope-projects"
            role="group"
          >
            <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-mute">
              {t("discussions.projectScopeLabel")}:
            </span>
            {spaceProjects.map((project) => {
              const selected = thread.selectedProjectIds.includes(
                project.projectId,
              );

              return (
                <Button
                  key={project.projectId}
                  aria-pressed={selected}
                  className={clsx(
                    "h-6 min-w-0 rounded-full border px-2.5 text-[11px]",
                    selected
                      ? "border-amber bg-amber-soft font-semibold text-amber"
                      : "border-line bg-paper text-ink-2 hover:border-amber",
                  )}
                  size="sm"
                  type="button"
                  variant="ghost"
                  onPress={() =>
                    thread.toggleProjectSelection(project.projectId)
                  }
                >
                  {project.name}
                </Button>
              );
            })}
          </div>
        ) : null}

        <textarea
          aria-label={t("discussions.composerLabel")}
          className="block min-h-[84px] w-full resize-y rounded-lg border border-line bg-canvas px-3 py-2 text-sm text-ink outline-none focus:border-amber disabled:opacity-60"
          data-testid="discussion-composer"
          disabled={!detail.canSend || thread.accessLost}
          placeholder={
            detail.canSend
              ? t("discussions.composerPlaceholder")
              : t("discussions.composerReadOnly")
          }
          value={thread.draft}
          onChange={(event) => {
            thread.clearError();
            thread.setDraft(event.target.value);
          }}
          onKeyDown={(event) => {
            if (
              event.key === "Enter" &&
              !event.shiftKey &&
              !event.nativeEvent.isComposing
            ) {
              event.preventDefault();
              void handleSend();
            }
          }}
        />

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0 flex-1">
            {thread.errorKey ? (
              <p
                className="m-0 text-xs font-medium text-amber"
                data-testid="discussion-error"
                role="alert"
              >
                {t(thread.errorKey)}
              </p>
            ) : null}
          </div>
          <Button
            className="inline-flex items-center gap-1.5 rounded-lg border border-amber bg-amber px-4 py-1.5 text-xs font-semibold text-white hover:bg-amber-2"
            data-testid="discussion-send"
            isDisabled={
              !detail.canSend ||
              thread.accessLost ||
              thread.sending ||
              thread.draft.trim().length === 0
            }
            size="sm"
            type="submit"
          >
            <PaperAirplaneIcon aria-hidden="true" className="size-3.5" />
            {thread.sending
              ? t("discussions.sending")
              : t("discussions.sendAction")}
          </Button>
        </div>
      </form>

      {detail.canBind ? (
        <DiscussionBindModal
          hasActiveTurn={Boolean(activeTurn)}
          isOpen={bindOpen}
          projects={bindableProjects}
          spaces={bindableSpaces}
          onBound={() => {
            startTransition(() => router.refresh());
          }}
          onConfirm={thread.confirmBind}
          onOpenChange={setBindOpen}
          onPreview={thread.previewBind}
        />
      ) : null}
    </div>
  );
}
