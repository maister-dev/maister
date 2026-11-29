"use client";

import type { ReactElement } from "react";
import type { SpaceWorkDetails } from "@/lib/spaces/overview";
import type {
  SpaceDetail,
  SpaceDiscussionCreateResult,
  SpaceDiscussionSummary,
  SpaceOverviewGroupBy,
  SpaceInitiativeSummary,
} from "@/lib/spaces/types";
import type {
  SpaceClientProjectOption,
  SpaceClientUserOption,
} from "@/lib/spaces/ui-helpers";

import {
  AdjustmentsHorizontalIcon,
  ArrowPathIcon,
  ArrowTopRightOnSquareIcon,
  ChatBubbleLeftRightIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  FolderIcon,
  ShieldExclamationIcon,
} from "@heroicons/react/24/outline";
import { Button, Input } from "@heroui/react";
import { useTranslations } from "next-intl";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState, useTransition } from "react";

import { SpaceManagePanel } from "./space-manage-panel";

import { useFeedback } from "@/components/feedback/feedback-provider";
import { productProjectHref } from "@/lib/product-workspace/navigation";
import { readSpaceApiErrorKey } from "@/lib/spaces/ui-helpers";

export interface SpaceOverviewProps {
  workDetails: SpaceWorkDetails;
  initialSpace: SpaceDetail;
  discussions?: readonly SpaceDiscussionSummary[];
  groupBy: SpaceOverviewGroupBy;
  initiatives?: readonly SpaceInitiativeSummary[];
  isGlobalAdmin: boolean;
  enrollableProjects: readonly SpaceClientProjectOption[];
  candidateUsers: readonly SpaceClientUserOption[];
}

