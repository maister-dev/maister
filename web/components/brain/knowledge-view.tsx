import type { ReactElement, ReactNode } from "react";
import type { HighlightSnippetSegment } from "@/lib/brain/hybrid-search";
import type {
  KnowledgeRecordEvidenceSummary,
  KnowledgeWitnessDto,
} from "@/lib/brain/knowledge-read-types";
import type { KnowledgeAttribution } from "@/lib/brain/record-types";
import type { Owner } from "@/lib/company/types";

import Link from "next/link";
import { getTranslations, getFormatter } from "next-intl/server";

import { KnowledgeNavTabs } from "@/components/brain/knowledge-decision-controls";
import { PageHeader } from "@/components/ui/page-header";
import { StatusChip, type StatusChipTone } from "@/components/ui/status-chip";
import { resolveKnowledgeOwnerName } from "@/lib/brain/knowledge-ui";
import { getDb } from "@/lib/db/client";

export const knowledgePanelClass = "rounded-xl border border-line bg-paper p-5";

export type KnowledgeStatusBadgeKind = "note" | "active" | "verified" | "stale";

export function resolveKnowledgeStatusBadge(input: {
  freshnessState: string;
  confirmationState: string;
  provenance?: string | null;
}): KnowledgeStatusBadgeKind {
  if (input.freshnessState === "stale") return "stale";
  if (input.confirmationState === "confirmed") return "verified";
  if (input.provenance === "human_direct") return "note";

  return "active";
}

function badgeTone(status: KnowledgeStatusBadgeKind): StatusChipTone {
  switch (status) {
    case "verified":
      return "good";
    case "stale":
      return "attention";
    case "note":
      return "info";
    case "active":
      return "neutral";
  }
}

export function KnowledgeStatusBadge({
  status,
  label,
}: {
  status: KnowledgeStatusBadgeKind;
  label: string;
}): ReactElement {
  return (
    <StatusChip
      casing="normal"
      data-testid="knowledge-status-badge"
      size="sm"
      tone={badgeTone(status)}
    >
      {label}
    </StatusChip>
  );
}

export function HighlightedSnippet({
  tokens,
  fallback,
  className,
}: {
  tokens?: readonly HighlightSnippetSegment[] | null;
  fallback?: string;
  className?: string;
}): ReactElement | null {
  if (tokens && tokens.length > 0) {
    return (
      <p className={className} data-testid="highlighted-snippet">
        {tokens.map((segment, index) =>
          segment.match ? (
            <mark
              key={index}
              className="rounded-xs bg-amber/20 px-0.5 text-ink"
            >
              {segment.text}
            </mark>
          ) : (
            <span key={index}>{segment.text}</span>
          ),
        )}
      </p>
    );
  }

  if (fallback !== undefined && fallback !== "") {
    return <p className={className}>{fallback}</p>;
  }

  return null;
}

export async function KnowledgeHeader({
  title,
  activeTab,
  children,
}: {
  title?: string;
  activeTab?: "browse" | "reviews" | "memory";
  children?: ReactNode;
}): Promise<ReactElement> {
  const t = await getTranslations("knowledge");
  const inferredTab =
    activeTab ??
    (title === t("reviewWorkspace")
      ? "reviews"
      : title === t("agentMemory")
        ? "memory"
        : undefined);

  return (
    <PageHeader
      actions={
        <div className="flex flex-wrap items-center gap-3">
          <KnowledgeNavTabs activeTab={inferredTab} />
          {children ? (
            <div className="flex flex-wrap items-center gap-3 text-sm text-ink">
              {children}
            </div>
          ) : null}
        </div>
      }
      className="mb-6"
      eyebrow={t("eyebrow")}
      subtitle={t("subtitle")}
      title={title ?? t("title")}
    />
  );
}

export async function KnowledgeUnavailable(): Promise<ReactElement> {
  const t = await getTranslations("knowledge");

  return (
    <>
      <KnowledgeHeader />
      <section className={knowledgePanelClass}>
        <h2 className="font-semibold text-ink">{t("unavailableTitle")}</h2>
        <p className="mt-2 text-sm text-mute" role="status">
          {t("unavailableBody")}
        </p>
      </section>
    </>
  );
}

export async function KnowledgeOwner({
  owner,
  projectName,
}: {
  owner: Owner;
  projectName?: string | null;
}): Promise<ReactElement> {
  const t = await getTranslations("knowledge");

  if (owner.kind === "company") {
    return <span data-testid="knowledge-owner">{t("company")}</span>;
  }

  const resolvedName =
    projectName ?? (await resolveKnowledgeOwnerName(getDb(), owner));

  return (
    <span data-testid="knowledge-owner">{resolvedName ?? t("project")}</span>
  );
}

