"use client";

import type { ReactElement } from "react";
import type { ProductRunProject } from "@/lib/product-workspace/actions";
import type {
  ArchivedProjectConversationGroup,
  ConversationPage,
  ProjectConversation,
} from "@/lib/product-workspace/conversations";
import type { SpaceRailGroup } from "@/lib/spaces/overview";
import type {
  SpaceDiscussionCreateResult,
  SpaceDiscussionSummary,
} from "@/lib/spaces/types";
import type { SpaceClientProjectOption } from "@/lib/spaces/ui-helpers";

import {
  ArchiveBoxIcon,
  ArrowUturnLeftIcon,
  ChatBubbleLeftRightIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  LockClosedIcon,
  PlusIcon,
  UsersIcon,
} from "@heroicons/react/24/outline";
import { useTranslations } from "next-intl";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  Suspense,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  useTransition,
} from "react";

import { CreateSpaceModal } from "@/components/spaces/create-space-modal";
import { useConversationAttentionTick } from "@/components/attention/attention-stream-provider";
import { Button } from "@/components/ui/button";
import {
  changePersonalArchive,
  readArchivedProjectConversations,
  readProjectConversations,
  readProductRunProject,
} from "@/lib/product-workspace/actions";
import {
  parseSpaceOriginParam,
  productProjectHref,
} from "@/lib/product-workspace/navigation";
import { PRODUCT_PROJECT_CONVERSATIONS_CHANGED } from "@/lib/scratch-runs/visibility-contract";
import { readSpaceApiErrorKey } from "@/lib/spaces/ui-helpers";

const minWidth = 200;
const maxWidth = 340;
const defaultWidth = 250;
const widthStorageKey = "maister.product-project-rail.width";
const widthEvent = "maister:product-project-rail-resized";

function subscribeWidth(onChange: () => void): () => void {
  window.addEventListener("storage", onChange);
  window.addEventListener(widthEvent, onChange);

  return () => {
    window.removeEventListener("storage", onChange);
    window.removeEventListener(widthEvent, onChange);
  };
}

function storedWidth(): number {
  const value = Number(window.localStorage.getItem(widthStorageKey));

  return value >= minWidth && value <= maxWidth ? value : defaultWidth;
}

export interface RailwayProject {
  id: string;
  slug: string;
  name: string;
  canStart: boolean;
}

type ActiveRunProject = Readonly<{
  path: string;
  project: ProductRunProject;
}> | null;

function partitionProjectConversations(items: readonly ProjectConversation[]): {
  mine: ProjectConversation[];
  team: ProjectConversation[];
} {
  const mine: ProjectConversation[] = [];
  const team: ProjectConversation[] = [];

  for (const item of items) {
    (item.isOwn ? mine : team).push(item);
  }

  return { mine, team };
}

function ConversationRow({
  busy,
  current,
  onArchive,
  run,
}: {
  busy: boolean;
  current: boolean;
  onArchive: () => void;
  run: ProjectConversation;
}): ReactElement {
  const t = useTranslations("productWorkspace");
  const archiveLabel = t("moveToMyArchive");
  const visibilityLabel =
    run.visibility === "private"
      ? t("visibilityPrivate")
      : t("visibilityProject");
  const VisibilityIcon =
    run.visibility === "private" ? LockClosedIcon : UsersIcon;

  return (
    <li className="flex min-w-0 items-start gap-1 py-1">
      {run.isOwn && run.visibility ? (
        <span
          aria-label={visibilityLabel}
          className="mt-1 shrink-0 text-mute"
          role="img"
          title={visibilityLabel}
        >
          <VisibilityIcon aria-hidden="true" className="size-3" />
        </span>
      ) : null}
      <div className="min-w-0 flex-1">
        <Link
          aria-current={current ? "page" : undefined}
          className="block truncate hover:text-ink aria-[current=page]:font-semibold"
          href={run.href}
          prefetch={false}
          title={run.title ?? undefined}
        >
          {run.title ?? t("conversation")}
        </Link>
        {!run.isOwn && run.authorName ? (
          <div className="mt-0.5 flex min-w-0 items-center gap-1 text-[10px] text-mute">
            {run.authorInitials ? (
              <span
                aria-hidden="true"
                className="rounded bg-ivory px-0.5 font-mono"
              >
                {run.authorInitials}
              </span>
            ) : null}
            <span className="truncate" title={run.authorName}>
              {run.authorName}
            </span>
          </div>
        ) : null}
      </div>
      {run.task ? (
        <Link
          className="shrink-0 rounded bg-ivory px-1 font-mono text-[10px]"
          href={run.task.href}
          prefetch={false}
        >
          {run.task.key}
        </Link>
      ) : null}
      <Button
        isIconOnly
        aria-label={archiveLabel}
        className="size-6 min-w-0 shrink-0 p-0 text-mute hover:text-ink"
        isDisabled={busy}
        size="sm"
        title={archiveLabel}
        type="button"
        variant="ghost"
        onClick={onArchive}
      >
        <ArchiveBoxIcon aria-hidden="true" className="size-3.5" />
      </Button>
    </li>
  );
}

