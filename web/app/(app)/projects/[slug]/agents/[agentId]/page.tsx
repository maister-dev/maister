import type { Metadata } from "next";
import type { ReactElement } from "react";

import { getTranslations, getLocale } from "next-intl/server";
import Link from "next/link";
import { notFound } from "next/navigation";
import { z } from "zod";

import { LocalTime } from "@/components/ui/local-time";
import { PageHeader } from "@/components/ui/page-header";
import { AttentionPageScope } from "@/components/attention/attention-page-scope";
import { Tabs } from "@/components/navigation/tabs";
import {
  withSessionAgentHistory,
  getAgentActivityDetail,
  getAgentDefinitionView,
} from "@/lib/agents/activity-access";
import {
  getAgentRunHistory,
  getAgentAttemptHistory,
  loadAgentAttemptEvidence,
  loadAgentHistoryEvidence,
} from "@/lib/agents/activity-queries";
import { isRunKnowledgeUnavailable } from "@/lib/brain/knowledge-run-disclosure";
import { RunSourceUnavailable } from "@/components/runs/run-source-unavailable";
import { RUN_STATUS_VALUES } from "@/lib/runs/run-status-values";
import { parseBrowserPageCursor } from "@/lib/browser-page-cursor";
import {
  AgentRunHistory,
  AgentAttemptHistory,
  AgentWorkTabs,
} from "@/components/agents/agent-history";
import { AgentWork } from "@/components/agents/agent-work";
import { AgentConversations } from "@/components/agents/agent-conversations";
import {
  PROJECT_AGENT_WORK_DELIVERIES,
  PROJECT_AGENT_WORK_OUTCOMES,
  PROJECT_AGENT_WORK_ROLES,
} from "@/lib/agents/work-history-contract";
import { AgentMemoryControl } from "@/components/agents/agent-memory-control";
import { LegacyMemoryReader } from "@/components/agents/legacy-memory-reader";
import { ProjectAgentDefinitionEditor } from "@/components/agents/project-agent-definition-editor";
import { ProjectAgentSettings } from "@/components/agents/project-agent-settings";
import { readBrowserCursorPage } from "@/lib/keyset-cursor";
import { listHumanVaultLocations } from "@/lib/agent-memory-vault/human-catalog";

const querySchema = z
  .object({
    memoryPath: z.string().min(1).max(512).optional(),
    memoryCursor: z.string().min(1).max(2048).optional(),
    memoryRevision: z.string().min(1).max(192).optional(),
    memoryNoteId: z.string().min(1).max(192).optional(),
    memoryView: z.enum(["source", "compare"]).optional(),
    memoryHistoryCursor: z.string().min(1).max(2048).optional(),
    memorySearch: z.string().min(1).max(2000).optional(),
    memoryTag: z.string().min(1).max(128).optional(),
    memorySearchCursor: z.union([z.string(), z.array(z.string())]).optional(),
    memoryTagCursor: z.union([z.string(), z.array(z.string())]).optional(),
    memoryBacklinkCursor: z.union([z.string(), z.array(z.string())]).optional(),
    compare: z.literal("1").optional(),
    conversationArchive: z.enum(["open", "archived", "all"]).optional(),
    conversationCursor: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.string().min(1).max(2048).optional(),
    ),
    tab: z
      .enum([
        "work",
        "history",
        "attempts",
        "conversations",
        "memory",
        "definition",
        "settings",
      ])
      .default("work"),
    role: z.enum(PROJECT_AGENT_WORK_ROLES).optional(),
    workOutcome: z.enum(PROJECT_AGENT_WORK_OUTCOMES).optional(),
    delivery: z.enum(PROJECT_AGENT_WORK_DELIVERIES).optional(),
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
    taskNumber: z
      .string()
      .regex(/^[1-9]\d{0,9}$/)
      .optional(),
    status: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.enum(RUN_STATUS_VALUES).optional(),
    ),
    triggerSource: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z
        .enum([
          "manual",
          "cron",
          "domain_event",
          "webhook",
          "flow",
          "scheduled",
        ])
        .optional(),
    ),
    outcome: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z
        .enum([
          "success",
          "partial",
          "blocked",
          "failed",
          "cancelled",
          "crashed",
        ])
        .optional(),
    ),
  })
  .strict();

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("nav");

  return { title: t("agents") };
}