export async function KnowledgeActor({
  actor,
}: {
  actor: KnowledgeAttribution;
}): Promise<ReactElement> {
  const t = await getTranslations("knowledge");

  return (
    <span className="inline-flex flex-wrap gap-x-2">
      {t(`actor.${actor.kind}`)}
      <span className="break-all font-mono text-[11px]">
        {actor.id ?? t("unknown")}
      </span>
      {actor.runId ? (
        <Link
          className="underline"
          href={`/runs/${encodeURIComponent(actor.runId)}`}
        >
          {t("originatingWork")}
        </Link>
      ) : null}
      {actor.attemptId ? (
        <span className="font-mono text-[11px]">
          {t("attempt")}: {actor.attemptId}
        </span>
      ) : null}
    </span>
  );
}

export async function KnowledgeDate({
  value,
}: {
  value: string | null;
}): Promise<ReactElement> {
  const t = await getTranslations("knowledge");
  const format = await getFormatter();

  return value === null ? (
    <span>{t("unknown")}</span>
  ) : (
    <time dateTime={value} title={value}>
      {format.dateTime(new Date(value), {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: "UTC",
      })}{" "}
      UTC
    </time>
  );
}

export async function KnowledgeEvidence({
  evidence,
}: {
  evidence: readonly KnowledgeRecordEvidenceSummary[];
}): Promise<ReactElement> {
  const t = await getTranslations("knowledge");

  return (
    <section className={knowledgePanelClass}>
      <h2 className="mb-3 text-base font-semibold text-ink">{t("evidence")}</h2>
      {evidence.length === 0 ? (
        <p className="text-sm text-mute">{t("noEvidence")}</p>
      ) : (
        <ul className="space-y-3">
          {evidence.map((entry, index) => (
            <li
              key={
                "witness" in entry
                  ? `${entry.relation}:${entry.witness.id}`
                  : `unavailable:${index}`
              }
              className="border-l-2 border-line pl-3 text-sm"
            >
              <p>
                {t(`relation.${entry.relation}`)} ·{" "}
                {t(
                  `state.${"witness" in entry ? entry.witness.availability : entry.unavailable.state}`,
                )}
              </p>
              {"witness" in entry ? (
                <>
                  <p className="my-1 break-all font-mono text-[11px] text-mute">
                    {entry.witness.sourceVersion ?? t("unknown")}
                  </p>
                  <Link
                    className="underline"
                    href={`/knowledge/witnesses/${encodeURIComponent(entry.witness.id)}`}
                  >
                    {t("inspectEvidence")}
                  </Link>
                </>
              ) : (
                <p className="mt-1 text-mute">
                  {t(`evidenceDiagnostic.${entry.unavailable.reasonCode}`)}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export async function KnowledgeWitnessView({
  witness,
}: {
  witness: KnowledgeWitnessDto;
}): Promise<ReactElement> {
  const t = await getTranslations("knowledge");

  return (
    <>
      <KnowledgeHeader title={t("evidence")} />
      <section className={knowledgePanelClass}>
        <dl className="grid gap-4 text-sm sm:grid-cols-2">
          {[
            ["identity", witness.id],
            ["sourceIdentity", witness.sourceId ?? t("unknown")],
            ["sourceSelector", witness.selector],
            ["sourceVersion", witness.sourceVersion ?? t("unknown")],
            ["digest", witness.sha256 ?? t("unknown")],
            ["availability", t(`state.${witness.availability}`)],
            ["independenceGroup", witness.independenceGroupId ?? t("unknown")],
          ].map(([label, value]) => (
            <div key={label}>
              <dt className="text-mute">{t(label)}</dt>
              <dd className="mt-1 break-all font-mono text-xs">{value}</dd>
            </div>
          ))}
          <div>
            <dt className="text-mute">{t("submittedBy")}</dt>
            <dd>
              <KnowledgeActor actor={witness.attribution} />
            </dd>
          </div>
          <div>
            <dt className="text-mute">{t("capturedAt")}</dt>
            <dd>
              <KnowledgeDate value={witness.capturedAt} />
            </dd>
          </div>
          <div>
            <dt className="text-mute">{t("observedAt")}</dt>
            <dd>
              <KnowledgeDate value={witness.observedAt} />
            </dd>
          </div>
          <div>
            <dt className="text-mute">{t("sourceAt")}</dt>
            <dd>
              <KnowledgeDate value={witness.sourceAt} />
            </dd>
          </div>
        </dl>
        {witness.excerpt === null ? (
          <p className="mt-5 text-sm text-mute">{t("noExcerpt")}</p>
        ) : (
          <pre className="mt-5 whitespace-pre-wrap break-words rounded-lg border border-line bg-ivory p-4 text-[13px] leading-6 text-ink">
            {witness.excerpt}
          </pre>
        )}
        {witness.excerptTruncated ? (
          <p className="mt-2 text-sm text-mute">{t("excerptTruncated")}</p>
        ) : null}
      </section>
    </>
  );
}
