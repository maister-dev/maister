import type { ReactElement } from "react";

import pino from "pino";

import { requireProjectAction } from "@/lib/authz";
import { isMaisterError } from "@/lib/errors";
import { getPlatformStatus } from "@/lib/execution-host";
import { getBoardData } from "@/lib/queries/board";
import { NativeProjectBoard } from "@/components/board/native-project-board";

import { BoardRetry } from "./board-disclosure";

const log = pino({
  name: "product-deferred-board",
  level: process.env.LOG_LEVEL ?? "info",
});

export async function DeferredProjectBoard({
  projectId,
  slug,
}: {
  projectId: string;
  slug: string;
}): Promise<ReactElement> {
  const started = performance.now();
  try {
    const access = await requireProjectAction(projectId, "readBoard");
    log.debug({ projectId }, "product board load started");
    const [data, platformStatus] = await Promise.all([
      getBoardData(projectId),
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
    return (
      <NativeProjectBoard
        data={data}
        slug={slug}
        canAct={access.role !== "viewer"}
        platformStatus={platformStatus}
      />
    );
  } catch (error) {
    log.warn(
      { projectId, code: isMaisterError(error) ? error.code : "CRASH" },
      "product board load failed",
    );
    return <BoardRetry />;
  }
}
