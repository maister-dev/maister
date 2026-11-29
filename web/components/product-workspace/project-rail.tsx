"use client";

import type { ReactElement } from "react";
import type {
  ConversationPage,
  ProjectConversation,
} from "@/lib/product-workspace/conversations";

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
import { usePathname } from "next/navigation";
import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useSyncExternalStore,
  useTransition,
} from "react";

import {
  changePersonalArchive,
  readProjectConversations,
  readProductRunProject,
} from "@/lib/product-workspace/actions";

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
  project,
}: {
  active: boolean;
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
  const href = `/product/projects/${project.slug}`;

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
          aria-current={pathname === href ? "page" : undefined}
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
            href={`${href}/new`}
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

export function ProjectRail({
  projects,
  mobile,
}: {
  projects: readonly RailwayProject[];
  mobile?: boolean;
}): ReactElement {
  const t = useTranslations("productWorkspace");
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
  );
}
