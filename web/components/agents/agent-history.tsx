import type {
  ActivityPage,
  AgentHistoryItem,
  AgentAttemptItem,
} from "@/lib/agents/activity-queries";
import type { ReactElement } from "react";

import { getLocale, getTranslations } from "next-intl/server";
import Link from "next/link";

import { ListFilterControls } from "@/components/filters/list-filter-controls";
import { buttonRecipe } from "@/components/ui/primitives";
import { CursorPager } from "@/components/navigation/cursor-pager";
import { Tabs } from "@/components/navigation/tabs";
import { ScheduledRequestEvidence } from "@/components/agents/scheduled-request-evidence";
import { operationalSafeReasonMessageKey } from "@/lib/agents/operational-reason-presenter";
import { taskLaunchReasonKey } from "@/lib/tasks/launch-reason";
import { RUN_STATUS_VALUES } from "@/lib/runs/run-status-values";
import { AgentRetryControl } from "@/components/agents/agent-retry-control";
import {
  AgentRetryHistorySelection,
  AgentRetryHistoryCheckbox,
} from "@/components/agents/agent-retry-history-selection";

export async function AgentWorkTabs({
  base,
  active,
}: {
  base: string;
  active: "work" | "history" | "attempts";
}): Promise<ReactElement> {
  const t = await getTranslations("agentWork");

  return (
    <Tabs
      activeKey={active}
      ariaLabel={t("work")}
      className="max-w-full overflow-x-auto"
      items={["work", "history", "attempts"].map((tab) => ({
        key: tab,
        href: `${base}?tab=${tab}`,
        label: t(`tabs.${tab}`),
      }))}
      mode="nav"
      size="sm"
    />
  );
}

