import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type {
  ProjectAgentWorkFilters,
  ProjectAgentWorkItem,
  ProjectAgentWorkPage,
} from "./work-history-contract";
import type { WorkCandidate, WorkHistoryWindow } from "./work-history-query";
import type { WorkCursorPosition } from "./work-cursor";

import { sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { requireAgentWorkAccess } from "./activity-access";
import { utcTimestamp } from "./activity-queries";
import { decodeWorkCursor, encodeWorkCursor } from "./work-cursor";
import {
  PROJECT_AGENT_WORK_DELIVERIES,
  PROJECT_AGENT_WORK_OUTCOMES,
  PROJECT_AGENT_WORK_ROLES,
} from "./work-history-contract";
import {
  WORK_BATCH_LIMIT,
  guardedWorkRunsSql,
  projectAgentWorkBatchSql,
} from "./work-history-query";
import { authorizedWorkRunIds } from "./work-history-sources";

import { resolveKnowledgePrincipal } from "@/lib/brain/knowledge-access";
import { MaisterError } from "@/lib/errors";

const log = pino({
  name: "agent-work",
  level: process.env.LOG_LEVEL ?? "info",
});

// Compare fractional seconds beyond JS Date precision before passing a
// half-open range through to PostgreSQL.
function precedes(from: string, to: string): boolean {
  const delta = Date.parse(from) - Date.parse(to);

  if (delta !== 0) return delta < 0;
  const fraction = (value: string): string =>
    (value.match(/\.(\d+)/)?.[1] ?? "").padEnd(6, "0");

  return fraction(from) < fraction(to);
}

const instant = z.iso
  .datetime({ offset: true })
  .refine(
    (value) => !value.startsWith("0000-") && !/[+-](?:1[6-9]|2\d):/.test(value),
  );

export const projectAgentWorkFiltersSchema = z
  .strictObject({
    query: z
      .string()
      .trim()
      .min(1)
      .refine((value) => !value.includes("\0") && [...value].length <= 256)
      .optional(),
    role: z.enum(PROJECT_AGENT_WORK_ROLES).optional(),
    outcome: z.enum(PROJECT_AGENT_WORK_OUTCOMES).optional(),
    delivery: z.enum(PROJECT_AGENT_WORK_DELIVERIES).optional(),
    from: instant.optional(),
    to: instant.optional(),
    limit: z.number().int().min(1).max(100).default(25),
    cursor: z.string().min(1).max(2048).optional(),
  })
  .refine(({ from, to }) => !from || !to || precedes(from, to));

type WorkScope = { projectId: string; agentId: string; userId: string };
type WorkSearch = WorkScope & { filters: ProjectAgentWorkFilters };

function parseFilters(input: ProjectAgentWorkFilters): ProjectAgentWorkFilters {
  const parsed = projectAgentWorkFiltersSchema.safeParse(input);

  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  const reason =
    issue.path[0] === "cursor"
      ? "invalid_cursor"
      : issue.code === "unrecognized_keys"
        ? "unknown_field"
        : "invalid_body";

  log.warn({ reason }, "Rejected agent work filters");
  throw new MaisterError("CONFIG", "Invalid work filters", {
    details: { reason },
  });
}

async function highWater(db: Db): Promise<string> {
  const { rows } = await db.execute<{ at: string }>(
    sql`SELECT ${utcTimestamp(sql`clock_timestamp()`)} AS at`,
  );

  return rows[0].at;
}

/** A governed Run cannot influence a group, a cursor, or a match without a current grant. */
async function guardedGrants(
  tx: Db,
  input: WorkHistoryWindow,
): Promise<readonly string[] | null> {
  if (!input.canReadRepoFiles) return [];
  const ids: string[] = [];
  const identity = await resolveKnowledgePrincipal(
    tx,
    { kind: "user", userId: input.userId },
    "knowledge:read",
  );

  for (let batch = 0; batch < WORK_BATCH_LIMIT; batch++) {
    const { rows } = await tx.execute<{ id: string; hasMore: boolean }>(
      guardedWorkRunsSql(input, identity, ids.at(-1)),
    );

    ids.push(...rows.map(({ id }) => id));
    if (!rows.at(-1)?.hasMore)
      return [...(await authorizedWorkRunIds(tx, input.userId, ids))];
  }

  return null;
}

const limitedPage = (): ProjectAgentWorkPage => ({
  items: [],
  nextCursor: null,
  limitation: "scan_budget",
});

async function page(
  tx: Db,
  input: WorkHistoryWindow,
  before?: WorkCursorPosition,
): Promise<ProjectAgentWorkPage> {
  const allowedRunIds = await guardedGrants(tx, input);

  if (!allowedRunIds) return limitedPage();
  const { projectId, userId, agentId, filters, highWater } = input;
  const limit = filters.limit ?? 25;
  const items: ProjectAgentWorkItem[] = [];
  let boundary = before;

  for (let batch = 1; batch <= WORK_BATCH_LIMIT; batch++) {
    const { rows } = await tx.execute<WorkCandidate>(
      projectAgentWorkBatchSql({ ...input, allowedRunIds, before: boundary }),
    );

    for (const { matches, hasMore: _, ...item } of rows) {
      if (!matches) continue;
      if (items.length === limit) {
        const last = items[limit - 1];

        return {
          items,
          nextCursor: encodeWorkCursor(
            { projectId, userId, agentId, filters },
            { highWater, at: last.lastActivityAt, id: last.taskId },
          ),
          limitation: null,
        };
      }
      items.push(item);
    }
    const last = rows.at(-1);

    if (!last?.hasMore) return { items, nextCursor: null, limitation: null };
    boundary = { highWater, at: last.lastActivityAt, id: last.taskId };
  }

  return { items, nextCursor: null, limitation: "scan_budget" };
}

export async function searchProjectAgentWork(
  db: Db,
  input: WorkSearch,
): Promise<ProjectAgentWorkPage> {
  const start = performance.now();
  const result = await db.transaction(async (tx) => {
    const access = await requireAgentWorkAccess(tx, input);
    const filters = parseFilters(input.filters);
    const scope = { ...input, filters };
    let before: WorkCursorPosition | undefined;

    if (filters.cursor !== undefined) {
      try {
        before = decodeWorkCursor(scope, filters.cursor);
      } catch (error) {
        log.warn({ reason: "invalid_cursor" }, "Rejected agent work cursor");
        throw error;
      }
    }

    return page(
      tx,
      {
        ...scope,
        ...access,
        highWater: before?.highWater ?? (await highWater(tx)),
      },
      before,
    );
  });

  log.debug(
    {
      elapsedMs: Math.round(performance.now() - start),
      returned: result.items.length,
      roles: [...new Set(result.items.flatMap((item) => item.roles))],
      limitation: result.limitation,
    },
    "Read project agent work page",
  );

  return result;
}

export async function findProjectAgentWorkItem(
  db: Db,
  input: WorkScope & { taskId: string },
): Promise<ProjectAgentWorkItem | null> {
  return db.transaction(async (tx) => {
    const access = await requireAgentWorkAccess(tx, input);

    if (!access.canReadRepoFiles) return null;
    const result = await page(tx, {
      ...input,
      ...access,
      highWater: await highWater(tx),
      filters: {},
    });

    return result.items[0] ?? null;
  });
}
