import type { GitPanelSection } from "@/lib/workbench-git/panel-link";

import { RUN_DIFF_SCOPES, type RunDiffScope } from "@/lib/runs/diff-scopes";

export { RUN_DIFF_SCOPES, type RunDiffScope } from "@/lib/runs/diff-scopes";

export const RUN_WORKBENCH_TABS = [
  "review",
  "files",
  "diff",
  "evidence",
  "timeline",
] as const;

export const RUN_FILE_VIEWS = ["preview", "source"] as const;
export const RUN_DIFF_VIEWS = ["split", "unified"] as const;
export const RUN_DIFF_BODY_MODES = ["rich", "raw"] as const;
export const RUN_DIFF_FILE_TREE_MODES = ["shown", "hidden"] as const;
export const RUN_INSPECTOR_STATES = ["open", "closed"] as const;
export const RUN_FLOW_STATES = ["fullscreen"] as const;
export const RUN_WORKBENCH_CHANGES_ID = "workbench-changes";

export function runChangesHref(
  pathname: string,
  search: RunSearchParamsInput = null,
): string {
  return `${buildRunHref(pathname, search, { wb: "diff" })}#${RUN_WORKBENCH_CHANGES_ID}`;
}

export type RunWorkbenchTab = (typeof RUN_WORKBENCH_TABS)[number];
export type RunFileView = (typeof RUN_FILE_VIEWS)[number];
export type RunDiffView = (typeof RUN_DIFF_VIEWS)[number];
export type RunDiffBodyMode = (typeof RUN_DIFF_BODY_MODES)[number];
export type RunDiffFileTreeMode = (typeof RUN_DIFF_FILE_TREE_MODES)[number];
export type RunInspectorState = (typeof RUN_INSPECTOR_STATES)[number];
export type RunFlowState = (typeof RUN_FLOW_STATES)[number];

export interface RunQueryState {
  workbench: RunWorkbenchTab;
  file: string | null;
  fileView: RunFileView;
  diffFile: string | null;
  diffView: RunDiffView;
  diffBody: RunDiffBodyMode;
  diffFiles: RunDiffFileTreeMode;
  scope: RunDiffScope;
  node: string | null;
  inspector: RunInspectorState | null;
  flow: RunFlowState | null;
  evidenceView: "list" | "graph";
  evidenceItem: string | null;
}

export type RunSearchParamsInput =
  | string
  | URLSearchParams
  | Record<string, string | string[] | undefined>
  | { get(name: string): string | null; toString(): string }
  | null
  | undefined;

export interface RunQueryPatch {
  wb?: RunWorkbenchTab | null;
  file?: string | null;
  fileView?: RunFileView | null;
  diffFile?: string | null;
  diffview?: RunDiffView | null;
  diffbody?: RunDiffBodyMode | null;
  diffFiles?: RunDiffFileTreeMode | null;
  scope?: RunDiffScope | null;
  node?: string | null;
  inspector?: RunInspectorState | null;
  inspectorCheck?: string | null;
  flow?: RunFlowState | null;
  evidenceView?: "list" | "graph" | null;
  evidenceItem?: string | null;
  git?: "open" | GitPanelSection | null;
}

function enumOrDefault<T extends string>(
  raw: string | null,
  allowed: readonly T[],
  fallback: T,
): T {
  return allowed.includes(raw as T) ? (raw as T) : fallback;
}

function enumOrNull<T extends string>(
  raw: string | null,
  allowed: readonly T[],
): T | null {
  return allowed.includes(raw as T) ? (raw as T) : null;
}

export function toRunSearchParams(
  input: RunSearchParamsInput,
): URLSearchParams {
  if (!input) return new URLSearchParams();

  if (typeof input === "string") {
    return new URLSearchParams(input.startsWith("?") ? input.slice(1) : input);
  }

  if (input instanceof URLSearchParams) {
    return new URLSearchParams(input);
  }

  if ("get" in input && "toString" in input) {
    return new URLSearchParams(input.toString());
  }

  const params = new URLSearchParams();

  for (const [key, value] of Object.entries(input)) {
    if (Array.isArray(value)) {
      for (const item of value) params.append(key, item);
    } else if (value !== undefined) {
      params.set(key, value);
    }
  }

  return params;
}