function ProjectSection({
  active,
  activeTeamConversation,
  fromSpaceId,
  onArchiveChange,
  project,
  refreshVersion = 0,
}: {
  active: boolean;
  activeTeamConversation: boolean;
  fromSpaceId?: string | null;
  onArchiveChange?: () => void;
  project: RailwayProject;
  refreshVersion?: number;
}): ReactElement {
  const t = useTranslations("productWorkspace");
  const pathname = usePathname();
  const [expanded, setExpanded] = useState<boolean | null>(null);
  const open = expanded ?? active;
  const [loaded, setLoaded] = useState<{
    version: number;
    page: ConversationPage;
  } | null>(null);
  const data = loaded?.version === refreshVersion ? loaded.page : null;
  const [teamPreference, setTeamPreference] = useState<{
    path: string;
    open: boolean;
  } | null>(null);
  const teamListId = useId();
  const [failed, setFailed] = useState(false);
  const [archiveFailed, setArchiveFailed] = useState(false);
  const [undo, setUndo] = useState<ProjectConversation | null>(null);
  const [busy, startTransition] = useTransition();
  const generation = useRef(0);
  const basePath = `/product/projects/${project.slug}`;
  const href = productProjectHref(project.slug, fromSpaceId);
  const { mine, team } = partitionProjectConversations(data?.items ?? []);
  const teamOpen =
    teamPreference?.path === pathname
      ? teamPreference.open
      : activeTeamConversation || team.some((run) => run.href === pathname);

  async function load(cursor?: string): Promise<boolean> {
    const current = ++generation.current;

    setFailed(false);
    const page = await readProjectConversations(
      project.id,
      false,
      cursor,
    ).catch(() => null);

    if (current !== generation.current) return false;
    if (!page) {
      setFailed(true);

      return false;
    }
    setLoaded({
      version: refreshVersion,
      page:
        cursor && data
          ? { items: [...data.items, ...page.items], next: page.next }
          : page,
    });

    return true;
  }

  const loadOnOpen = useEffectEvent((): void => {
    if (data) return;
    startTransition(async () => {
      await load();
    });
  });

  useEffect(() => {
    if (open) loadOnOpen();
  }, [open, refreshVersion]);

  function archive(run: ProjectConversation, desired: boolean): void {
    setArchiveFailed(false);
    startTransition(async () => {
      if (!(await changePersonalArchive(run.id, desired).catch(() => false))) {
        setArchiveFailed(true);

        return;
      }
      setUndo(desired ? run : null);
      await load();
      onArchiveChange?.();
    });
  }

  return (
    <li className="min-w-0 rounded-md px-2 py-1 hover:bg-ivory/50">
      <div className="flex items-center gap-1">
        <Button
          aria-expanded={open}
          aria-label={project.name}
          className="shrink-0 px-1 text-mute"
          size="sm"
          type="button"
          variant="ghost"
          onClick={() => setExpanded(!open)}
        >
          {open ? (
            <ChevronDownIcon className="size-3.5" />
          ) : (
            <ChevronRightIcon className="size-3.5" />
          )}
        </Button>
        <Link
          aria-current={pathname === basePath && active ? "page" : undefined}
          className="min-w-0 flex-1 truncate font-semibold text-ink"
          href={href}
          prefetch={false}
        >
          {project.name}
        </Link>
        {project.canStart ? (
          <Link
            aria-label={`${t("newChat")} · ${project.name}`}
            className="px-1 text-mute hover:text-ink"
            href={`${basePath}/new`}
            prefetch={false}
          >
            <PlusIcon className="size-4" />
          </Link>
        ) : null}
      </div>
      {open ? (
        <div className="pl-4 pr-1 pt-0.5">
          <Link
            className="my-0.5 block rounded px-2 py-1 text-center text-[11.5px] font-medium text-ink-2 transition-colors hover:bg-ivory hover:text-ink"
            href={href}
            prefetch={false}
          >
            {t("projectWork")}
          </Link>
          {failed ? (
            <p className="py-1 text-[11px] text-danger" role="alert">
              {t("readFailed")}{" "}
              <Button
                size="sm"
                type="button"
                variant="ghost"
                onClick={() =>
                  startTransition(async () => {
                    await load();
                  })
                }
              >
                {t("retry")}
              </Button>
            </p>
          ) : null}
          {!data && busy ? (
            <p
              className="py-1 text-center text-[11px] text-mute-2"
              role="status"
            >
              {t("loading")}
            </p>
          ) : null}
          {data?.items.length === 0 && !data.next ? (
            <p className="py-1 text-center text-[11px] text-mute-2">
              {t("empty")}
            </p>
          ) : null}
          {mine.length > 0 ? (
            <>
              <h3 className="mb-0.5 mt-2 text-[10px] font-medium text-mute">
                {t("myConversations")}
              </h3>
              <ul aria-label={t("myConversations")}>
                {mine.map((run) => (
                  <ConversationRow
                    key={run.id}
                    busy={busy}
                    current={pathname === run.href}
                    run={run}
                    onArchive={() => archive(run, true)}
                  />
                ))}
              </ul>
            </>
          ) : null}
          {team.length > 0 || (activeTeamConversation && data?.next) ? (
            <>
              <Button
                aria-controls={teamListId}
                aria-expanded={teamOpen}
                aria-label={t("teamConversations")}
                className="mt-1 justify-start px-0 text-[10px] text-mute"
                size="sm"
                type="button"
                variant="ghost"
                onClick={() =>
                  setTeamPreference({ path: pathname, open: !teamOpen })
                }
              >
                {teamOpen ? (
                  <ChevronDownIcon aria-hidden="true" className="size-3" />
                ) : (
                  <ChevronRightIcon aria-hidden="true" className="size-3" />
                )}
                {t("teamConversations")}
              </Button>
              <ul
                aria-label={t("teamConversations")}
                hidden={!teamOpen}
                id={teamListId}
              >
                {teamOpen
                  ? team.map((run) => (
                      <ConversationRow
                        key={run.id}
                        busy={busy}
                        current={pathname === run.href}
                        run={run}
                        onArchive={() => archive(run, true)}
                      />
                    ))
                  : null}
              </ul>
            </>
          ) : null}
          {data?.next ? (
            <Button
              className="block py-1"
              isDisabled={busy}
              size="sm"
              type="button"
              variant="ghost"
              onClick={() =>
                startTransition(async () => {
                  await load(data.next ?? undefined);
                })
              }
            >
              {t("more")}
            </Button>
          ) : null}
          {undo ? (
            <Button
              className="block py-1 font-semibold"
              isDisabled={busy}
              size="sm"
              type="button"
              variant="ghost"
              onClick={() => archive(undo, false)}
            >
              {t("undo")}
            </Button>
          ) : null}
          {archiveFailed ? (
            <p className="py-1 text-[11px] text-danger" role="alert">
              {t("archiveFailed")}
            </p>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

function SpaceSection({
  activeDiscussionId,
  activeFromSpace,
  activeProjectSlug,
  onArchiveChange,
  refreshVersion,
  runProject,
  space,
}: {
  activeDiscussionId: string | undefined;
  activeFromSpace: string | null;
  activeProjectSlug: string | undefined;
  onArchiveChange?: () => void;
  refreshVersion?: number;
  runProject: ActiveRunProject;
  space: SpaceRailGroup;
}): ReactElement {
  const tSpaces = useTranslations("spaces");
  const pathname = usePathname();
  const spaceHref = `/product/spaces/${space.id}`;
  const hasActiveDiscussion = Boolean(
    activeDiscussionId &&
    space.discussions.some(
      (discussion) => discussion.id === activeDiscussionId,
    ),
  );
  const isSpaceActive =
    pathname === spaceHref ||
    activeFromSpace === space.id.toLowerCase() ||
    hasActiveDiscussion;
  const [expanded, setExpanded] = useState<boolean | null>(null);
  const open = expanded ?? isSpaceActive;

  return (
    <li className="min-w-0 rounded-md px-2 py-1">
      <div className="flex items-center gap-1">
        <Button
          aria-expanded={open}
          aria-label={space.name}
          className="shrink-0 px-1 text-mute"
          size="sm"
          type="button"
          variant="ghost"
          onClick={() => setExpanded(!open)}
        >
          {open ? (
            <ChevronDownIcon className="size-3.5" />
          ) : (
            <ChevronRightIcon className="size-3.5" />
          )}
        </Button>
        <Link
          aria-current={pathname === spaceHref ? "page" : undefined}
          className="min-w-0 flex-1 truncate font-semibold text-ink hover:underline aria-[current=page]:text-amber"
          href={spaceHref}
          prefetch={false}
        >
          {space.name}
        </Link>
        {space.status === "retired" ? (
          <span className="shrink-0 rounded border border-line bg-ivory px-1 font-mono text-[9px] text-mute">
            {tSpaces("statusRetired")}
          </span>
        ) : null}
      </div>
      {open ? (
        <div className="space-y-1 pl-3 pt-1">
          {space.discussions.length > 0 ? (
            <ul className="grid gap-0.5">
              {space.discussions.map((discussion) => {
                const href = `/product/discussions/${discussion.id}`;

                return (
                  <li key={discussion.id} className="min-w-0">
                    <Link
                      aria-current={
                        activeDiscussionId === discussion.id
                          ? "page"
                          : undefined
                      }
                      className="flex min-w-0 items-center gap-1.5 rounded px-2 py-1 text-ink-2 hover:bg-ivory/60 hover:text-ink aria-[current=page]:bg-ivory aria-[current=page]:font-semibold aria-[current=page]:text-ink"
                      href={href}
                      prefetch={false}
                      title={discussion.title}
                    >
                      <ChatBubbleLeftRightIcon
                        aria-hidden="true"
                        className="size-3.5 shrink-0 text-mute"
                      />
                      <span className="min-w-0 flex-1 truncate">
                        {discussion.title}
                      </span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          ) : null}
          {space.initiatives?.length ? (
            <ul className="grid gap-0.5">
              {space.initiatives.map((initiative) => {
                const href = `/product/spaces/${space.id}/initiatives/${initiative.initiativeId}`;

                return (
                  <li key={initiative.initiativeId}>
                    <Link
                      aria-current={pathname === href ? "page" : undefined}
                      className="flex items-center gap-1.5 rounded px-2 py-1 text-ink-2 hover:bg-ivory/60"
                      href={href}
                      prefetch={false}
                    >
                      <span className="font-mono text-mute">
                        I-{initiative.keySeq}
                      </span>
                      <span className="truncate">{initiative.title}</span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          ) : null}
          {space.projects.length === 0 ? (
            <p className="px-2 py-1 text-[11px] text-mute">
              {tSpaces("emptyProjectsInSpace")}
            </p>
          ) : (
            <ul className="grid gap-0.5">
              {space.projects.map((project) => (
                <ProjectSection
                  key={`${space.id}-${project.id}`}
                  active={
                    (activeProjectSlug === project.slug &&
                      activeFromSpace === space.id.toLowerCase()) ||
                    (runProject?.path === pathname &&
                      runProject.project.id === project.id &&
                      activeFromSpace === space.id.toLowerCase())
                  }
                  activeTeamConversation={
                    runProject?.path === pathname &&
                    runProject.project.id === project.id &&
                    !runProject.project.isOwn
                  }
                  fromSpaceId={space.id}
                  project={project}
                  refreshVersion={refreshVersion}
                  onArchiveChange={onArchiveChange}
                />
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </li>
  );
}

function FromSpaceReader({
  onChange,
}: {
  onChange: (value: string | null) => void;
}): null {
  const searchParams = useSearchParams();
  const value = parseSpaceOriginParam(
    searchParams.get("fromSpace") ?? undefined,
  );

  useEffect(() => {
    onChange(value);
  }, [onChange, value]);

  return null;
}

function SpacesRailSection({
  activeDiscussionId,
  activeProjectSlug,
  mobile,
  onArchiveChange,
  refreshVersion,
  runProject,
  spaces,
}: {
  activeDiscussionId: string | undefined;
  activeProjectSlug: string | undefined;
  mobile?: boolean;
  onArchiveChange?: () => void;
  refreshVersion?: number;
  runProject: ActiveRunProject;
  spaces: readonly SpaceRailGroup[];
}): ReactElement | null {
  const [activeFromSpace, setActiveFromSpace] = useState<string | null>(null);

  if (spaces.length === 0) return null;

  return (
    <>
      <Suspense fallback={null}>
        <FromSpaceReader onChange={setActiveFromSpace} />
      </Suspense>
      <ul
        className="mb-1 text-xs text-ink-2"
        data-testid={mobile ? undefined : "product-spaces-rail"}
      >
        {spaces.map((space) => (
          <SpaceSection
            key={space.id}
            activeDiscussionId={activeDiscussionId}
            activeFromSpace={activeFromSpace}
            activeProjectSlug={activeProjectSlug}
            refreshVersion={refreshVersion}
            runProject={runProject}
            space={space}
            onArchiveChange={onArchiveChange}
          />
        ))}
      </ul>
    </>
  );
}

function UnboundDiscussionsSection({
  activeDiscussionId,
  canCreateUnbound,
  discussions,
  mobile,
}: {
  activeDiscussionId: string | undefined;
  canCreateUnbound: boolean;
  discussions: readonly SpaceDiscussionSummary[];
  mobile?: boolean;
}): ReactElement | null {
  const tSpaces = useTranslations("spaces");
  const router = useRouter();
  const [creating, setCreating] = useState(false);
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const [, startTransition] = useTransition();

  if (!canCreateUnbound && discussions.length === 0) return null;

  async function createUnbound(): Promise<void> {
    if (creating) return;
    setCreating(true);
    setErrorKey(null);

    try {
      const res = await fetch("/api/space-discussions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": crypto.randomUUID(),
        },
        body: JSON.stringify({ scopeKind: "unbound" }),
      });

      if (!res.ok) {
        const parsed = await readSpaceApiErrorKey(res);

        setErrorKey(parsed.key);

        return;
      }

      const created = (await res.json()) as SpaceDiscussionCreateResult;

      startTransition(() => {
        router.push(`/product/discussions/${created.discussion.id}`);
        router.refresh();
      });
    } catch {
      setErrorKey("errors.generic");
    } finally {
      setCreating(false);
    }
  }

  return (
    <section
      aria-label={tSpaces("discussions.unboundHeading")}
      className="mt-2 border-t border-line-soft pt-2"
      data-testid={mobile ? undefined : "product-unbound-rail"}
    >
      <div className="mb-1 flex items-center justify-between gap-1 px-2">
        <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-mute">
          {tSpaces("discussions.unboundHeading")}
        </span>
        {canCreateUnbound ? (
          <Button
            aria-label={tSpaces("discussions.newUnbound")}
            className="h-6 min-w-0 gap-1 px-1.5 text-[11px] text-mute hover:text-ink"
            data-testid={
              mobile
                ? "mobile-new-unbound-discussion-btn"
                : "new-unbound-discussion-btn"
            }
            isDisabled={creating}
            size="sm"
            type="button"
            variant="ghost"
            onPress={() => void createUnbound()}
          >
            <PlusIcon aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="truncate">{tSpaces("discussions.newShort")}</span>
          </Button>
        ) : null}
      </div>
      {errorKey ? (
        <p className="px-2 py-1 text-[11px] text-amber" role="alert">
          {tSpaces(errorKey)}
        </p>
      ) : null}
      {discussions.length > 0 ? (
        <ul className="grid gap-0.5 px-1 text-xs text-ink-2">
          {discussions.map((discussion) => {
            const href = `/product/discussions/${discussion.id}`;

            return (
              <li key={discussion.id} className="min-w-0">
                <Link
                  aria-current={
                    activeDiscussionId === discussion.id ? "page" : undefined
                  }
                  className="flex min-w-0 items-center gap-1.5 rounded px-2 py-1 hover:bg-ivory/60 hover:text-ink aria-[current=page]:bg-ivory aria-[current=page]:font-semibold aria-[current=page]:text-ink"
                  href={href}
                  prefetch={false}
                  title={discussion.title}
                >
                  <ChatBubbleLeftRightIcon
                    aria-hidden="true"
                    className="size-3.5 shrink-0 text-mute"
                  />
                  <span className="min-w-0 flex-1 truncate">
                    {discussion.title}
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}

function ArchivedDiscussionsFooter({
  activeDiscussionId,
  archiveVersion,
  discussions,
  mobile,
  onRestored,
}: {
  activeDiscussionId: string | undefined;
  archiveVersion: number;
  discussions: readonly SpaceDiscussionSummary[];
  mobile?: boolean;
  onRestored: () => void;
}): ReactElement {
  const t = useTranslations("productWorkspace");
  const tSpaces = useTranslations("spaces");
  const pathname = usePathname();
  const hasActiveArchived = Boolean(
    activeDiscussionId &&
    discussions.some((discussion) => discussion.id === activeDiscussionId),
  );
  const [expanded, setExpanded] = useState<boolean | null>(null);
  const open = expanded ?? hasActiveArchived;
  const [loaded, setLoaded] = useState<{
    version: number;
    groups: ArchivedProjectConversationGroup[];
  } | null>(null);
  const projectGroups =
    loaded?.version === archiveVersion ? loaded.groups : null;
  const [failed, setFailed] = useState(false);
  const [restoreFailed, setRestoreFailed] = useState(false);
  const [busy, startTransition] = useTransition();
  const generation = useRef(0);

  async function loadProjectArchives(): Promise<void> {
    const current = ++generation.current;

    setFailed(false);
    const loaded = await readArchivedProjectConversations().catch(() => null);

    if (current !== generation.current) return;
    if (!loaded) {
      setFailed(true);

      return;
    }
    setLoaded({ version: archiveVersion, groups: loaded });
  }

  const loadOnOpen = useEffectEvent((): void => {
    if (projectGroups !== null) return;
    startTransition(async () => {
      await loadProjectArchives();
    });
  });

  useEffect(() => {
    if (open) loadOnOpen();
  }, [open, archiveVersion]);

  function restoreRun(runId: string): void {
    setRestoreFailed(false);
    startTransition(async () => {
      if (!(await changePersonalArchive(runId, false).catch(() => false))) {
        setRestoreFailed(true);

        return;
      }
      await loadProjectArchives();
      onRestored();
    });
  }

  const archivedProjectCount =
    projectGroups?.reduce((sum, group) => sum + group.items.length, 0) ?? 0;
  const totalCount = discussions.length + archivedProjectCount;
  const isEmpty =
    discussions.length === 0 &&
    projectGroups !== null &&
    projectGroups.length === 0;

  return (
    <section
      aria-label={tSpaces("discussions.archiveHeading")}
      className="mt-auto shrink-0 border-t border-line bg-paper pb-1.5 pt-1.5"
      data-testid={mobile ? undefined : "product-discussions-archive"}
    >
      <Button
        aria-expanded={open}
        className="flex w-full items-center justify-between px-2 py-1 text-left font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-mute hover:text-ink"
        size="sm"
        type="button"
        variant="ghost"
        onPress={() => setExpanded(!open)}
      >
        <span className="inline-flex items-center gap-1">
          {open ? (
            <ChevronDownIcon aria-hidden="true" className="size-3" />
          ) : (
            <ChevronRightIcon aria-hidden="true" className="size-3" />
          )}
          <ArchiveBoxIcon aria-hidden="true" className="size-3" />
          {tSpaces("discussions.archiveHeading")}
        </span>
        {totalCount > 0 ? (
          <span className="rounded bg-ivory px-1 font-mono text-[10px] text-ink-2">
            {totalCount}
          </span>
        ) : null}
      </Button>
      {open ? (
        <div className="mt-1 max-h-56 overflow-y-auto px-1">
          {failed ? (
            <p className="px-2 py-1 text-[11px] text-danger" role="alert">
              {t("readFailed")}{" "}
              <Button
                size="sm"
                type="button"
                variant="ghost"
                onClick={() =>
                  startTransition(async () => {
                    await loadProjectArchives();
                  })
                }
              >
                {t("retry")}
              </Button>
            </p>
          ) : null}
          {restoreFailed ? (
            <p className="px-2 py-1 text-[11px] text-danger" role="alert">
              {t("archiveFailed")}
            </p>
          ) : null}
          {projectGroups === null && busy ? (
            <p className="px-2 py-1 text-[11px] text-mute-2" role="status">
              {t("loading")}
            </p>
          ) : null}
          {isEmpty ? (
            <p className="px-2 py-1 text-[11px] text-mute-2">
              {tSpaces("discussions.archiveEmpty")}
            </p>
          ) : null}
          {discussions.length > 0 ? (
            <ul className="grid gap-0.5 text-xs text-ink-2">
              {discussions.map((discussion) => {
                const href = `/product/discussions/${discussion.id}`;

                return (
                  <li key={discussion.id} className="min-w-0">
                    <Link
                      aria-current={
                        activeDiscussionId === discussion.id
                          ? "page"
                          : undefined
                      }
                      className="flex min-w-0 items-center gap-1.5 rounded px-2 py-1 text-mute hover:bg-ivory/60 hover:text-ink aria-[current=page]:bg-ivory aria-[current=page]:font-semibold aria-[current=page]:text-ink"
                      href={href}
                      prefetch={false}
                      title={discussion.title}
                    >
                      <ArchiveBoxIcon
                        aria-hidden="true"
                        className="size-3.5 shrink-0"
                      />
                      <span className="min-w-0 flex-1 truncate">
                        {discussion.title}
                      </span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          ) : null}
          {projectGroups && projectGroups.length > 0 ? (
            <div
              className={
                discussions.length > 0 ? "mt-2 space-y-2" : "space-y-2"
              }
            >
              {projectGroups.map((group) => (
                <div key={group.projectId}>
                  <div className="truncate px-2 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-mute">
                    {group.projectName}
                  </div>
                  <ul className="grid gap-0.5 text-xs text-ink-2">
                    {group.items.map((run) => (
                      <li
                        key={run.id}
                        className="flex min-w-0 items-center gap-1 rounded px-2 py-1 text-mute hover:bg-ivory/60 hover:text-ink"
                      >
                        <Link
                          aria-current={
                            pathname === run.href ? "page" : undefined
                          }
                          className="min-w-0 flex-1 truncate aria-[current=page]:font-semibold aria-[current=page]:text-ink"
                          href={run.href}
                          prefetch={false}
                          title={run.title ?? undefined}
                        >
                          {run.title ?? t("conversation")}
                        </Link>
                        {run.task ? (
                          <Link
                            className="shrink-0 rounded bg-ivory px-1 font-mono text-[10px]"
                            href={run.task.href}
                            prefetch={false}
                          >
                            {run.task.key}
                          </Link>
                        ) : null}
                        <Button
                          isIconOnly
                          aria-label={t("restoreFromMyArchive")}
                          className="size-6 min-w-0 shrink-0 p-0 text-mute hover:text-ink"
                          isDisabled={busy}
                          size="sm"
                          title={t("restoreFromMyArchive")}
                          type="button"
                          variant="ghost"
                          onClick={() => restoreRun(run.id)}
                        >
                          <ArrowUturnLeftIcon className="size-3.5" />
                        </Button>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

export function ProjectRail({
  projects,
  spaces = [],
  unboundDiscussions = [],
  archivedDiscussions = [],
  canCreateSpace = false,
  enrollableProjects = [],
  mobile,
}: {
  projects: readonly RailwayProject[];
  spaces?: readonly SpaceRailGroup[];
  unboundDiscussions?: readonly SpaceDiscussionSummary[];
  archivedDiscussions?: readonly SpaceDiscussionSummary[];
  canCreateSpace?: boolean;
  enrollableProjects?: readonly SpaceClientProjectOption[];
  mobile?: boolean;
}): ReactElement {
  const t = useTranslations("productWorkspace");
  const tSpaces = useTranslations("spaces");
  const pathname = usePathname();
  const width = useSyncExternalStore(
    subscribeWidth,
    storedWidth,
    () => defaultWidth,
  );
  const [runProject, setRunProject] = useState<ActiveRunProject>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [archiveVersion, setArchiveVersion] = useState(0);
  const [projectRefreshVersion, setProjectRefreshVersion] = useState(0);
  const conversationTick = useConversationAttentionTick();
  const drag = useRef<{ startX: number; width: number } | null>(null);
  const slug = /^\/(?:product\/)?projects\/([^/]+)(?:\/|$)/.exec(pathname)?.[1];
  const activeDiscussionId = /^\/product\/discussions\/([^/]+)$/.exec(
    pathname,
  )?.[1];

  useEffect(() => {
    const runId = /^\/(?:runs|scratch-runs)\/([^/]+)(?:\/|$)/.exec(
      pathname,
    )?.[1];

    if (!runId) return;
    let current = true;

    void readProductRunProject(runId)
      .catch(() => null)
      .then((project) => {
        if (current)
          setRunProject(project ? { path: pathname, project } : null);
      });

    return () => {
      current = false;
    };
  }, [pathname, conversationTick]);

  useEffect(() => {
    function refreshConversations(): void {
      setProjectRefreshVersion((version) => version + 1);
      setArchiveVersion((version) => version + 1);
    }

    window.addEventListener(
      PRODUCT_PROJECT_CONVERSATIONS_CHANGED,
      refreshConversations,
    );

    return () =>
      window.removeEventListener(
        PRODUCT_PROJECT_CONVERSATIONS_CHANGED,
        refreshConversations,
      );
  }, []);

  function resize(proposed: number): void {
    const next = Math.min(maxWidth, Math.max(minWidth, proposed));

    window.localStorage.setItem(widthStorageKey, String(next));
    window.dispatchEvent(new Event(widthEvent));
  }

  return (
    <div
      className={
        mobile
          ? "flex w-full flex-col"
          : "relative flex min-h-0 flex-1 shrink-0 flex-col px-1"
      }
      style={mobile ? undefined : { width }}
    >
      {!mobile ? (
        // The ARIA window splitter pattern uses a focusable separator with keyboard input.
        // eslint-disable-next-line jsx-a11y-x/no-noninteractive-element-interactions
        <div
          aria-controls="product-project-rail"
          aria-label={t("railWidth")}
          aria-orientation="vertical"
          aria-valuemax={maxWidth}
          aria-valuemin={minWidth}
          aria-valuenow={width}
          className="absolute inset-y-0 right-0 z-10 w-1.5 cursor-col-resize touch-none hover:bg-amber focus-visible:bg-amber"
          role="separator"
          // eslint-disable-next-line jsx-a11y-x/no-noninteractive-tabindex
          tabIndex={0}
          onKeyDown={(event) => {
            const delta = {
              ArrowLeft: width - 10,
              ArrowRight: width + 10,
              Home: minWidth,
              End: maxWidth,
            };
            const proposed = delta[event.key as keyof typeof delta];

            if (typeof proposed !== "number") return;
            event.preventDefault();
            resize(proposed);
          }}
          onLostPointerCapture={() => {
            drag.current = null;
          }}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            drag.current = { startX: event.clientX, width };
          }}
          onPointerMove={(event) => {
            if (drag.current)
              resize(drag.current.width + event.clientX - drag.current.startX);
          }}
        />
      ) : null}

      <div
        className={mobile ? "flex-1" : "min-h-0 flex-1 overflow-y-auto"}
        id={mobile ? undefined : "product-rail-tree"}
      >
        <div className="mb-1 flex items-center justify-between px-2">
          <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-mute">
            {tSpaces("conversationsHeading")}
          </span>
          {canCreateSpace ? (
            <Button
              isIconOnly
              aria-label={tSpaces("createSpace")}
              className="size-6 min-w-0 p-0 text-mute hover:text-ink"
              data-testid={
                mobile
                  ? "mobile-rail-create-space"
                  : "desktop-rail-create-space"
              }
              size="sm"
              type="button"
              variant="ghost"
              onPress={() => setCreateOpen(true)}
            >
              <PlusIcon aria-hidden="true" className="size-3.5" />
            </Button>
          ) : null}
        </div>

        <SpacesRailSection
          activeDiscussionId={activeDiscussionId}
          activeProjectSlug={slug}
          mobile={mobile}
          refreshVersion={projectRefreshVersion + conversationTick}
          runProject={runProject}
          spaces={spaces}
          onArchiveChange={() => setArchiveVersion((v) => v + 1)}
        />

        <ul
          className="text-xs text-ink-2"
          id={mobile ? undefined : "product-project-rail"}
        >
          {projects.map((project) => (
            <ProjectSection
              key={project.id}
              active={
                slug === project.slug ||
                (runProject?.path === pathname &&
                  runProject.project.id === project.id)
              }
              activeTeamConversation={
                runProject?.path === pathname &&
                runProject.project.id === project.id &&
                !runProject.project.isOwn
              }
              project={project}
              refreshVersion={projectRefreshVersion + conversationTick}
              onArchiveChange={() => setArchiveVersion((v) => v + 1)}
            />
          ))}
        </ul>

        <UnboundDiscussionsSection
          activeDiscussionId={activeDiscussionId}
          canCreateUnbound={canCreateSpace}
          discussions={unboundDiscussions}
          mobile={mobile}
        />
      </div>

      <ArchivedDiscussionsFooter
        activeDiscussionId={activeDiscussionId}
        archiveVersion={archiveVersion + conversationTick}
        discussions={archivedDiscussions}
        mobile={mobile}
        onRestored={() => setProjectRefreshVersion((v) => v + 1)}
      />

      {canCreateSpace ? (
        <CreateSpaceModal
          enrollableProjects={enrollableProjects}
          isOpen={createOpen}
          onOpenChange={setCreateOpen}
        />
      ) : null}
    </div>
  );
}
