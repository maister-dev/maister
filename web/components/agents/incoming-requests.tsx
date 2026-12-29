import type { ReactElement } from "react";

import { getTranslations } from "next-intl/server";
import Link from "next/link";

import { ListFilterControls } from "@/components/filters/list-filter-controls";
import { NumberedPagination } from "@/components/navigation/numbered-pagination";
import {
  getIncomingRequests,
  incomingStates,
  type IncomingFilter,
} from "@/lib/queries/incoming";

export async function IncomingRequests({
  projectId,
  slug,
  taskKey,
  page,
  state,
}: {
  projectId: string;
  slug: string;
  taskKey: string;
  page: number;
  state?: IncomingFilter;
}): Promise<ReactElement> {
  const t = await getTranslations("taskQualification");
  const common = await getTranslations("common");
  const result = await getIncomingRequests(projectId, page, state);
  const url = (number: number): string =>
    `/projects/${slug}?${new URLSearchParams({ tab: "incoming", page: String(number), ...(state ? { incoming_state: state } : {}) })}`;

  return (
    <section className="space-y-4" data-testid="incoming-requests">
      <h2 className="text-xl font-semibold">{t("incoming")}</h2>
      <p className="text-sm text-mute">{t("incomingHint")}</p>
      <ListFilterControls
        applied={{ incoming_state: state ?? "" }}
        label={t("filter")}
        preserveParams={["tab"]}
        selects={[
          {
            key: "incoming_state",
            label: t("filter"),
            options: [
              { value: "", label: t("allIncoming") },
              ...incomingStates.map((value) => ({
                value,
                label: t(`decision.${value}`),
              })),
            ],
          },
        ]}
      />
      {result.items.length ? (
        <ul className="divide-y divide-line rounded-xl border border-line bg-paper">
          {result.items.map((item) => (
            <li
              key={item.id}
              className="space-y-2 p-4"
              data-testid="incoming-request"
            >
              <Link
                className="font-semibold underline"
                href={`/projects/${slug}/tasks/${item.number}`}
              >
                {taskKey}-{item.number} · {item.title}
              </Link>
              <p className="text-sm text-mute">
                {t(`decision.${item.qualification.decision ?? "unassessed"}`)} ·{" "}
                {t(`freshness.${item.qualification.freshness}`)}
              </p>
              {item.qualification.candidate ? (
                <p className="text-xs text-mute">
                  {t(
                    `publication.${item.qualification.candidate.publicationState}`,
                  )}
                </p>
              ) : null}
              {item.qualification.proposedRouting ? (
                <p
                  className="text-xs text-mute"
                  data-testid="incoming-request-routing"
                >
                  {t(
                    `routing.status.${item.qualification.routingStatus ?? "proposed"}`,
                  )}{" "}
                  ·{" "}
                  {t(
                    `routing.targetKind.${item.qualification.proposedRouting.targetKind}`,
                  )}
                  :{" "}
                  <span className="font-mono">
                    {item.qualification.proposedRouting.targetKind === "agent"
                      ? (item.qualification.proposedRouting.agentLabel ??
                        item.qualification.proposedRouting.attachmentId ??
                        "—")
                      : (item.qualification.proposedRouting.flowLabel ??
                        item.qualification.proposedRouting.flowId ??
                        "—")}
                  </span>
                  {item.qualification.proposedRouting.staleReason
                    ? ` · ${t(`routing.stale.${item.qualification.proposedRouting.staleReason}`)}`
                    : ""}
                </p>
              ) : null}
              {item.qualification.nextActions.length ? (
                <ul className="list-disc pl-5 text-sm">
                  {item.qualification.nextActions.map((action, index) => (
                    <li key={index}>{action}</li>
                  ))}
                </ul>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="rounded-xl border border-dashed border-line p-6 text-sm text-mute">
          {t("empty")}
        </p>
      )}
      <NumberedPagination
        currentPage={result.page}
        hrefForPage={url}
        labels={{
          ariaLabel: t("pages"),
          next: common("nextPage"),
          page: common.raw("pageNumber"),
          previous: common("previousPage"),
        }}
        pageCount={result.pageCount}
      />
    </section>
  );
}
