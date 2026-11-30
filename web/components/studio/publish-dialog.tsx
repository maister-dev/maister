"use client";

import type { ReactElement } from "react";

import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "next-intl";

import { ModalSurface } from "@/components/ui/modal";
import { Button } from "@/components/ui/button";
import { TextField } from "@/components/ui/text-field";
import { SelectField } from "@/components/ui/select-field";
import { readApiError } from "@/lib/api-error";

type PublishOptions = {
  sources: { id: string; url: string }[];
  preselectedSourceId: string | null;
  defaultBranch: string;
};

type PublishResult = {
  branch: string;
  pushed: boolean;
  prUrl: string | null;
  compareUrl: string | null;
  crossRepo: boolean;
};

/**
 * The Stream-B PR-to-source publish dialog (ADR-113), a sibling of
 * `ChangeReviewDialog`. It pushes the package's committed HEAD to a REGISTERED
 * `package_sources` target (allow-list) on a stable `maister/<slug>` branch and
 * opens / updates a PR (or push-only with a compare URL). It deliberately pushes
 * the committed state, so it steers the author to commit pending edits first
 * rather than showing the working-tree diff (which would not be published).
 */
export function PublishDialog({
  packageId,
  onClose,
}: {
  packageId: string;
  onClose: () => void;
}): ReactElement {
  const t = useTranslations("publishDialog");
  const tApiErrors = useTranslations("apiErrors");

  const [options, setOptions] = useState<PublishOptions | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sourceId, setSourceId] = useState("");
  const [branch, setBranch] = useState("");
  const [publishing, setPublishing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // ADR-132 (T21): the typed non-fast-forward refusal — upstream maister/<slug>
  // moved. `canSync` selects the sync CTA vs manual-reconcile guidance.
  const [upstreamMoved, setUpstreamMoved] = useState<{
    canSync: boolean;
  } | null>(null);
  const [result, setResult] = useState<PublishResult | null>(null);

  const load = useCallback(
    (): Promise<void> =>
      Promise.resolve()
        .then(async () => {
          const res = await fetch(
            `/api/studio/local-packages/${packageId}/publish`,
          );

          if (!res.ok) {
            setLoadError(await readApiError(res, tApiErrors));

            return;
          }

          const data = (await res.json()) as PublishOptions;

          setOptions(data);
          setSourceId(data.preselectedSourceId ?? data.sources[0]?.id ?? "");
          setBranch(data.defaultBranch);
        })
        .catch(() => {
          setLoadError(tApiErrors("requestFailed"));
        }),
    [packageId, tApiErrors],
  );

  useEffect(() => {
    void load();
  }, [load]);

  const crossRepo = Boolean(
    options?.preselectedSourceId &&
    sourceId &&
    sourceId !== options.preselectedSourceId,
  );

  async function publish(): Promise<void> {
    setPublishing(true);
    setError(null);
    setUpstreamMoved(null);

    try {
      const res = await fetch(
        `/api/studio/local-packages/${packageId}/publish`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            targetSourceId: sourceId,
            branchName: branch,
          }),
        },
      );

      if (!res.ok) {
        const probe = (await res
          .clone()
          .json()
          .catch(() => null)) as {
          details?: { reason?: string; canSync?: boolean };
        } | null;

        if (probe?.details?.reason === "upstream_moved") {
          setUpstreamMoved({ canSync: Boolean(probe.details.canSync) });
        }
        setError(await readApiError(res, tApiErrors));

        return;
      }

      setResult((await res.json()) as PublishResult);
    } catch {
      setError(tApiErrors("requestFailed"));
    } finally {
      setPublishing(false);
    }
  }

  const noSources = options !== null && options.sources.length === 0;

  return (
    <ModalSurface
      isOpen
      bodyClassName="space-y-3"
      busy={publishing}
      closeLabel={t("cancel")}
      size="md"
      testId="publish-dialog"
      title={t("title")}
      onClose={onClose}
    >
      {loadError ? (
        <p
          className="rounded-md border border-danger-line bg-danger-soft px-3 py-2 font-mono text-[11px] text-danger"
          role="alert"
        >
          {t("loadError")} — {loadError}
        </p>
      ) : result ? (
        <div
          className="flex flex-col gap-2 rounded-[10px] border border-line bg-ivory/60 p-3"
          data-testid="publish-result"
        >
          {result.prUrl ? (
            <p className="font-mono text-[11px] text-ink">
              {t("resultPr")}{" "}
              <a
                className="text-amber underline"
                href={result.prUrl}
                rel="noreferrer"
                target="_blank"
              >
                {result.prUrl}
              </a>
            </p>
          ) : (
            <>
              <p className="font-mono text-[11px] text-ink">
                {t("resultPushed", { branch: result.branch })}
              </p>
              {result.compareUrl ? (
                <p className="font-mono text-[11px] text-ink">
                  {t("resultCompare")}{" "}
                  <a
                    className="text-amber underline"
                    href={result.compareUrl}
                    rel="noreferrer"
                    target="_blank"
                  >
                    {result.compareUrl}
                  </a>
                </p>
              ) : null}
            </>
          )}
        </div>
      ) : (
        <>
          <p className="font-mono text-[10px] text-mute">{t("note")}</p>

          {noSources ? (
            <p
              className="rounded-md border border-line bg-paper px-3 py-2 font-mono text-[11px] text-mute"
              data-testid="publish-no-sources"
            >
              {t("noSources")}
            </p>
          ) : (
            <>
              <SelectField
                label={t("sourceLabel")}
                options={[
                  ...(options?.sources ?? []).map((source) => ({
                    value: String(source.id),
                    label: source.url,
                  })),
                ]}
                size="sm"
                testId="publish-source"
                value={sourceId}
                onChange={(nextValue) => setSourceId(nextValue)}
              />

              <TextField
                label={t("branchLabel")}
                size="sm"
                testId="publish-branch"
                type="text"
                value={branch}
                onChange={(nextValue) => setBranch(nextValue)}
              />

              {crossRepo ? (
                <p
                  className="rounded-md border border-amber-line bg-amber-soft px-3 py-2 font-mono text-[10px] text-amber"
                  data-testid="publish-cross-repo"
                  role="alert"
                >
                  {t("crossRepoWarning")}
                </p>
              ) : null}
            </>
          )}

          {upstreamMoved ? (
            <div
              className="flex flex-col gap-2 rounded-md border border-amber/50 bg-amber/10 px-3 py-2.5"
              data-testid="publish-upstream-moved"
              role="alert"
            >
              <p className="m-0 text-[12.5px] font-semibold text-ink">
                {t("upstreamMovedTitle")}
              </p>
              <p className="m-0 text-[12px] leading-[1.5] text-ink-2">
                {upstreamMoved.canSync
                  ? t("upstreamMovedSyncHint")
                  : t("upstreamMovedManualHint", { branch })}
              </p>
              {upstreamMoved.canSync ? (
                <Button
                  className="self-start"
                  data-testid="publish-close-and-sync"
                  size="sm"
                  type="button"
                  variant="primary"
                  onClick={onClose}
                >
                  {t("closeAndSync")}
                </Button>
              ) : null}
            </div>
          ) : error ? (
            <p
              className="rounded-md border border-danger-line bg-danger-soft px-3 py-2 font-mono text-[11px] text-danger"
              data-testid="publish-error"
              role="alert"
            >
              {error}
            </p>
          ) : null}
        </>
      )}

      <div className="flex items-center justify-end gap-2">
        <Button
          data-testid="publish-cancel"
          size="sm"
          type="button"
          variant="secondary"
          onClick={onClose}
        >
          {result ? t("done") : t("cancel")}
        </Button>
        {result ? null : (
          <Button
            data-testid="publish-submit"
            disabled={publishing || noSources || !sourceId || !branch}
            size="sm"
            type="button"
            variant="primary"
            onClick={() => void publish()}
          >
            {publishing ? t("publishing") : t("publish")}
          </Button>
        )}
      </div>
    </ModalSurface>
  );
}