export function parseRunQueryState(input: RunSearchParamsInput): RunQueryState {
  const params = toRunSearchParams(input);

  return {
    workbench: enumOrDefault(params.get("wb"), RUN_WORKBENCH_TABS, "timeline"),
    file: params.get("file"),
    fileView: enumOrDefault(params.get("fileView"), RUN_FILE_VIEWS, "preview"),
    diffFile: params.get("diffFile"),
    diffView: enumOrDefault(params.get("diffview"), RUN_DIFF_VIEWS, "split"),
    diffBody: enumOrDefault(
      params.get("diffbody"),
      RUN_DIFF_BODY_MODES,
      "rich",
    ),
    diffFiles: enumOrDefault(
      params.get("diffFiles"),
      RUN_DIFF_FILE_TREE_MODES,
      "shown",
    ),
    scope: enumOrDefault(params.get("scope"), RUN_DIFF_SCOPES, "run"),
    node: params.get("node"),
    inspector: enumOrNull(params.get("inspector"), RUN_INSPECTOR_STATES),
    flow: enumOrNull(params.get("flow"), RUN_FLOW_STATES),
    evidenceView:
      enumOrNull(params.get("evidenceView"), ["list", "graph"]) ??
      (params.get("kind") || params.get("state") ? "graph" : "list"),
    evidenceItem: params.get("evidenceItem"),
  };
}

function setOptionalParam(
  params: URLSearchParams,
  key: string,
  value: string | null | undefined,
): void {
  if (value === undefined) return;
  if (value === null || value === "") {
    params.delete(key);

    return;
  }
  params.set(key, value);
}

export function buildRunSearchParams(
  input: RunSearchParamsInput,
  patch: RunQueryPatch,
): URLSearchParams {
  const params = toRunSearchParams(input);

  setOptionalParam(params, "wb", patch.wb);
  setOptionalParam(params, "file", patch.file);
  setOptionalParam(params, "fileView", patch.fileView);
  setOptionalParam(params, "diffFile", patch.diffFile);
  setOptionalParam(params, "diffview", patch.diffview);
  setOptionalParam(params, "diffbody", patch.diffbody);
  setOptionalParam(params, "diffFiles", patch.diffFiles);
  setOptionalParam(params, "scope", patch.scope);
  setOptionalParam(params, "node", patch.node);
  setOptionalParam(params, "inspector", patch.inspector);
  setOptionalParam(params, "inspectorCheck", patch.inspectorCheck);
  setOptionalParam(params, "flow", patch.flow);
  setOptionalParam(params, "evidenceView", patch.evidenceView);
  setOptionalParam(params, "evidenceItem", patch.evidenceItem);
  setOptionalParam(params, "git", patch.git);
  if (patch.flow === "fullscreen") {
    params.delete("peek");
    params.delete("peekView");
    params.delete("peekNode");
  }

  return params;
}

export function buildRunHref(
  pathname: string,
  input: RunSearchParamsInput,
  patch: RunQueryPatch,
): string {
  const params = buildRunSearchParams(input, patch);
  const query = params.toString();

  return query ? `${pathname}?${query}` : pathname;
}

export function buildRunFileHref(
  pathname: string,
  input: RunSearchParamsInput,
  file: string,
  fileView: RunFileView = "source",
): string {
  return buildRunHref(pathname, input, {
    wb: "files",
    file,
    fileView,
  });
}

export function buildRunDiffFileHref(
  pathname: string,
  input: RunSearchParamsInput,
  diffFile: string,
): string {
  return buildRunHref(pathname, input, {
    wb: "diff",
    diffFile,
  });
}

/**
 * A run's REVIEW surface, from anywhere outside the run (ADR-174 `REQ-D14`).
 *
 * Three surfaces send a reader here — the Desk's expanded `Review` row, the
 * HITL panel's review-gate action, and the run layout's own diff link — and all
 * three had spelled the query string by hand. The pair matters: `wb` picks the
 * workbench tab and `scope` picks the diff scope, so dropping one silently
 * lands the reader on a DIFFERENT view of the same run.
 */
export function runReviewHref(runId: string): string {
  return buildRunHref(`/runs/${runId}`, null, {
    wb: "review",
    scope: "review",
  });
}

export type RunPeekView = "conversation" | "execution" | "result";
export function readRunPeekQuery(input: RunSearchParamsInput): {
  selected: string | null;
  view: RunPeekView | null;
  node: string | null;
} {
  const params = toRunSearchParams(input);

  return {
    selected: params.get("peek") || null,
    view: enumOrNull(params.get("peekView"), [
      "conversation",
      "execution",
      "result",
    ]),
    node: params.get("peekNode"),
  };
}
export function buildRunPeekHref(
  pathname: string,
  input: RunSearchParamsInput,
  patch: {
    selected: string | null;
    view?: RunPeekView | null;
    node?: string | null;
  },
): string {
  const params = toRunSearchParams(input);

  setOptionalParam(params, "peek", patch.selected);
  setOptionalParam(
    params,
    "peekView",
    patch.selected === null ? null : patch.view,
  );
  setOptionalParam(
    params,
    "peekNode",
    patch.selected === null ? null : patch.node,
  );

  return params.size ? `${pathname}?${params}` : pathname;
}
