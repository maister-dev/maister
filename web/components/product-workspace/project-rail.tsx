"use client";

import type { ReactElement } from "react";
import type {
  ConversationPage,
  ProjectConversation,
} from "@/lib/product-workspace/conversations";
import type { SpaceRailGroup } from "@/lib/spaces/overview";
import type { SpaceClientProjectOption } from "@/lib/spaces/ui-helpers";

import { Button } from "@heroui/react";
import {
  ArchiveBoxIcon,
  ArrowUturnLeftIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  PlusIcon,
} from "@heroicons/react/24/outline";
import { useTranslations } from "next-intl";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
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
import {
  changePersonalArchive,
  readProjectConversations,
  readProductRunProject,
} from "@/lib/product-workspace/actions";
import {
  parseSpaceOriginParam,
  productProjectHref,
} from "@/lib/product-workspace/navigation";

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
  activeFromSpace,
  activeProjectSlug,
  runProject,
  space,
}: {
  activeFromSpace: string | null;
  activeProjectSlug: string | undefined;
  runProject: { path: string; id: string | null } | null;
  space: SpaceRailGroup;
}): ReactElement {
  const tSpaces = useTranslations("spaces");
  const pathname = usePathname();
  const spaceHref = `/product/spaces/${space.id}`;
  const isSpaceActive =
    pathname === spaceHref || activeFromSpace === space.id.toLowerCase();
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
        <div className="pl-3 pt-1">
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
  activeProjectSlug,
  mobile,
  runProject,
  spaces,
}: {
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

export function ProjectRail({
  projects,
  spaces = [],
  canCreateSpace = false,
  enrollableProjects = [],
  mobile,
}: {
  projects: readonly RailwayProject[];
  spaces?: readonly SpaceRailGroup[];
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
