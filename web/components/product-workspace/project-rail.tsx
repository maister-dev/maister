"use client";

import type { ReactElement } from "react";
import type {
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
  PlusIcon,
} from "@heroicons/react/24/outline";
import { useTranslations } from "next-intl";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  Suspense,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useSyncExternalStore,
  useTransition,
} from "react";

import { CreateSpaceModal } from "@/components/spaces/create-space-modal";
import { Button } from "@/components/ui/button";
import {
  changePersonalArchive,
  readProjectConversations,
  readProductRunProject,
} from "@/lib/product-workspace/actions";
import {
  parseSpaceOriginParam,
  productProjectHref,
} from "@/lib/product-workspace/navigation";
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

function ProjectSection({
  active,
  fromSpaceId,
  project,
}: {
  active: boolean;
  fromSpaceId?: string | null;
  project: RailwayProject;
}): ReactElement {
  const t = useTranslations("productWorkspace");
  const pathname = usePathname();
  const [expanded, setExpanded] = useState<boolean | null>(null);
  const open = expanded ?? active;
  const [archived, setArchived] = useState(false);
  const [data, setData] = useState<ConversationPage | null>(null);
  const [failed, setFailed] = useState(false);
  const [archiveFailed, setArchiveFailed] = useState(false);
  const [undo, setUndo] = useState<ProjectConversation | null>(null);
  const [busy, startTransition] = useTransition();
  const generation = useRef(0);
  const basePath = `/product/projects/${project.slug}`;
  const href = productProjectHref(project.slug, fromSpaceId);

  async function load(showArchive: boolean, cursor?: string): Promise<boolean> {
    const current = ++generation.current;

    setFailed(false);
    const page = await readProjectConversations(
      project.id,
      showArchive,
      cursor,
    ).catch(() => null);

    if (current !== generation.current) return false;
    if (!page) {
      setFailed(true);

      return false;
    }
    setData((existing) =>
      cursor && existing
        ? { items: [...existing.items, ...page.items], next: page.next }
        : page,
    );

    return true;
  }

  const loadOnOpen = useEffectEvent((): void => {
    if (data) return;
    startTransition(async () => {
      await load(archived);
    });
  });

  useEffect(() => {
    if (open) loadOnOpen();
  }, [open]);

  function changeFilter(): void {
    setArchived(!archived);
    setData(null);
    setUndo(null);
    setArchiveFailed(false);
    startTransition(async () => {
      await load(!archived);
    });
  }

  function archive(run: ProjectConversation, desired: boolean): void {
    setArchiveFailed(false);
    startTransition(async () => {
      if (!(await changePersonalArchive(run.id, desired).catch(() => false))) {
        setArchiveFailed(true);

        return;
      }
      setUndo(desired ? run : null);
      await load(archived);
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
        <div className="pl-4">
          <Link
            className="block py-1 text-mute hover:text-ink"
            href={href}
            prefetch={false}
          >
            {t("projectWork")}
          </Link>
          {failed ? (
            <p role="alert">
              {t("readFailed")}{" "}
              <Button
                size="sm"
                type="button"
                variant="ghost"
                onClick={() =>
                  startTransition(async () => {
                    await load(archived);
                  })
                }
              >
                {t("retry")}
              </Button>
            </p>
          ) : null}
          {!data && busy ? <p role="status">{t("loading")}</p> : null}
          {data?.items.length === 0 && !data.next ? (
            <p className="py-1 text-mute">{t("empty")}</p>
          ) : null}
          <ul>
            {data?.items.map((run) => (
              <li key={run.id} className="flex min-w-0 items-center gap-1 py-1">
                <Link
                  aria-current={pathname === run.href ? "page" : undefined}
                  className="min-w-0 flex-1 truncate hover:text-ink aria-[current=page]:font-semibold"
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
                  aria-label={t(archived ? "restore" : "archive")}
                  className="size-6 min-w-0 shrink-0 p-0 text-mute hover:text-ink"
                  isDisabled={busy}
                  size="sm"
                  type="button"
                  variant="ghost"
                  onClick={() => archive(run, !archived)}
                >
                  {archived ? (
                    <ArrowUturnLeftIcon className="size-3.5" />
                  ) : (
                    <ArchiveBoxIcon className="size-3.5" />
                  )}
                </Button>
              </li>
            ))}
          </ul>
          {data?.next ? (
            <Button
              className="block py-1"
              isDisabled={busy}
              size="sm"
              type="button"
              variant="ghost"
              onClick={() =>
                startTransition(async () => {
                  await load(archived, data.next ?? undefined);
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
          {archiveFailed ? <p role="alert">{t("archiveFailed")}</p> : null}
          <Button
            aria-pressed={archived}
            className="py-1 text-mute hover:text-ink"
            isDisabled={busy}
            size="sm"
            type="button"
            variant="ghost"
            onClick={changeFilter}
          >
            {t("archived")}
          </Button>
        </div>
      ) : null}
    </li>
  );
}

function SpaceSection({
  activeDiscussionId,
  activeFromSpace,
  activeProjectSlug,
  runProject,
  space,
}: {
  activeDiscussionId: string | undefined;
  activeFromSpace: string | null;
  activeProjectSlug: string | undefined;
  runProject: { path: string; id: string | null } | null;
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
                      runProject.id === project.id &&
                      activeFromSpace === space.id.toLowerCase())
                  }
                  fromSpaceId={space.id}
                  project={project}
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
  runProject,
  spaces,
}: {
  activeDiscussionId: string | undefined;
  activeProjectSlug: string | undefined;
  mobile?: boolean;
  runProject: { path: string; id: string | null } | null;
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
            runProject={runProject}
            space={space}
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
  discussions,
  mobile,
}: {
  activeDiscussionId: string | undefined;
  discussions: readonly SpaceDiscussionSummary[];
  mobile?: boolean;
}): ReactElement {
  const tSpaces = useTranslations("spaces");
  const hasActiveArchived = Boolean(
    activeDiscussionId &&
    discussions.some((discussion) => discussion.id === activeDiscussionId),
  );
  const [expanded, setExpanded] = useState<boolean | null>(null);
  const open = expanded ?? hasActiveArchived;

  return (
    <section
      aria-label={tSpaces("discussions.archiveHeading")}
      className="mt-2 border-t border-line-soft pt-2"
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
        {discussions.length > 0 ? (
          <span className="rounded bg-ivory px-1 font-mono text-[10px] text-ink-2">
            {discussions.length}
          </span>
        ) : null}
      </Button>
      {open ? (
        discussions.length === 0 ? (
          <p className="px-3 py-1 text-[11px] text-mute">
            {tSpaces("discussions.archiveEmpty")}
          </p>
        ) : (
          <ul className="mt-1 grid gap-0.5 px-1 text-xs text-ink-2">
            {discussions.map((discussion) => {
              const href = `/product/discussions/${discussion.id}`;

              return (
                <li key={discussion.id} className="min-w-0">
                  <Link
                    aria-current={
                      activeDiscussionId === discussion.id ? "page" : undefined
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
        )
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
  const [runProject, setRunProject] = useState<{
    path: string;
    id: string | null;
  } | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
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
      .then((id) => {
        if (current) setRunProject({ path: pathname, id });
      });

    return () => {
      current = false;
    };
  }, [pathname]);

  function resize(proposed: number): void {
    const next = Math.min(maxWidth, Math.max(minWidth, proposed));

    window.localStorage.setItem(widthStorageKey, String(next));
    window.dispatchEvent(new Event(widthEvent));
  }

  return (
    <div
      className={mobile ? "w-full" : "relative shrink-0 px-1"}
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

      <div id={mobile ? undefined : "product-rail-tree"}>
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
          runProject={runProject}
          spaces={spaces}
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
                (runProject?.path === pathname && runProject.id === project.id)
              }
              project={project}
            />
          ))}
        </ul>

        <UnboundDiscussionsSection
          activeDiscussionId={activeDiscussionId}
          canCreateUnbound={canCreateSpace}
          discussions={unboundDiscussions}
          mobile={mobile}
        />

        <ArchivedDiscussionsFooter
          activeDiscussionId={activeDiscussionId}
          discussions={archivedDiscussions}
          mobile={mobile}
        />
      </div>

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