export function SpaceOverview({
  workDetails,
  initialSpace,
  discussions = [],
  initiatives = [],
  groupBy,
  isGlobalAdmin,
  enrollableProjects,
  candidateUsers,
}: SpaceOverviewProps): ReactElement {
  const t = useTranslations("spaces");
  const feedback = useFeedback();
  const router = useRouter();
  const [pending, startTransition] = useTransition();

  const [space, setSpace] = useState<SpaceDetail>(initialSpace);
  const [trackedRev, setTrackedRev] = useState(initialSpace.revision);

  if (initialSpace.revision !== trackedRev) {
    setTrackedRev(initialSpace.revision);
    setSpace(initialSpace);
  }

  const [manageOpen, setManageOpen] = useState(false);
  const [discussionsOpen, setDiscussionsOpen] = useState(true);
  const [creatingDiscussion, setCreatingDiscussion] = useState(false);
  const [discussionErrorKey, setDiscussionErrorKey] = useState<string | null>(
    null,
  );
  const createDiscussionKeyRef = useRef<string | null>(null);
  const [recoveryUserId, setRecoveryUserId] = useState("");
  const [recoveryReason, setRecoveryReason] = useState("");
  const [recoveryBusy, setRecoveryBusy] = useState(false);
  const [recoveryErrorKey, setRecoveryErrorKey] = useState<string | null>(null);
  const [restoreBusy, setRestoreBusy] = useState(false);

  const canShowManage =
    space.canEdit ||
    space.canManageMembers ||
    (workDetails.memberRole === "owner" && !space.ownerFrozen);
  const canStartDiscussion =
    space.status === "active" &&
    (workDetails.memberRole === "owner" ||
      workDetails.memberRole === "contributor");
  const activeSpaceProjects = space.projects.filter(
    (project) => project.status === "active",
  );

  async function handleNewDiscussion(): Promise<void> {
    if (!canStartDiscussion || creatingDiscussion) return;
    setCreatingDiscussion(true);
    setDiscussionErrorKey(null);
    createDiscussionKeyRef.current ??= crypto.randomUUID();

    try {
      const res = await fetch("/api/space-discussions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": createDiscussionKeyRef.current,
        },
        body: JSON.stringify({
          scopeKind: "space",
          spaceId: space.id,
        }),
      });

      if (!res.ok) {
        const parsed = await readSpaceApiErrorKey(res);

        if (parsed.key === "errors.idempotency_payload_mismatch") {
          createDiscussionKeyRef.current = null;
        }
        setDiscussionErrorKey(parsed.key);

        return;
      }

      const created = (await res.json()) as SpaceDiscussionCreateResult;

      createDiscussionKeyRef.current = null;
      startTransition(() => {
        router.push(`/product/discussions/${created.discussion.id}`);
        router.refresh();
      });
    } catch {
      setDiscussionErrorKey("errors.generic");
    } finally {
      setCreatingDiscussion(false);
    }
  }

  function changeGroupBy(next: SpaceOverviewGroupBy): void {
    if (next === groupBy) return;
    startTransition(() => {
      router.replace(`/product/spaces/${space.id}?groupBy=${next}`, {
        scroll: false,
      });
    });
  }

  async function handleRestore(): Promise<void> {
    setRestoreBusy(true);
    setRecoveryErrorKey(null);

    try {
      const res = await fetch(`/api/spaces/${space.id}`, {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "if-match": String(space.revision),
        },
        body: JSON.stringify({ action: "restore" }),
      });

      if (!res.ok) {
        const parsed = await readSpaceApiErrorKey(res);

        setRecoveryErrorKey(parsed.key);

        return;
      }

      const updated = (await res.json()) as SpaceDetail;

      setSpace(updated);
      setTrackedRev(updated.revision);
      feedback.success({
        message: t("toastRestored"),
        mutationId: `space-restore-${updated.id}-${updated.revision}`,
      });
      startTransition(() => router.refresh());
    } catch {
      setRecoveryErrorKey("errors.generic");
    } finally {
      setRestoreBusy(false);
    }
  }

  async function handleOrphanRecovery(): Promise<void> {
    if (!isGlobalAdmin || !recoveryUserId || !recoveryReason.trim()) return;

    setRecoveryBusy(true);
    setRecoveryErrorKey(null);

    try {
      const res = await fetch(`/api/spaces/${space.id}`, {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "if-match": String(space.revision),
        },
        body: JSON.stringify({
          action: "orphan_owner_recovery",
          targetUserId: recoveryUserId,
          reason: recoveryReason.trim(),
        }),
      });

      if (!res.ok) {
        const parsed = await readSpaceApiErrorKey(res);

        setRecoveryErrorKey(parsed.key);

        return;
      }

      const updated = (await res.json()) as SpaceDetail;

      setSpace(updated);
      setTrackedRev(updated.revision);
      setRecoveryUserId("");
      setRecoveryReason("");
      feedback.success({
        message: t("toastRecovered"),
        mutationId: `space-recover-${updated.id}-${updated.revision}`,
      });
      startTransition(() => router.refresh());
    } catch {
      setRecoveryErrorKey("errors.generic");
    } finally {
      setRecoveryBusy(false);
    }
  }

  return (
    <div className="grid gap-5 text-ink" data-testid="space-overview">
      <header className="flex flex-wrap items-start justify-between gap-4 border-b border-line pb-4">
        <div className="min-w-0 flex-1 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="m-0 text-2xl font-semibold text-ink">
              {space.name}
            </h1>
            <span
              className={
                space.status === "retired"
                  ? "rounded-full border border-line bg-ivory px-2.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-mute"
                  : "rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-emerald-700 dark:text-emerald-300"
              }
            >
              {space.status === "retired"
                ? t("statusRetired")
                : t("statusActive")}
            </span>
            {space.ownerFrozen ? (
              <span className="rounded-full border border-amber-line bg-amber-soft px-2.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-amber">
                {t("statusOwnerFrozen")}
              </span>
            ) : null}
          </div>

          {space.description ? (
            <p className="m-0 max-w-2xl text-sm text-mute">
              {space.description}
            </p>
          ) : null}

          {activeSpaceProjects.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5 pt-1">
              {activeSpaceProjects.map((project) => (
                <Link
                  key={project.projectId}
                  className="inline-flex items-center gap-1 rounded-full border border-line bg-paper px-2.5 py-0.5 text-xs font-medium text-ink hover:border-amber"
                  href={productProjectHref(project.slug, space.id)}
                  prefetch={false}
                >
                  <FolderIcon
                    aria-hidden="true"
                    className="size-3.5 text-mute"
                  />
                  <span>{project.name}</span>
                  {project.roleLabel ? (
                    <span className="font-mono text-[10px] text-mute">
                      · {project.roleLabel}
                    </span>
                  ) : null}
                </Link>
              ))}
            </div>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {canStartDiscussion ? (
            <Button
              className="inline-flex items-center gap-1.5 rounded-lg border border-amber bg-amber px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-2"
              data-testid="space-new-discussion-btn"
              isDisabled={creatingDiscussion || pending}
              size="sm"
              type="button"
              onPress={() => void handleNewDiscussion()}
            >
              <ChatBubbleLeftRightIcon
                aria-hidden="true"
                className="size-3.5"
              />
              {creatingDiscussion
                ? t("discussions.creating")
                : t("discussions.newSpaceDiscussion")}
            </Button>
          ) : null}
          <Link
            className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-paper px-3 py-1.5 text-xs font-medium text-ink hover:bg-ivory"
            href={`/spaces/${space.id}`}
            prefetch={false}
          >
            <ArrowTopRightOnSquareIcon
              aria-hidden="true"
              className="size-3.5"
            />
            {t("engineeringSpace")}
          </Link>
          {canShowManage ? (
            <Button
              aria-expanded={manageOpen}
              className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-paper px-3 py-1.5 text-xs font-medium text-ink hover:bg-ivory"
              size="sm"
              type="button"
              variant="outline"
              onPress={() => setManageOpen((current) => !current)}
            >
              <AdjustmentsHorizontalIcon
                aria-hidden="true"
                className="size-3.5"
              />
              {t("manageSpace")}
              {manageOpen ? (
                <ChevronDownIcon aria-hidden="true" className="size-3.5" />
              ) : (
                <ChevronRightIcon aria-hidden="true" className="size-3.5" />
              )}
            </Button>
          ) : null}
        </div>
      </header>

      {space.ownerFrozen ? (
        <section
          className="grid gap-3 rounded-xl border border-amber-line bg-amber-soft/60 p-4"
          data-testid="space-owner-frozen-banner"
        >
          <div className="flex items-start gap-2 text-xs text-ink">
            <ShieldExclamationIcon
              aria-hidden="true"
              className="mt-0.5 size-4 shrink-0 text-amber"
            />
            <p className="m-0">{t("ownerFrozenBanner")}</p>
          </div>
          {isGlobalAdmin ? (
            <div className="grid max-w-[600px] gap-2.5 rounded-lg border border-line bg-paper p-3">
              <h2 className="m-0 text-xs font-semibold text-ink">
                {t("orphanRecoveryTitle")}
              </h2>
              <p className="m-0 text-xs text-mute">
                {t("orphanRecoveryDescription")}
              </p>
              <label className="flex flex-col gap-1">
                <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-mute">
                  {t("orphanRecoveryUserLabel")}
                </span>
                <select
                  className="rounded-lg border border-line bg-paper px-3 py-1.5 text-xs text-ink outline-none focus:border-amber"
                  disabled={recoveryBusy}
                  value={recoveryUserId}
                  onChange={(e) => setRecoveryUserId(e.target.value)}
                >
                  <option value="">{t("selectUserPlaceholder")}</option>
                  {candidateUsers.map((candidate) => (
                    <option key={candidate.userId} value={candidate.userId}>
                      {candidate.displayName}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1">
                <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-mute">
                  {t("orphanRecoveryReasonLabel")}
                </span>
                <Input
                  className="rounded-lg border border-line bg-paper px-3 py-1.5 text-xs text-ink outline-none focus:border-amber"
                  disabled={recoveryBusy}
                  placeholder={t("orphanRecoveryReasonPlaceholder")}
                  type="text"
                  value={recoveryReason}
                  onChange={(e) => setRecoveryReason(e.target.value)}
                />
              </label>
              {recoveryErrorKey ? (
                <p className="m-0 text-xs text-amber" role="alert">
                  {t(recoveryErrorKey)}
                </p>
              ) : null}
              <div>
                <Button
                  className="rounded-lg border border-amber bg-amber px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-2"
                  isDisabled={
                    recoveryBusy ||
                    pending ||
                    !recoveryUserId ||
                    recoveryReason.trim().length === 0
                  }
                  size="sm"
                  type="button"
                  onPress={() => void handleOrphanRecovery()}
                >
                  {t("orphanRecoverySubmit")}
                </Button>
              </div>
            </div>
          ) : null}
        </section>
      ) : null}

      {space.status === "retired" ? (
        <section
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-ivory px-4 py-3 text-xs text-ink"
          data-testid="space-retired-banner"
        >
          <p className="m-0">{t("retiredBanner")}</p>
          {workDetails.memberRole === "owner" && !space.ownerFrozen ? (
            <Button
              className="inline-flex items-center gap-1.5 rounded-lg border border-amber bg-amber px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-2"
              isDisabled={restoreBusy || pending}
              size="sm"
              type="button"
              onPress={() => void handleRestore()}
            >
              <ArrowPathIcon aria-hidden="true" className="size-3.5" />
              {t("restoreSpace")}
            </Button>
          ) : null}
        </section>
      ) : null}

      {manageOpen && canShowManage ? (
        <SpaceManagePanel
          candidateUsers={candidateUsers}
          enrollableProjects={enrollableProjects}
          memberRole={workDetails.memberRole}
          space={space}
          onSpaceUpdated={(next) => {
            setSpace(next);
            setTrackedRev(next.revision);
          }}
        />
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          aria-label={t("groupByLabel")}
          className="inline-flex rounded-lg border border-line bg-paper p-0.5"
          role="group"
        >
          <Button
            aria-pressed={groupBy === "initiative"}
            className={
              groupBy === "initiative"
                ? "rounded-md bg-ivory px-3 py-1 text-xs font-semibold text-ink"
                : "rounded-md px-3 py-1 text-xs text-mute hover:text-ink"
            }
            size="sm"
            type="button"
            variant="ghost"
            onPress={() => changeGroupBy("initiative")}
          >
            {t("groupByInitiative")}
          </Button>
          <Button
            aria-pressed={groupBy === "project"}
            className={
              groupBy === "project"
                ? "rounded-md bg-ivory px-3 py-1 text-xs font-semibold text-ink"
                : "rounded-md px-3 py-1 text-xs text-mute hover:text-ink"
            }
            size="sm"
            type="button"
            variant="ghost"
            onPress={() => changeGroupBy("project")}
          >
            {t("groupByProject")}
          </Button>
        </div>

        <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-mute">
          <span>
            {t("stats.inProgress", { count: workDetails.totalInProgress })}
          </span>
          <span>·</span>
          <span>{t("stats.pending", { count: workDetails.totalPending })}</span>
          <span>·</span>
          <span>{t("stats.working", { count: workDetails.totalWorking })}</span>
        </div>
      </div>

      {groupBy === "initiative" && initiatives.length > 0 ? (
        <ul className="divide-y divide-line rounded-xl border border-line bg-paper px-4">
          {initiatives.map((initiative) => (
            <li
              key={initiative.initiativeId}
              className="flex flex-wrap items-center justify-between gap-2 py-3 text-sm"
            >
              <Link
                className="font-medium text-amber"
                href={`/product/spaces/${space.id}/initiatives/${initiative.initiativeId}`}
              >
                {initiative.title}
              </Link>
              <span className="text-xs text-mute">
                {t(`initiative.status.${initiative.status}`)}
              </span>
            </li>
          ))}
        </ul>
      ) : groupBy === "initiative" ? (
        <section
          className="rounded-xl border border-line bg-paper p-5 text-sm text-mute"
          data-testid="space-initiatives-empty"
        >
          <p className="m-0">{t("initiativesEmptyPhase1")}</p>
          <div className="mt-3">
            <Button
              size="sm"
              type="button"
              variant="outline"
              onPress={() => changeGroupBy("project")}
            >
              {t("groupByProject")}
            </Button>
          </div>
        </section>
      ) : workDetails.projects.length === 0 ? (
        <section
          className="rounded-xl border border-line bg-paper p-5"
          data-testid="space-empty-projects"
        >
          <p className="m-0 text-sm font-semibold text-ink">
            {t("emptyProjectsInSpace")}
          </p>
          {space.canEdit ? (
            <>
              <p className="mt-1 text-xs text-mute">{t("emptyProjectsHint")}</p>
              <div className="mt-3">
                <Button
                  className="inline-flex items-center gap-1.5 rounded-lg border border-amber bg-amber px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-2"
                  size="sm"
                  type="button"
                  onPress={() => setManageOpen(true)}
                >
                  <AdjustmentsHorizontalIcon
                    aria-hidden="true"
                    className="size-3.5"
                  />
                  {t("manageSpace")}
                </Button>
              </div>
            </>
          ) : null}
        </section>
      ) : (
        <section
          aria-label={t("authorizedProjectsTitle")}
          className="grid gap-3 md:grid-cols-2"
          data-testid="space-projects-grid"
        >
          {workDetails.projects.map((project) => (
            <article
              key={project.projectId}
              className="flex min-w-0 flex-col justify-between gap-3 rounded-xl border border-line bg-paper p-4"
            >
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Link
                    className="truncate text-base font-semibold text-ink hover:underline"
                    href={productProjectHref(project.slug, space.id)}
                    prefetch={false}
                  >
                    {project.name}
                  </Link>
                  {project.roleLabel ? (
                    <span className="rounded-full border border-line bg-ivory px-2 py-0.5 font-mono text-[10px] text-ink-2">
                      {project.roleLabel}
                    </span>
                  ) : null}
                </div>
                <div className="flex flex-wrap gap-3 font-mono text-[11px] text-mute">
                  <span>
                    {t("stats.inProgress", {
                      count: project.work.inProgress.length,
                    })}
                  </span>
                  <span>
                    {t("stats.pending", {
                      count:
                        project.work.pending.length +
                        project.work.intents.length,
                    })}
                  </span>
                  <span>
                    {t("stats.working", {
                      count: project.work.working.length,
                    })}
                  </span>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-3 border-t border-line-soft pt-2.5 text-xs">
                <Link
                  className="font-medium text-ink underline decoration-line underline-offset-4 hover:decoration-amber"
                  href={productProjectHref(project.slug, space.id)}
                  prefetch={false}
                >
                  {t("openProjectWork")}
                </Link>
                <Link
                  className="text-mute hover:text-ink"
                  href={`/projects/${project.slug}`}
                  prefetch={false}
                >
                  {t("openProjectBoard")}
                </Link>
              </div>
            </article>
          ))}
        </section>
      )}

      {discussionErrorKey ? (
        <p
          className="m-0 rounded-lg border border-amber-line bg-amber-soft px-3 py-2 text-xs text-amber"
          role="alert"
        >
          {t(discussionErrorKey)}
        </p>
      ) : null}

      <section
        aria-label={t("discussions.sectionTitle")}
        className="rounded-xl border border-line bg-paper p-4"
        data-testid="space-discussions-section"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button
            aria-expanded={discussionsOpen}
            className="inline-flex items-center gap-1.5 px-1 text-sm font-semibold text-ink"
            size="sm"
            type="button"
            variant="ghost"
            onPress={() => setDiscussionsOpen((open) => !open)}
          >
            {discussionsOpen ? (
              <ChevronDownIcon aria-hidden="true" className="size-4" />
            ) : (
              <ChevronRightIcon aria-hidden="true" className="size-4" />
            )}
            <ChatBubbleLeftRightIcon
              aria-hidden="true"
              className="size-4 text-mute"
            />
            <span>{t("discussions.sectionTitle")}</span>
            <span className="rounded-full border border-line bg-ivory px-2 py-0.5 font-mono text-[10px] text-ink-2">
              {discussions.length}
            </span>
          </Button>
        </div>
        {discussionsOpen ? (
          discussions.length === 0 ? (
            <p className="m-0 mt-2 text-xs text-mute">
              {t("discussions.emptyInSpace")}
            </p>
          ) : (
            <ul className="m-0 mt-2 grid gap-2 p-0">
              {discussions.map((discussion) => (
                <li
                  key={discussion.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line-soft px-3 py-2 text-xs"
                >
                  <Link
                    className="inline-flex min-w-0 flex-1 items-center gap-2 font-medium text-ink hover:underline"
                    href={`/product/discussions/${discussion.id}`}
                    prefetch={false}
                  >
                    <ChatBubbleLeftRightIcon
                      aria-hidden="true"
                      className="size-3.5 shrink-0 text-mute"
                    />
                    <span className="truncate">{discussion.title}</span>
                  </Link>
                  {discussion.status === "closed" ? (
                    <span className="rounded-full border border-line bg-ivory px-2 py-0.5 font-mono text-[10px] text-mute">
                      {t("discussions.statusClosed")}
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          )
        ) : null}
      </section>

      <section
        aria-label={t("referencesTitle")}
        className="rounded-xl border border-line bg-paper p-4"
        data-testid="space-references"
      >
        <h2 className="m-0 mb-2 text-sm font-semibold text-ink">
          {t("referencesTitle")}
        </h2>
        {space.references.length === 0 ? (
          <p className="m-0 text-xs text-mute">{t("referencesEmpty")}</p>
        ) : (
          <ul className="m-0 grid gap-2 p-0">
            {space.references.map((ref) => (
              <li
                key={ref.referenceId}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line-soft px-3 py-2 text-xs"
              >
                {ref.available ? (
                  <span className="font-mono text-ink">
                    {ref.refKind} · {ref.targetId}
                    {ref.targetRevision !== null
                      ? ` (r${ref.targetRevision})`
                      : ""}
                  </span>
                ) : (
                  <span className="text-mute">{t("referenceUnavailable")}</span>
                )}
                <span className="font-mono text-[10px] text-mute">
                  {ref.available
                    ? t("referenceAvailable")
                    : t("referenceUnavailable")}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
