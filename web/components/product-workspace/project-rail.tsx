"use client";

import type { ReactElement } from "react";
import type {
  ConversationPage,
  ProjectConversation,
} from "@/lib/product-workspace/conversations";

import { useTranslations } from "next-intl";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useRef, useState, useTransition } from "react";

import {
  changePersonalArchive,
  readProjectConversations,
} from "@/lib/product-workspace/actions";

export interface RailwayProject {
  id: string;
  slug: string;
  name: string;
  canStart: boolean;
}

function ProjectSection({
  project,
}: {
  project: RailwayProject;
}): ReactElement {
  const t = useTranslations("productWorkspace");
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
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
    );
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

  function toggle(): void {
    setOpen(!open);
    if (!open)
      startTransition(async () => {
        await load(archived);
      });
  }

  function changeFilter(): void {
    setArchived(!archived);
    setData(null);
    startTransition(async () => {
      await load(!archived);
    });
  }

  function archive(run: ProjectConversation, desired: boolean): void {
    setArchiveFailed(false);
    startTransition(async () => {
      if (!(await changePersonalArchive(run.id, desired))) {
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
        <button
          aria-expanded={open}
          className="shrink-0 px-1 text-mute"
          onClick={toggle}
          type="button"
          aria-label={project.name}
        >
          {open ? "▾" : "▸"}
        </button>
        <Link
          className="min-w-0 flex-1 truncate font-semibold text-ink"
          href={href}
          prefetch={false}
          aria-current={pathname === href ? "page" : undefined}
        >
          {project.name}
        </Link>
        {project.canStart ? (
          <Link
            className="px-1 text-mute hover:text-ink"
            href={`${href}/new`}
            prefetch={false}
            aria-label={`${t("newChat")} · ${project.name}`}
          >
            +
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
              <button
                type="button"
                onClick={() =>
                  startTransition(async () => {
                    await load(archived);
                  })
                }
              >
                {t("retry")}
              </button>
            </p>
          ) : null}
          {!data && busy ? <p role="status">{t("loading")}</p> : null}
          {data?.items.length === 0 ? (
            <p className="py-1 text-mute">{t("empty")}</p>
          ) : null}
          <ul>
            {data?.items.map((run) => (
              <li key={run.id} className="flex min-w-0 items-center gap-1 py-1">
                <Link
                  className="min-w-0 flex-1 truncate hover:text-ink aria-[current=page]:font-semibold"
                  title={run.title ?? undefined}
                  href={run.href}
                  prefetch={false}
                  aria-current={pathname === run.href ? "page" : undefined}
                >
                  {run.title ?? t("conversation")}
                </Link>
                {run.task ? (
                  <Link
                    href={run.task.href}
                    prefetch={false}
                    className="shrink-0 rounded bg-ivory px-1 font-mono text-[10px]"
                  >
                    {run.task.key}
                  </Link>
                ) : null}
                <button
                  disabled={busy}
                  type="button"
                  className="shrink-0 text-[10px] text-mute hover:text-ink"
                  onClick={() => archive(run, !archived)}
                >
                  {t(archived ? "restore" : "archive")}
                </button>
              </li>
            ))}
          </ul>
          {data?.next ? (
            <button
              disabled={busy}
              type="button"
              className="block py-1"
              onClick={() =>
                startTransition(async () => {
                  await load(archived, data.next ?? undefined);
                })
              }
            >
              {t("more")}
            </button>
          ) : null}
          {undo ? (
            <button
              disabled={busy}
              type="button"
              className="block py-1 font-semibold"
              onClick={() => archive(undo, false)}
            >
              {t("undo")}
            </button>
          ) : null}
          {archiveFailed ? <p role="alert">{t("archiveFailed")}</p> : null}
          <button
            type="button"
            aria-pressed={archived}
            disabled={busy}
            onClick={changeFilter}
            className="py-1 text-mute hover:text-ink"
          >
            {t("archived")}
          </button>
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
  const [width, setWidth] = useState(250);
  return (
    <div
      className={mobile ? "w-full" : "shrink-0 px-1"}
      style={mobile ? undefined : { width }}
    >
      {!mobile ? (
        <input
          type="range"
          min={200}
          max={340}
          value={width}
          onChange={(event) => setWidth(event.target.valueAsNumber)}
          aria-label={t("railWidth")}
          className="mx-2 w-[calc(100%-1rem)] accent-amber"
        />
      ) : null}
      <ul className="text-xs text-ink-2">
        {projects.map((project) => (
          <ProjectSection key={project.id} project={project} />
        ))}
      </ul>
    </div>
  );
}
