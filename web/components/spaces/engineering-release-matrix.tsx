import type { ReactElement } from "react";
import type { getSpaceReleaseSet } from "@/lib/spaces/release-set";

import { getTranslations } from "next-intl/server";
import Link from "next/link";

import { EngineeringReleaseActions } from "./engineering-release-actions";

type Release = Awaited<ReturnType<typeof getSpaceReleaseSet>>;

export async function EngineeringReleaseMatrix({
  release,
  canOperate,
  canManage,
  restoreTargets,
}: {
  release: Release;
  canOperate: boolean;
  canManage: boolean;
  restoreTargets: ReadonlyMap<string, string>;
}): Promise<ReactElement> {
  const t = await getTranslations("spaces.release");
  const active = release.steps.some((step) =>
    ["claimed", "dispatched", "unknown"].includes(step.status),
  );
  const ready = release.steps.some((step) =>
    ["ready", "held"].includes(step.status),
  );
  const actions: ("hold" | "recheck" | "apply_next" | "reconcile")[] = [];

  if (canOperate && active && release.status !== "stale")
    actions.push("reconcile");
  if (canOperate && !active && ready && release.status === "qualified")
    actions.push("apply_next");
  if (canManage && !active && release.status !== "stale") {
    if (release.status !== "held") actions.push("hold");
    if (!release.steps.some((step) => step.status === "skipped"))
      actions.push("recheck");
  }

  return (
    <section aria-labelledby="release-matrix" className="grid gap-4">
      <header className="flex flex-wrap items-baseline justify-between gap-3">
        <h2 className="m-0 text-xl font-semibold" id="release-matrix">
          {t("matrix")}
        </h2>
        <span className="text-sm font-semibold text-mute">
          {t(`status.${release.status}`)}
        </span>
      </header>
      <p className="m-0 text-sm text-mute">
        {t(
          release.transitionSafetySummary.targetPassed
            ? "targetPassed"
            : "targetUnverified",
        )}
      </p>
      <ul className="grid gap-2 sm:grid-cols-2">
        {release.matrixCells
          .slice()
          .sort((left, right) => {
            const cells = [
              "current/current",
              "current/candidate",
              "candidate/current",
              "candidate/candidate",
            ];

            return cells.indexOf(left.cellKey) - cells.indexOf(right.cellKey);
          })
          .map((cell) => (
            <li
              key={cell.cellKey}
              className="grid gap-1 rounded-xl border border-line bg-paper p-3"
            >
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <strong className="text-sm">
                  {t.has(`cell.${cell.cellKey}`)
                    ? t(`cell.${cell.cellKey}`)
                    : t("transition")}
                </strong>
                <span className="text-xs text-mute">
                  {t(`outcome.${cell.outcome}`)}
                </span>
              </div>
              {cell.summary ? (
                <p className="m-0 text-sm text-ink">{cell.summary}</p>
              ) : null}
              <details className="text-xs text-mute">
                <summary className="cursor-pointer">
                  {t("exactEvidence")}
                </summary>
                <code className="break-all">{cell.combinationDigest}</code>
                {cell.checks.length > 0 ? (
                  <ul className="mt-2 space-y-2">
                    {cell.checks.map((check) => (
                      <li key={check.id} className="grid gap-1">
                        <span>
                          {check.checkName} · {check.engineVersion}
                        </span>
                        <code className="break-all">
                          {check.platformSha} · {check.packagePeeledSha}
                        </code>
                        {check.materialDigest ? (
                          <code className="break-all">
                            {check.materialDigest}
                          </code>
                        ) : null}
                        <time dateTime={check.executedAt}>
                          {check.executedAt}
                        </time>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </details>
            </li>
          ))}
      </ul>
      {release.steps.length ? (
        <section aria-labelledby="release-steps">
          <h3 className="m-0 text-base font-semibold" id="release-steps">
            {t("steps")}
          </h3>
          <ol className="divide-y divide-line">
            {release.steps.map((step) => {
              const restoreRef = restoreTargets.get(step.stepId);
              const readback = step.latestReadback;

              return (
                <li
                  key={step.stepId}
                  className="flex flex-wrap items-start justify-between gap-2 py-3 text-sm"
                >
                  <span className="grid gap-1">
                    <strong>{t(`stepKind.${step.stepKind}`)}</strong>
                    <code className="break-all text-xs text-mute">
                      {step.expectedRef}
                    </code>
                  </span>
                  <span className="grid gap-1 text-xs text-mute">
                    <span>{t(`stepStatus.${step.status}`)}</span>
                    {step.failureReason ? (
                      <span>
                        {t.has(`reason.${step.failureReason}`)
                          ? t(`reason.${step.failureReason}`)
                          : t("reason.effect_outcome_unknown")}
                      </span>
                    ) : null}
                  </span>
                  {readback ? (
                    <details className="basis-full text-xs text-mute">
                      <summary className="cursor-pointer">
                        {t("lastObservation")}
                      </summary>
                      <dl className="grid gap-1 pt-1">
                        <dt>{t("observedRef")}</dt>
                        <dd>
                          <code className="break-all">{readback.ref}</code>
                        </dd>
                        {readback.digest ? (
                          <>
                            <dt>{t("setup.digest")}</dt>
                            <dd>
                              <code className="break-all">
                                {readback.digest}
                              </code>
                            </dd>
                          </>
                        ) : null}
                        <dt>{t("observationResult")}</dt>
                        <dd>{t(`observationVerdict.${readback.verdict}`)}</dd>
                        {readback.effectiveGeneration !== null ? (
                          <dd>
                            {t("effectiveGeneration", {
                              generation: readback.effectiveGeneration,
                            })}
                          </dd>
                        ) : null}
                        <dt>{t("observedAt")}</dt>
                        <dd>
                          <time dateTime={readback.observedAt}>
                            {readback.observedAt}
                          </time>
                        </dd>
                      </dl>
                    </details>
                  ) : null}
                  {restoreRef ? (
                    <details className="basis-full text-xs text-mute">
                      <summary className="cursor-pointer">
                        {t("restoreOptions")}
                      </summary>
                      <p className="my-2">
                        {t(
                          step.stepKind === "external_deploy"
                            ? "restoreExternal"
                            : "restoreNative",
                        )}
                      </p>
                      <code className="break-all">{restoreRef}</code>
                      <EngineeringReleaseActions
                        actions={["restore"]}
                        releaseId={release.releaseSetId}
                        restore={{
                          stepId: step.stepId,
                          revision: step.revision,
                          targetRef: restoreRef,
                        }}
                      />
                    </details>
                  ) : null}
                </li>
              );
            })}
          </ol>
        </section>
      ) : null}
      {actions.length ? (
        <EngineeringReleaseActions
          actions={actions}
          releaseId={release.releaseSetId}
        />
      ) : null}
      <Link
        className="justify-self-start text-sm text-amber"
        href={`/product/spaces/${release.spaceId}/initiatives/${release.initiativeId}`}
        prefetch={false}
      >
        {t("productInitiative")}
      </Link>
    </section>
  );
}
