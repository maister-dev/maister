import "server-only";

import type { ProjectAgentWorkFilters } from "./work-history-contract";

import { z } from "zod";

import { MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import {
  InvalidKeysetCursorError,
  parseCursorPayload,
  signCursorPayload,
} from "@/lib/keyset-cursor";

const cursorLifetimeMs = 15 * 60_000;
const timestamp = z.string().datetime({ precision: 6 });
const positionSchema = z
  .strictObject({
    highWater: timestamp,
    at: timestamp.nullable(),
    id: z.string().min(1).max(256),
  })
  .refine(({ at, highWater }) => at === null || at <= highWater);

export type WorkCursorPosition = Readonly<z.infer<typeof positionSchema>>;
export type WorkCursorScope = Readonly<
  {
    projectId: string;
    agentId: string;
    userId: string;
    filters?: ProjectAgentWorkFilters;
  } & (
    | { kind?: "tasks"; taskId?: never }
    | { kind: "assignments" | "attempts" | "closures"; taskId: string }
  )
>;

function namespace(scope: WorkCursorScope): string {
  const { cursor: _, limit = 25, ...filters } = scope.filters ?? {};
  const digest = contentDigest({
    projectId: scope.projectId,
    agentId: scope.agentId,
    userId: scope.userId,
    kind: scope.kind ?? "tasks",
    taskId: scope.taskId,
    filters,
    limit,
  });

  return `maister.project-agent-work.v1:${digest}`;
}

function invalidCursor(): MaisterError {
  return new MaisterError("CONFIG", "Invalid work history cursor", {
    details: { reason: "invalid_cursor" },
  });
}

export function encodeWorkCursor(
  scope: WorkCursorScope,
  position: WorkCursorPosition,
): string {
  return signCursorPayload(namespace(scope), positionSchema.parse(position));
}

export function decodeWorkCursor(
  scope: WorkCursorScope,
  raw: string,
): WorkCursorPosition {
  try {
    const parsed = positionSchema.safeParse(
      parseCursorPayload(namespace(scope), raw),
    );

    if (
      !parsed.success ||
      Date.parse(parsed.data.highWater) + cursorLifetimeMs <= Date.now()
    )
      throw invalidCursor();

    return parsed.data;
  } catch (error) {
    if (error instanceof InvalidKeysetCursorError) throw invalidCursor();
    throw error;
  }
}
