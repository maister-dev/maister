import type { Metadata } from "next";
import type { ReactElement } from "react";

import Link from "next/link";
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { AnsweredAsk } from "@/components/hitl/structured-ask-card";
import { LocalTime } from "@/components/ui/local-time";
import { buttonRecipe } from "@/components/ui/primitives";
import { requireActiveSession } from "@/lib/authz";
import { isRunKnowledgeUnavailable } from "@/lib/brain/knowledge-run-disclosure";
import { parseBrowserPageCursor } from "@/lib/browser-page-cursor";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { readBrowserCursorPage } from "@/lib/keyset-cursor";
import { readProjectRunHumanDecisions } from "@/lib/runs/human-decisions";
import { authorizePeekRun } from "@/lib/runs/peek-read-model";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("run.humanDecisionHistory");

  return { title: t("title") };
}

export default async function ProjectRunDecisionsPage({
  params,
  searchParams,
}: {
  params: Promise<{ runId: string }>;
  searchParams: Promise<{ cursor?: string | string[] }>;
}): Promise<ReactElement> {
  const [{ runId }, query, user] = await Promise.all([
    params,
    searchParams,
    requireActiveSession(),
  ]);
  const authorizeHistory = async () => {
    const { run, canReadTranscript } = await authorizePeekRun(user.id, runId)
      .catch((error: unknown) => {
        if (
          isRunKnowledgeUnavailable(error) ||
          (isMaisterError(error) && error.details?.reason === "run_unavailable")
        )
          notFound();
        throw error;
      });
    if (!run.projectId || !canReadTranscript) notFound();
    return { projectId: run.projectId, kind: run.runKind };
  };
  const { projectId, kind } = await authorizeHistory();

  const cursor = parseBrowserPageCursor(query.cursor);
  const [page, t, tAsk, tRun] = await Promise.all([
    readBrowserCursorPage(cursor, () =>
      readProjectRunHumanDecisions(
        getDb(),
        user.id,
        { runId, projectId },
        cursor.value,
      ),
    ),
    getTranslations("run.humanDecisionHistory"),
    getTranslations("structuredAsk"),
    getTranslations("run"),
  ]);
  if (kind === "scratch") await authorizeHistory();

  const historyUrl = `/work/runs/${encodeURIComponent(runId)}/decisions`;
  const reviewLabels = new Map<string, string>([
    ["approve", tRun("decisionApprove")],
    ["rework", tRun("decisionRework")],
    ["takeover", t("takeover")],
  ]);

  return (
    <section className="mx-auto grid w-full max-w-4xl gap-4">
      <Link
        className="justify-self-start text-accent underline"
        href={`/runs/${encodeURIComponent(runId)}?inspector=open`}
      >
        {tAsk("backToRun")}
      </Link>
      <h1 className="text-lg font-semibold text-ink">{t("title")}</h1>
      {!page ? (
        <p className="text-sm text-mute" role="status">
          {t("cursorUnavailable")}
        </p>
      ) : page.items.length === 0 ? (
        <p className="text-sm text-mute">{t("empty")}</p>
      ) : (
        <ul className="grid gap-3">
          {page.items.map((item) => (
            <li key={item.id}>
              <article className="grid gap-2">
                <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-mute">
                  <span>{t("step", { name: item.stepId })}</span>
                  <span>
                    {t("asked")} <LocalTime iso={item.openedAt} />
                  </span>
                  {item.acceptedAt ? (
                    <span>
                      {t("accepted")} <LocalTime iso={item.acceptedAt} />
                    </span>
                  ) : item.closedAt ? (
                    <span>
                      {t("closed")} <LocalTime iso={item.closedAt} />
                    </span>
                  ) : null}
                </div>
                {item.kind === "structured_ask" ? (
                  <AnsweredAsk
                    awaitingDelivery={item.pendingDelivery}
                    packageAnswerDelivery={item.packageAnswerDelivery}
                    answer={{
                      response: item.response,
                      note: item.note,
                      attribution: item.attribution,
                      responderLabel: item.responderLabel,
                      lookupLabels: item.lookupLabels,
                    }}
                    requestKey={item.id}
                    runId={runId}
                    schema={item.schema}
                    title={item.prompt}
                  />
                ) : (
                  <div className="grid gap-1 rounded-xl border border-line bg-paper p-3">
                    <h2 className="font-medium text-ink">{item.prompt}</h2>
                    <p className="text-sm text-ink">
                      {reviewLabels.get(item.decision) ?? item.decision}
                      {item.attribution.answeredVia === "personal_token" ? (
                        <span className="ml-2 inline-block rounded border border-line px-2 text-ink-2">
                          {tAsk("viaToken")}
                        </span>
                      ) : null}
                    </p>
                    <p className="text-sm text-mute">
                      {tAsk("responder", { name: item.responderLabel })}
                    </p>
                    {item.reworkTarget ? (
                      <p className="text-sm text-mute">
                        {t("reworkTarget", { name: item.reworkTarget })}
                      </p>
                    ) : null}
                    {item.note ? (
                      <p className="whitespace-pre-wrap break-words text-sm text-ink-2">
                        {item.note}
                      </p>
                    ) : null}
                  </div>
                )}
              </article>
            </li>
          ))}
        </ul>
      )}
      {cursor.present || page?.nextCursor ? (
        <nav aria-label={t("title")} className="flex flex-wrap gap-2">
          {cursor.present ? (
            <Link
              className={buttonRecipe({ variant: "secondary" })}
              href={historyUrl}
            >
              {t("newest")}
            </Link>
          ) : null}
          {page?.nextCursor ? (
            <Link
              className={buttonRecipe({ variant: "secondary" })}
              href={`${historyUrl}?cursor=${encodeURIComponent(page.nextCursor)}`}
            >
              {t("older")}
            </Link>
          ) : null}
        </nav>
      ) : null}
    </section>
  );
}
