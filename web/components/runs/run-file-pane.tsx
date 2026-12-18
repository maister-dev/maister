import { requireLocalProjectPath } from "@/lib/project-source";
import type { ReactElement } from "react";

import { getTranslations } from "next-intl/server";
import { notFound } from "next/navigation";
import pino from "pino";

import {
  CodeView,
  type CodeViewLabels,
} from "@/components/workbench/code-view";
import { FilePaneShell } from "@/components/workbench/file-pane-shell";
import { requireProjectAction } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import {
  assertRunKnowledgeDisclosure,
  isRunKnowledgeUnavailable,
} from "@/lib/brain/knowledge-run-disclosure";
import { RunSourceUnavailable } from "@/components/runs/run-source-unavailable";
import { workbenchMaxFileBytes } from "@/lib/instance-config";
import { getRunDetail } from "@/lib/queries/run";
import {
  authorizeProjectScratchRun,
  isRunUnavailableError,
} from "@/lib/scratch-runs/visibility";
import { readBlob, repoRelPathSchema } from "@/lib/worktree";

const log = pino({
  name: "run-file-pane",
  level: process.env.LOG_LEVEL ?? "info",
});

export function parseFilePaneFile(
  raw: string | string[] | undefined,
): string | null {
  const value = Array.isArray(raw) ? raw[0] : raw;

  return value && value.length > 0 ? value : null;
}

// The shared `?file=`-driven workbench pane for both flow/agent runs
// (`/runs/[runId]`) and scratch runs (`/scratch-runs/[runId]`) (M35 T3.1).
// This is the ONLY run-detail surface that re-renders on a `?file=` soft-nav:
// the heavy runId-scoped loads live in each route's persistent layout. Read
// order is fixed: auth (readRepoFiles, with a server-derived projectId) BEFORE
// the read, then repoRelPathSchema validation BEFORE readBlob, then <CodeView>.
// `ref` is the run branch (server-state); the `?file=` query value is the only
// untrusted input and is never disclosed on rejection.
export async function renderRunFilePane({
  runId,
  file,
}: {
  runId: string;
  file: string | null;
}): Promise<ReactElement> {
  const tWorkbench = await getTranslations("workbench");
  const labels: CodeViewLabels = {
    tooLarge: tWorkbench("files.tooLarge"),
    binary: tWorkbench("files.binary"),
    empty: tWorkbench("files.empty"),
    notFound: tWorkbench("files.notFound"),
  };
  const emptyPane = (
    <div
      className="rounded-[8px] border border-dashed border-line bg-paper p-6 text-center font-mono text-[12px] text-mute"
      data-testid="file-empty"
    >
      {labels.empty}
    </div>
  );

  if (file === null) return emptyPane;

  const detail = await getRunDetail(runId);

  if (!detail) notFound();

  // Auth BEFORE any read; projectId is server-derived from the run row, never a
  // request field. Mirrors the retired files/content route's gate.
  const { user } = await requireProjectAction(
    detail.projectId,
    "readRepoFiles",
  );
  const recipient = { kind: "user" as const, userId: user.id };

  async function authorizeScratchRead(): Promise<void> {
    if (detail?.runKind !== "scratch") return;
    try {
      await authorizeProjectScratchRun(
        getDb(),
        runId,
        user.id,
        "readRepoFiles",
      );
    } catch (error) {
      if (isRunUnavailableError(error)) notFound();
      throw error;
    }
  }

  try {
    await authorizeScratchRead();
    await assertRunKnowledgeDisclosure(getDb(), recipient, runId);
  } catch (error) {
    if (isRunKnowledgeUnavailable(error)) return RunSourceUnavailable();
    throw error;
  }

  if (detail.agentKind === "operational") return emptyPane;

  // repoRelPathSchema (the sink-invariant guard) BEFORE readBlob: a rejected
  // path surfaces the not-found state — never the rejected path itself.
  if (!repoRelPathSchema.safeParse(file).success) {
    log.warn({ runId, projectId: detail.projectId }, "invalid ?file= path");

    return (
      <div
        className="rounded-[8px] border border-dashed border-line bg-paper p-6 text-center font-mono text-[12px] text-mute"
        data-testid="file-not-found"
        role="alert"
      >
        {labels.notFound}
      </div>
    );
  }

  if (detail.addressedCheckout || !detail.worktreePath) {
    return (
      <div
        className="rounded-[8px] border border-dashed border-line bg-paper p-6 text-center font-mono text-[12px] text-mute"
        data-testid="file-remote-unavailable"
        role="status"
      >
        {tWorkbench("files.remoteUnavailable")}
      </div>
    );
  }

  const blob = await readBlob({
    repo: requireLocalProjectPath(detail.worktreePath, "components/runs/run-file-pane"),
    ref: detail.branch,
    path: file,
    maxBytes: workbenchMaxFileBytes(),
  });
  const viewer = await CodeView({ blob, labels, path: file });

  try {
    await assertRunKnowledgeDisclosure(getDb(), recipient, runId);
  } catch (error) {
    if (isRunKnowledgeUnavailable(error)) return RunSourceUnavailable();
    throw error;
  }
  await authorizeScratchRead();

  // Non-empty text gets a copy-to-clipboard header over the viewer (the viewer
  // itself dispatches Markdown -> rich, else -> Shiki source). Binary, empty,
  // too-large, and not-found states have nothing to copy.
  if (blob.kind === "text" && blob.content !== "") {
    return (
      <FilePaneShell
        content={blob.content}
        labels={{
          copy: tWorkbench("files.copy"),
          copied: tWorkbench("files.copied"),
        }}
        path={file}
      >
        {viewer}
      </FilePaneShell>
    );
  }

  return viewer;
}