export async function AgentRunHistory({
  page,
  slug,
  agentId,
  status,
  triggerSource,
  outcome,
  canRetry,
  newerRunsAvailable = false,
  continued,
}: {
  page: ActivityPage<AgentHistoryItem> | null;
  continued: boolean;
  slug: string;
  agentId: string;
  status?: string;
  triggerSource?: string;
  outcome?: string;
  canRetry: boolean;
  newerRunsAvailable?: boolean;
}): Promise<ReactElement> {
  const t = await getTranslations("agentActivity");
  const common = await getTranslations("common");
  const locale = await getLocale();
  const date = new Intl.DateTimeFormat(locale, {
    dateStyle: "short",
    timeStyle: "short",
    timeZone: "UTC",
  });
  const base = `/projects/${slug}/agents/${encodeURIComponent(agentId)}`;
  const latest = new URLSearchParams({
    tab: "history",
    ...(status ? { status } : {}),
    ...(triggerSource ? { triggerSource } : {}),
    ...(outcome ? { outcome } : {}),
  });
  const next = new URLSearchParams(latest);

  if (page?.nextCursor) next.set("cursor", page.nextCursor);

  return (
    <section aria-label={t("history")} className="space-y-4">
      {newerRunsAvailable ? (
        <p
          className="rounded-lg border border-line bg-ivory p-3 text-sm"
          role="status"
        >
          {t("newRunsAvailable")}{" "}
          <Link className="underline" href={`${base}?${latest.toString()}`}>
            {t("latestRuns")}
          </Link>
        </p>
      ) : null}
      <ListFilterControls
        applied={{
          status: status ?? "",
          triggerSource: triggerSource ?? "",
          outcome: outcome ?? "",
        }}
        label={t("history")}
        preserveParams={["tab"]}
        selects={[
          {
            key: "status",
            label: t("statusFilter"),
            options: [
              { value: "", label: t("allStatuses") },
              ...RUN_STATUS_VALUES.map((value) => ({
                value,
                label: t(`status.${value}`),
              })),
            ],
          },
          {
            key: "triggerSource",
            label: t("trigger"),
            options: [
              { value: "", label: t("allTriggers") },
              ...[
                "manual",
                "cron",
                "domain_event",
                "webhook",
                "flow",
                "scheduled",
              ].map((value) => ({ value, label: t(`triggerSource.${value}`) })),
            ],
          },
          {
            key: "outcome",
            label: t("outcomeLabel"),
            options: [
              { value: "", label: t("allOutcomes") },
              ...[
                "success",
                "partial",
                "blocked",
                "failed",
                "cancelled",
                "crashed",
              ].map((value) => ({ value, label: t(`outcome.${value}`) })),
            ],
          },
        ]}
      />
      {page === null ? null : page.items.length === 0 ? (
        <p className="rounded-xl border border-dashed border-line p-6 text-sm text-mute">
          {t(
            status || triggerSource || outcome ? "noMatchingRuns" : "notRunYet",
          )}
        </p>
      ) : (
        <AgentRetryHistorySelection
          agentId={agentId}
          canRetry={canRetry}
          runIds={page.items
            .filter(
              (item) =>
                item.runKind === "agent" &&
                (item.status === "Failed" || item.status === "Crashed"),
            )
            .map((item) => item.runId)}
          slug={slug}
        >
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-line text-xs text-mute">
                <tr>
                  {canRetry ? (
                    <th className="w-10 p-2" scope="col">
                      <span className="sr-only">{t("selectFailedOnPage")}</span>
                    </th>
                  ) : null}
                  <th className="p-2" scope="col">
                    {t("run")}
                  </th>
                  <th className="p-2" scope="col">
                    {t("statusFilter")}
                  </th>
                  <th className="p-2" scope="col">
                    {t("launchedAt")}
                  </th>
                  <th className="p-2" scope="col">
                    {t("trigger")}
                  </th>
                  <th className="p-2" scope="col">
                    {t("workspace")}
                  </th>
                  <th className="p-2" scope="col">
                    {t("actions")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {page.items.map((item) => (
                  <tr
                    key={item.runId}
                    className="border-b border-line/60"
                    data-agent-history-run-id={item.runId}
                    data-testid="agent-history-row"
                  >
                    {canRetry ? (
                      <td className="p-2">
                        {item.runKind === "agent" &&
                        (item.status === "Failed" ||
                          item.status === "Crashed") ? (
                          <AgentRetryHistoryCheckbox runId={item.runId} />
                        ) : null}
                      </td>
                    ) : null}
                    <th className="p-2 font-mono font-normal" scope="row">
                      <Link
                        className="text-ink underline underline-offset-2"
                        href={`/runs/${item.runId}`}
                      >
                        {item.runId.slice(0, 8)}
                      </Link>
                      <ScheduledRequestEvidence
                        snapshot={item.scheduledRequest}
                        state={item.scheduledRequestState}
                      />
                      {item.retryOfRunId ? (
                        <span className="mt-1 block text-xs text-mute">
                          {t("retryOf")}{" "}
                          <Link
                            className="underline"
                            href={`/runs/${item.retryOfRunId}`}
                          >
                            {item.retryOfRunId.slice(0, 8)}
                          </Link>
                        </span>
                      ) : null}
                    </th>
                    <td className="p-2">
                      <span>{t(`status.${item.status}`)}</span>
                      {item.outcome ? (
                        <span className="block text-xs text-mute">
                          {t(`outcome.${item.outcome}`)}
                        </span>
                      ) : null}
                      {item.runKind === "flow" ? (
                        <span className="block text-xs text-mute">
                          {t("flowPool")}
                        </span>
                      ) : null}
                    </td>
                    <td className="p-2">
                      <time dateTime={item.launchedAt ?? item.sortAt}>
                        {date.format(new Date(item.launchedAt ?? item.sortAt))}
                      </time>
                      {item.timestampProvenance !== "launch" &&
                      item.timestampProvenance !== "verified_creation" ? (
                        <span className="block text-xs text-mute">
                          {t("estimatedTime")}
                        </span>
                      ) : null}
                    </td>
                    <td className="p-2">
                      {item.triggerSource
                        ? t(`triggerSource.${item.triggerSource}`)
                        : t("unavailable")}
                    </td>
                    <td className="p-2 text-xs">
                      {item.workspaceAvailable
                        ? t("workspaceAvailable")
                        : t("noWorkspace")}
                    </td>
                    <td className="p-2">
                      {canRetry &&
                      item.runKind === "agent" &&
                      (item.status === "Failed" ||
                        item.status === "Crashed") ? (
                        <AgentRetryControl runId={item.runId} />
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </AgentRetryHistorySelection>
      )}
      <CursorPager
        firstHref={continued ? `${base}?${latest}` : undefined}
        labels={{
          ariaLabel: t("historyPages"),
          first: common("firstPage"),
          next: t("nextPage"),
          pageExpired: common("pageExpired"),
        }}
        nextHref={page?.nextCursor ? `${base}?${next}` : undefined}
        pageExpired={page === null}
      />
    </section>
  );
}
export async function AgentAttemptHistory({
  continued,
  page,
  slug,
  agentId,
}: {
  continued: boolean;
  page: ActivityPage<AgentAttemptItem> | null;
  slug: string;
  agentId: string;
}): Promise<ReactElement> {
  const t = await getTranslations("agentActivity");
  const launch = await getTranslations("launch");
  const tOperational = await getTranslations("operationalAgents");
  const common = await getTranslations("common");
  const locale = await getLocale();
  const date = new Intl.DateTimeFormat(locale, {
    dateStyle: "short",
    timeStyle: "short",
    timeZone: "UTC",
  });
  const base = `/projects/${slug}/agents/${encodeURIComponent(agentId)}`;

  return (
    <section aria-label={t("attempts")} className="space-y-4">
      <p className="text-sm text-mute">{t("attemptsHint")}</p>
      {page === null ? null : page.items.length === 0 ? (
        <p className="text-sm text-mute">{t("noAttempts")}</p>
      ) : (
        <ul className="divide-y divide-line">
          {page.items.map((item) => (
            <li
              key={item.attemptId}
              className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm"
              data-testid="agent-attempt-row"
            >
              <span>
                <time dateTime={item.claimedAt}>
                  {date.format(new Date(item.claimedAt))}
                </time>{" "}
                · {t(`triggerSource.${item.triggerSource}`)} ·{" "}
                {item.outcome
                  ? t(`attemptOutcome.${item.outcome}`)
                  : t("attemptUnsettled")}
                {item.launchIntent ? (
                  <span
                    className="block text-xs"
                    data-testid="agent-attempt-launch-intent"
                  >
                    {t("attemptLaunchStatus", {
                      status: launch(
                        `admission.${item.launchIntent.state === "run_bound" ? "running" : item.launchIntent.state}`,
                      ),
                    })}
                    {item.launchIntent.reason ? (
                      <span className="block text-mute">
                        {launch(taskLaunchReasonKey(item.launchIntent.reason))}
                      </span>
                    ) : null}
                  </span>
                ) : item.reasonCode ? (
                  (() => {
                    const safeKey = operationalSafeReasonMessageKey(
                      item.reasonCode,
                    );
                    if (!safeKey) return null;
                    return (
                      <span
                        className="block text-xs text-mute"
                        data-testid="agent-attempt-reason"
                      >
                        {tOperational(safeKey)}
                      </span>
                    );
                  })()
                ) : null}
                {item.provenance === "legacy_latest" ? (
                  <span className="block text-xs text-mute">
                    {t("estimatedAttemptHistory")}
                  </span>
                ) : null}
              </span>
              <ScheduledRequestEvidence
                snapshot={item.scheduledRequest}
                state={item.scheduledRequestState}
              />
              {item.runId ? (
                <Link
                  className={buttonRecipe({ size: "sm" })}
                  href={`/runs/${item.runId}`}
                >
                  {t("openDiagnosticRun")}
                </Link>
              ) : item.launchIntent ? (
                <Link
                  className={buttonRecipe({ size: "sm" })}
                  data-launch-intent-id={item.launchIntent.intentId}
                  href={`/projects/${slug}/tasks/${item.launchIntent.taskNumber}`}
                >
                  {t("openLaunchTask")}
                </Link>
              ) : (
                <span className="text-xs text-mute">
                  {t("attemptWithoutRun")}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      <CursorPager
        firstHref={continued ? `${base}?tab=attempts` : undefined}
        labels={{
          ariaLabel: t("attempts"),
          first: common("firstPage"),
          next: t("nextPage"),
          pageExpired: common("pageExpired"),
        }}
        nextHref={
          page?.nextCursor
            ? `${base}?${new URLSearchParams({ tab: "attempts", cursor: page.nextCursor })}`
            : undefined
        }
        pageExpired={page === null}
      />
    </section>
  );
}
