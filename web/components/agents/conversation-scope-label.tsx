"use client";

import type { ReactElement } from "react";
import type { ConversationScope } from "@/lib/agent-conversations/inputs";
import type { Preview } from "./conversation-request";

import { useTranslations } from "next-intl";

import { LocalTime } from "@/components/ui/local-time";

import { EvidenceLabel } from "./conversation-evidence-label";

export type ScopeDisplayLabels = {
  taskRef?: string;
  runLabel?: string;
  pairs?: Readonly<Record<string, { taskRef: string; runLabel?: string }>>;
};

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

export function compactId(value: string): string {
  return isUuid(value) ? value.slice(0, 8) : value;
}

export function CompactId({ id }: { id: string }): ReactElement {
  return (
    <code className="font-mono text-[11px] text-mute" title={id}>
      {compactId(id)}
    </code>
  );
}

export function ScopeLabel({
  scope,
  labels,
}: {
  scope: ConversationScope;
  labels?: ScopeDisplayLabels;
}): ReactElement {
  const t = useTranslations("agentActivity.conversation");

  if (scope.kind === "comparison")
    return (
      <section className="space-y-1 text-sm wrap-anywhere">
        <h3 className="font-semibold">{t("scope.comparison")}</h3>
        <p className="text-xs text-mute">
          {t("compare.periodFrom")} <LocalTime iso={scope.from} />{" "}
          {t("compare.periodTo")} <LocalTime iso={scope.to} /> (
          {t("compare.periodExclusive")})
        </p>
        <ol className="space-y-0.5">
          {scope.pairs.map(({ taskId, runId }) => {
            const pairLabel = labels?.pairs?.[runId];

            return (
              <li
                key={runId}
                className="flex flex-wrap items-baseline gap-1.5"
                title={`${taskId} · ${runId}`}
              >
                {pairLabel ? (
                  <>
                    <span className="font-medium text-ink">
                      {pairLabel.taskRef}
                      {pairLabel.runLabel ? ` · ${pairLabel.runLabel}` : ""}
                    </span>
                    <CompactId id={runId} />
                  </>
                ) : (
                  <>
                    <span>
                      {t("compare.pair", {
                        task: compactId(taskId),
                        run: compactId(runId),
                      })}
                    </span>
                    {isUuid(runId) ? <CompactId id={runId} /> : null}
                  </>
                )}
              </li>
            );
          })}
        </ol>
      </section>
    );

  return (
    <p className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-sm wrap-anywhere">
      <span>{t(`scope.${scope.kind}`)}</span>
      {labels?.taskRef ? (
        <span className="font-mono font-semibold text-ink">
          · {labels.taskRef}
        </span>
      ) : null}
      {labels?.runLabel ? (
        <span className="text-ink">· {labels.runLabel}</span>
      ) : null}
      {"taskId" in scope ? (
        <>
          <span aria-hidden="true" className="text-mute">
            ·
          </span>
          <CompactId id={scope.taskId} />
        </>
      ) : null}
      {"runId" in scope ? (
        <>
          <span aria-hidden="true" className="text-mute">
            ·
          </span>
          <CompactId id={scope.runId} />
        </>
      ) : null}
      {scope.kind === "memory" ? (
        <>
          <span aria-hidden="true" className="text-mute">
            ·
          </span>
          <CompactId id={scope.noteId} />
          <span aria-hidden="true" className="text-mute">
            ·
          </span>
          <CompactId id={scope.revisionId} />
        </>
      ) : null}
    </p>
  );
}

export function ReviewedContext({
  preview,
  scopeLabels,
}: {
  preview: Preview;
  scopeLabels?: ScopeDisplayLabels;
}): ReactElement {
  const t = useTranslations("agentActivity.conversation");
  const { profile } = preview;

  return (
    <section
      className="space-y-2 rounded-lg border border-line bg-ivory p-3 text-sm wrap-anywhere"
      data-testid="conversation-review"
    >
      <h3 className="font-semibold">{t("review")}</h3>
      {preview.taskException ? (
        <p className="font-semibold">{t("taskException")}</p>
      ) : null}
      <p>
        {[
          profile.agentId,
          profile.definitionRevision,
          profile.runnerId,
          profile.model,
        ]
          .filter(Boolean)
          .join(" · ")}
      </p>
      {preview.profileComparisons.length ? (
        <section className="space-y-1">
          <h4 className="font-semibold">{t("profileComparison.title")}</h4>
          {preview.profileComparisons.map((comparison) => (
            <div
              key={comparison.runId}
              data-testid="conversation-profile-comparison"
            >
              <CompactId id={comparison.runId} />
              <dl className="grid grid-cols-2 gap-x-3">
                {(["definition", "persona", "runner", "model"] as const).map(
                  (field) => (
                    <div
                      key={field}
                      className="flex flex-wrap justify-between gap-x-1"
                    >
                      <dt>{t(`profileComparison.${field}`)}</dt>
                      <dd className="font-medium">
                        {t(`profileComparison.${comparison[field]}`)}
                      </dd>
                    </div>
                  ),
                )}
              </dl>
            </div>
          ))}
        </section>
      ) : null}
      <p>{t("restrictions")}</p>
      <h4>{t("sources")}</h4>
      {preview.sources.length ? (
        <ul className="space-y-1">
          {preview.sources.map((source) => (
            <li key={source.handle}>
              <strong>{source.handle}</strong> · {t(`source.${source.kind}`)} ·{" "}
              <EvidenceLabel token={source.label} />
              {preview.selectionDigest && source.taskId && source.runId ? (
                <p
                  className="text-xs text-mute"
                  title={`${source.taskId} · ${source.runId}`}
                >
                  {t("compare.pair", {
                    task:
                      scopeLabels?.pairs?.[source.runId]?.taskRef ??
                      compactId(source.taskId),
                    run:
                      scopeLabels?.pairs?.[source.runId]?.runLabel ??
                      compactId(source.runId),
                  })}
                </p>
              ) : null}
              {source.revision ? (
                <code title={source.revision}>
                  {" "}
                  · {compactId(source.revision)}
                </code>
              ) : null}
              {source.truncated ? " · " + t("truncated") : null}
            </li>
          ))}
        </ul>
      ) : (
        <p>{t("none")}</p>
      )}
      {preview.limitations.map((limit) => (
        <p key={limit}>
          <EvidenceLabel token={limit} />
        </p>
      ))}
      <p className="text-xs text-mute">
        {t("validUntil")} <LocalTime iso={preview.expiresAt} />
      </p>
    </section>
  );
}
