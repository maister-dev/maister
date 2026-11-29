"use client";

import type {
  DiffViewLabels,
  PreparedFile,
  RunDiffFile,
} from "@/components/workbench/diff-view";
import type { ReactElement } from "react";

import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "next-intl";

import { SelectField } from "@/components/ui/select-field";
import { Button } from "@/components/ui/button";
import { ModalSurface } from "@/components/ui/modal";
import { DiffView } from "@/components/workbench/diff-view";
import { readApiError } from "@/lib/api-error";

// ADR-132 (T18): read-only fork-vs-upstream divergence drawer — the
// LocalPackageDiffDrawer pattern minus the commit/discard bar. Ours = the
// fork working dir (default) or one of its cuts (header picker); theirs =
// the lineage source install. A GC'd/unlinked source (422 CONFIG) renders a
// DEGRADED panel, not a generic failure. `element` narrows to one
// composition element (opened from a composition card's compare entry).
export type DivergenceCutOption = { installId: string; versionLabel: string };

type DivergenceDto = {
  files: RunDiffFile[];
  perFile: PreparedFile[];
  truncated: boolean;
  changedCount: number;
  base: { installId: string; versionLabel: string };
  compared:
    | { kind: "working_dir" }
    | { kind: "cut"; installId: string; versionLabel: string };
};

type LoadState =
  | { kind: "loading" }
  | { kind: "ready"; divergence: DivergenceDto }
  | { kind: "degraded"; message: string }
  | { kind: "error"; message: string };

export function UpstreamDivergenceDrawer({
  packageId,
  cuts,
  element,
  diffViewLabels,
  onClose,
}: {
  packageId: string;
  cuts: DivergenceCutOption[];
  // Package-relative element path scope; null = whole package.
  element: string | null;
  diffViewLabels: DiffViewLabels;
  onClose: () => void;
}): ReactElement {
  const t = useTranslations("studio");
  const tApiErrors = useTranslations("apiErrors");
  const [source, setSource] = useState<string>("working_dir");
  const [state, setState] = useState<LoadState>({ kind: "loading" });

  const load = useCallback(
    (): Promise<void> =>
      Promise.resolve()
        .then(async () => {
          setState({ kind: "loading" });
          const params = new URLSearchParams();

          if (source !== "working_dir") params.set("cutInstallId", source);
          if (element !== null) params.set("element", element);
          const query = params.size > 0 ? `?${params.toString()}` : "";
          const res = await fetch(
            `/api/studio/local-packages/${packageId}/divergence${query}`,
          );
          const errorResponse = res.clone();
          const body = (await res.json().catch(() => null)) as {
            code?: string;
            message?: string;
          } | null;

          if (!res.ok) {
            // The typed "source install unavailable" degradation (CONFIG); the
            // render supplies the localized headline, so server detail stays out
            // of the operator-facing surface.
            if (body?.code === "CONFIG") {
              setState({ kind: "degraded", message: "" });
            } else {
              setState({
                kind: "error",
                message: await readApiError(errorResponse, tApiErrors),
              });
            }

            return;
          }
          if (body === null) {
            setState({
              kind: "error",
              message: tApiErrors("requestFailed"),
            });

            return;
          }

          setState({
            kind: "ready",
            divergence: body as unknown as DivergenceDto,
          });
        })
        .catch(() => {
          setState({
            kind: "error",
            message: tApiErrors("requestFailed"),
          });
        }),
    [packageId, source, element, tApiErrors],
  );

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <ModalSurface
      isOpen
      bodyClassName="space-y-3"
      closeLabel={t("divergence.close")}
      size="lg"
      title={
        '{t("divergence.title")} {element !== null ? (\n              <span className="ml-2 normal-case tracking-normal text-ink">\n                {element}\n              </span>\n            ) : null}'
      }
      titleId="upstream-divergence-title"
      onClose={onClose}
    >
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        {state.kind === "ready" ? (
          <span
            className="rounded-md border border-line bg-ivory px-2 py-1 font-mono text-[11px] text-ink"
            data-testid="divergence-base"
          >
            {t("divergence.base", {
              label: state.divergence.base.versionLabel,
            })}
          </span>
        ) : null}
        <SelectField
          aria-label={t("divergence.sourcePick")}
          options={[
            { value: "working_dir", label: t("divergence.sourceWorkingDir") },
            ...cuts.map((cut) => ({
              value: String(cut.installId),
              label: cut.versionLabel,
            })),
          ]}
          size="sm"
          testId="divergence-source-select"
          value={source}
          onChange={(nextValue) => setSource(nextValue)}
        />
        <Button
          data-testid="divergence-close"
          size="sm"
          type="button"
          variant="secondary"
          onClick={onClose}
        >
          {t("divergence.close")}
        </Button>
      </div>

      <div className="min-h-0 flex-1 overflow-auto">
        {state.kind === "loading" ? (
          <p className="p-4 text-center font-mono text-[11px] text-mute">…</p>
        ) : state.kind === "degraded" ? (
          <div
            className="rounded-md border border-amber/40 bg-amber/10 px-3 py-3 text-[12.5px] leading-[1.5] text-ink"
            data-testid="divergence-degraded"
            role="alert"
          >
            <p className="m-0 font-semibold">{t("divergence.degraded")}</p>
            <p className="m-0 mt-1 font-mono text-[11px] text-mute">
              {state.message}
            </p>
          </div>
        ) : state.kind === "error" ? (
          <p
            className="rounded-md border border-danger-line bg-danger-soft px-3 py-2 font-mono text-[11px] text-danger"
            data-testid="divergence-error"
            role="alert"
          >
            {state.message}
          </p>
        ) : state.divergence.changedCount === 0 ? (
          <p
            className="rounded-md border border-line bg-paper p-4 font-mono text-[11px] text-mute"
            data-testid="divergence-clean"
          >
            {t("divergence.clean")}
          </p>
        ) : (
          <DiffView
            files={state.divergence.files}
            labels={diffViewLabels}
            perFile={state.divergence.perFile}
            truncated={state.divergence.truncated}
            onRefresh={() => void load()}
          />
        )}
      </div>
    </ModalSurface>
  );
}