export default async function ProjectAgentPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string; agentId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<ReactElement> {
  const { slug, agentId } = await params;
  const { cursor: rawCursor, workCursor, ...selection } = await searchParams;
  const cursor = parseBrowserPageCursor(rawCursor);
  const parsed = querySchema.safeParse(selection);

  if (!parsed.success) notFound();
  const query = parsed.data;
  const { detail, definition, evidence, memory } =
    await withSessionAgentHistory(slug, agentId, async (access) => {
      const detail = await getAgentActivityDetail(access);
      if (query.tab === "conversations" && !access.canReadDefinition)
        notFound();
      const definition =
        query.tab === "definition" && access.canReadDefinition
          ? await getAgentDefinitionView(access)
          : null;
      const rawHistory =
        query.tab === "history"
          ? await readBrowserCursorPage(cursor, () =>
              getAgentRunHistory(
                access.db,
                {
                  projectId: access.projectId,
                  agentId: access.agentId,
                  cursor: cursor.value,
                  status: query.status,
                  triggerSource: query.triggerSource,
                  outcome: query.outcome,
                },
                access.permittedRunIds,
              ),
            )
          : null;
      const rawAttempts =
        query.tab === "attempts"
          ? await readBrowserCursorPage(cursor, () =>
              getAgentAttemptHistory(
                access.db,
                {
                  projectId: access.projectId,
                  agentId: access.agentId,
                  cursor: cursor.value,
                },
                access.permittedRunIds,
              ),
            )
          : null;

      const scope = {
        projectId: access.projectId,
        agentId: access.agentId,
        recipient: { kind: "user" as const, userId: access.actor.id },
      };
      const evidence = await (async () => {
        try {
          return {
            history:
              rawHistory && access.canReadDefinition
                ? await loadAgentHistoryEvidence(access.db, rawHistory, scope)
                : rawHistory,
            attempts:
              rawAttempts && access.canReadDefinition
                ? await loadAgentAttemptEvidence(access.db, rawAttempts, scope)
                : rawAttempts,
            unavailable: false,
          };
        } catch (error) {
          if (!isRunKnowledgeUnavailable(error)) throw error;

          return { history: null, attempts: null, unavailable: true };
        }
      })();
      const memory =
        query.tab === "memory" &&
        access.canReadDefinition &&
        access.attachmentState === "attached"
          ? (
              await listHumanVaultLocations(access.db, access.actor.id, {
                projectId: access.projectId,
                agentId: access.agentId,
                limit: 1,
              })
            ).items[0]
          : undefined;
      const { actor, projectId, taskKey } = access;

      return {
        detail: {
          ...detail, actor, projectId, taskKey,
          unsupportedDefinition: access.canDiscuss && !detail.canDiscuss,
        },
        definition,
        evidence,
        memory,
      };
    });
  const visitScope = JSON.stringify([detail.actor.id, detail.projectId, detail.agentId]);
  const { history, attempts } = evidence;
  const t = await getTranslations("agentActivity");
  const work = await getTranslations("agentWork");
  const locale = await getLocale();
  const base = `/projects/${encodeURIComponent(slug)}/agents/${encodeURIComponent(detail.agentId)}`;
  const tabs = [
    "work",
    ...(detail.canReadDefinition ? ["conversations" as const] : []),
    "memory",
    "definition",
    "settings",
  ] as const;

  const workTab =
    query.tab === "work" || query.tab === "history" || query.tab === "attempts"
      ? query.tab
      : null;
  const tMemory = await getTranslations("knowledge");

  return (
    <div
      className="mx-auto max-w-6xl space-y-6"
      data-testid="project-agent-page"
    >
      <AttentionPageScope
        pathname={base}
        projectIds={[detail.projectId]}
        surface="agent"
      />
      <Link
        className="text-sm text-mute underline"
        href={`/projects/${encodeURIComponent(slug)}?tab=agents`}
      >
        {t("backToAgents")}
      </Link>
      <PageHeader
        below={
          detail.attachmentState !== "attached" ? (
            <p
              className="rounded-lg border border-line bg-ivory p-3 text-sm"
              role="status"
            >
              {t("historicalOnly")}
            </p>
          ) : null
        }
        eyebrow={t("title")}
        subtitle={<span className="break-all font-mono">{detail.agentId}</span>}
        title={detail.displayName}
      />
      <dl className="grid gap-3 rounded-xl border border-line bg-paper p-4 sm:grid-cols-2 lg:grid-cols-4">
        <div>
          <dt className="text-xs text-mute">{t("retainedRuns")}</dt>
          <dd className="mt-1 text-xl font-semibold">
            {new Intl.NumberFormat(locale).format(
              detail.activity.retainedRunCount,
            )}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-mute">{t("activeTitle")}</dt>
          <dd className="mt-1 text-xl font-semibold">
            {new Intl.NumberFormat(locale).format(
              detail.activity.activeRunCount,
            )}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-mute">{t("lastLaunched")}</dt>
          <dd className="mt-1 text-sm">
            {detail.activity.lastLaunched ? (
              <>
                <Link
                  className="underline"
                  href={`/runs/${encodeURIComponent(detail.activity.lastLaunched.runId)}`}
                >
                  {t(`status.${detail.activity.lastLaunched.status}`)}
                </Link>{" "}
                · <LocalTime iso={detail.activity.lastLaunched.at} />
                {detail.activity.lastLaunched.outcome ? (
                  <span className="block text-xs text-mute">
                    {t(`outcome.${detail.activity.lastLaunched.outcome}`)}
                  </span>
                ) : null}
              </>
            ) : (
              t("notRunYet")
            )}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-mute">{t("lastCompleted")}</dt>
          <dd className="mt-1 text-sm">
            {detail.activity.lastCompleted ? (
              <>
                <Link
                  className="underline"
                  href={`/runs/${encodeURIComponent(detail.activity.lastCompleted.runId)}`}
                >
                  {t(`status.${detail.activity.lastCompleted.status}`)}
                </Link>{" "}
                · <LocalTime iso={detail.activity.lastCompleted.at} />
                {detail.activity.lastCompleted.outcome ? (
                  <span className="block text-xs text-mute">
                    {t(`outcome.${detail.activity.lastCompleted.outcome}`)}
                  </span>
                ) : null}
              </>
            ) : (
              t("notCompletedYet")
            )}
          </dd>
        </div>
      </dl>
      <Tabs
        activeKey={workTab ? "work" : query.tab}
        ariaLabel={t("tabsLabel")}
        className="max-w-full overflow-x-auto"
        items={tabs.map((tab) => ({
          key: tab,
          label: tab === "work" ? work("work") : t(tab),
          href: `${base}?tab=${tab}`,
        }))}
        mode="nav"
      />
      {workTab ? <AgentWorkTabs active={workTab} base={base} /> : null}
      {query.tab === "conversations" ? (
        <AgentConversations
          key={visitScope}
          visitScope={visitScope}
          unsupportedDefinition={detail.unsupportedDefinition}
          base={base}
          canStart={detail.canDiscuss}
          initialArchive={query.conversationArchive}
          initialCursor={query.conversationCursor}
        />
      ) : null}
      {query.tab === "work" ? (
        <AgentWork
          key={JSON.stringify([
            detail.actor.id,
            detail.projectId,
            detail.agentId,
          ])}
          base={base}
          canStart={detail.canDiscuss}
          initial={{
            query: query.taskNumber
              ? `${detail.taskKey}-${query.taskNumber}`
              : undefined,
            role: query.role,
            delivery: query.delivery,
            outcome: query.workOutcome,
            from: query.from,
            to: query.to,
            cursor: parseBrowserPageCursor(workCursor),
          }}
          projectId={detail.projectId}
          slug={slug}
          taskKey={detail.taskKey}
          viewerId={detail.actor.id}
        />
      ) : null}
      {evidence.unavailable ? <RunSourceUnavailable /> : null}
      {query.tab === "history" ? (
        <AgentRunHistory
          agentId={detail.agentId}
          canRetry={detail.canRetry}
          continued={cursor.present}
          newerRunsAvailable={Boolean(
            cursor.value &&
            history &&
            detail.activity.lastLaunched &&
            detail.activity.lastLaunched.at > history.asOf,
          )}
          outcome={query.outcome}
          page={history}
          slug={slug}
          status={query.status}
          triggerSource={query.triggerSource}
        />
      ) : null}
      {query.tab === "attempts" ? (
        <AgentAttemptHistory
          agentId={detail.agentId}
          continued={cursor.present}
          page={attempts}
          slug={slug}
        />
      ) : null}
      {query.tab === "memory" ? (
        memory ? (
          <section className="space-y-4">
            <Link className="underline" href={memory.href}>
              {tMemory("agentMemory")}
            </Link>
            {memory.allowedActions.includes("view") ? (
              <AgentMemoryControl
                agentId={detail.agentId}
                canDiscuss={detail.canDiscuss}
                canEdit={memory.allowedActions.includes("edit")}
                canRedact={detail.actor.role === "admin"}
                location={{
                  kind: "project",
                  slug,
                  projectId: detail.projectId,
                }}
              />
            ) : (
              <p role="status">{tMemory(`vaultState.${memory.state}`)}</p>
            )}
            {memory.allowedActions.includes("legacy_read") ? (
              <LegacyMemoryReader endpoint={`/api${base}/memory`} />
            ) : null}
          </section>
        ) : (
          <p className="text-sm text-mute">
            {t(
              detail.canReadDefinition
                ? "memoryUnavailable"
                : "definitionPermission",
            )}
          </p>
        )
      ) : null}
      {query.tab === "definition" ? (
        definition?.state === "available" ? (
          <section className="space-y-3">
            <p className="text-xs text-mute">
              {t("pinnedDefinition")} · {definition.packageVersion} ·{" "}
              <code>{definition.definitionDigest?.slice(0, 12)}</code>
            </p>
            {definition.instance && definition.prompt !== null ? (
              <ProjectAgentDefinitionEditor
                key={`${definition.instance.expectedInstallId}-${definition.instance.revision}`}
                canEdit={detail.canEditSettings}
                endpoint={`/api/projects/${encodeURIComponent(slug)}/agents/${encodeURIComponent(detail.agentId)}`}
                initialDiffOpen={query.compare === "1"}
                instance={definition.instance}
                prompt={definition.prompt}
              />
            ) : null}
          </section>
        ) : (
          <p className="text-sm text-mute">
            {t(
              detail.canReadDefinition
                ? "definitionUnavailable"
                : "definitionPermission",
            )}
          </p>
        )
      ) : null}
      {query.tab === "settings" ? (
        detail.canEditSettings ? (
          <ProjectAgentSettings
            agentId={detail.agentId}
            projectId={detail.projectId}
            slug={slug}
          />
        ) : (
          <p className="text-sm text-mute">{t("settingsUnavailable")}</p>
        )
      ) : null}
    </div>
  );
}
