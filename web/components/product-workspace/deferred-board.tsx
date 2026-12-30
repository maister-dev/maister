import type { ReactElement } from "react";

import pino from "pino";

import { BoardRetry } from "./board-disclosure";

import { requireProjectAction } from "@/lib/authz";
import { isMaisterError } from "@/lib/errors";
import { getPlatformStatus } from "@/lib/execution-host/platform-status";
import { getBoardData } from "@/lib/queries/board";
import { NativeProjectBoard } from "@/components/board/native-project-board";

const log = pino({
  name: "product-deferred-board",
  level: process.env.LOG_LEVEL ?? "info",
});

async function readDeferredBoard(projectId: string) {
  const started = performance.now();

  try {
    const access = await requireProjectAction(projectId, "readBoard");

    log.debug({ projectId }, "product board load started");
    const [data, platformStatus] = await Promise.all([
      getBoardData(projectId, access.user.id),
      getPlatformStatus(),
    ]);

    log.debug(
      {
        projectId,
        taskCount: data.totalTasks,
        durationMs: performance.now() - started,
      },
      "product board load complete",
    );

    return { data, platformStatus, canAct: access.role !== "viewer" };
  } catch (error) {
    log.warn(
      { projectId, code: isMaisterError(error) ? error.code : "CRASH" },
      "product board load failed",
    );

    return null;
  }
}

export async function DeferredProjectBoard({
  projectId,
  slug,
}: {
  projectId: string;
  slug: string;
}): Promise<ReactElement> {
  const board = await readDeferredBoard(projectId);

  if (!board) return <BoardRetry />;

  return <NativeProjectBoard {...board} slug={slug} />;
}
