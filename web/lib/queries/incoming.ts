import "server-only";

import { and, count, desc, eq, sql } from "drizzle-orm";

import { getDb } from "@/lib/db/client";
import { tasks, taskQualifications } from "@/lib/db/schema";
import { incomingWorkPredicate } from "@/lib/tasks/qualification-predicates";
import {
  getTaskQualificationSummaries,
  type TaskQualificationSummary,
} from "@/lib/tasks/qualification-queries";
import { MaisterError } from "@/lib/errors";
import { resolveOffsetPage } from "@/lib/numbered-page";

export const incomingStates = [
  "unassessed",
  "needs_information",
  "needs_review",
  "not_actionable",
] as const;
export const maxIncomingPages = 1000;
const pageSize = 25;

export type IncomingFilter = (typeof incomingStates)[number];
export type IncomingRequest = {
  id: string;
  number: number;
  title: string;
  qualification: TaskQualificationSummary;
};
export async function getIncomingRequests(
  projectId: string,
  page: number,
  state?: IncomingFilter,
): Promise<{
  items: IncomingRequest[];
  total: number;
  page: number;
  pageCount: number;
}> {
  if (!Number.isSafeInteger(page) || page < 1 || page > maxIncomingPages)
    throw new MaisterError(
      "CONFIG",
      "Incoming page must be between 1 and 1000",
    );
  const currentQualification = and(
    eq(taskQualifications.id, tasks.currentQualificationId),
    eq(taskQualifications.inputRevision, tasks.qualificationInputRevision),
    eq(taskQualifications.publicationState, "accepted"),
  );
  const selection = and(
    eq(tasks.projectId, projectId),
    incomingWorkPredicate(),
    state === "unassessed"
      ? sql`${taskQualifications.id} IS NULL`
      : state
        ? sql`${taskQualifications.value}->>'decision'=${state}`
        : undefined,
  );

  return getDb().transaction(
    async (tx) => {
      const [match] = await tx
        .select({ total: count() })
        .from(tasks)
        .leftJoin(taskQualifications, currentQualification)
        .where(selection);
      const total = match!.total;
      const { page: selectedPage, pageCount } = resolveOffsetPage(
        page,
        total,
        pageSize,
        maxIncomingPages,
      );
      const rows = total
        ? await tx
            .select({ id: tasks.id, number: tasks.number, title: tasks.title })
            .from(tasks)
            .leftJoin(taskQualifications, currentQualification)
            .where(selection)
            .orderBy(desc(tasks.createdAt), desc(tasks.id))
            .limit(pageSize)
            .offset((selectedPage - 1) * pageSize)
        : [];
      const summaries = await getTaskQualificationSummaries(
        tx,
        rows.map((row) => row.id),
      );

      return {
        items: rows.map((row) => {
          const qualification = summaries.get(row.id);

          if (!qualification)
            throw new MaisterError(
              "PRECONDITION",
              "Incoming qualification is unavailable",
            );

          return { ...row, qualification };
        }),
        total,
        page: selectedPage,
        pageCount,
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
