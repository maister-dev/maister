import type { ReactElement } from "react";

import { getTranslations } from "next-intl/server";
import { notFound } from "next/navigation";

import { RunSourceUnavailable } from "@/components/runs/run-source-unavailable";
import {
  CodeView,
  type CodeViewLabels,
} from "@/components/workbench/code-view";
import { FilePaneShell } from "@/components/workbench/file-pane-shell";
import { readAuthorizedRunFilePane } from "@/lib/runs/file-pane-read";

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
// order and pre/post-read TOCTOU authorization checks live in
// readAuthorizedRunFilePane; the `?file=` query value is never disclosed on
// rejection.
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

  const result = await readAuthorizedRunFilePane({ runId, file });

  switch (result.kind) {
    case "empty":
      return emptyPane;
    case "not_found":
      notFound();
    case "source_unavailable":
      return RunSourceUnavailable();
    case "invalid_path":
      return (
        <div
          className="rounded-[8px] border border-dashed border-line bg-paper p-6 text-center font-mono text-[12px] text-mute"
          data-testid="file-not-found"
          role="alert"
        >
          {labels.notFound}
        </div>
      );
    case "remote_unavailable":
      return (
        <div
          className="rounded-[8px] border border-dashed border-line bg-paper p-6 text-center font-mono text-[12px] text-mute"
          data-testid="file-remote-unavailable"
          role="status"
        >
          {tWorkbench("files.remoteUnavailable")}
        </div>
      );
    case "blob": {
      const path = file ?? "";
      const viewer = await CodeView({ blob: result.blob, labels, path });

      // Non-empty text gets a copy-to-clipboard header over the viewer (the viewer
      // itself dispatches Markdown -> rich, else -> Shiki source). Binary, empty,
      // too-large, and not-found states have nothing to copy.
      if (result.blob.kind === "text" && result.blob.content !== "") {
        return (
          <FilePaneShell
            content={result.blob.content}
            labels={{
              copy: tWorkbench("files.copy"),
              copied: tWorkbench("files.copied"),
            }}
            path={path}
          >
            {viewer}
          </FilePaneShell>
        );
      }

      return viewer;
    }
  }
}
