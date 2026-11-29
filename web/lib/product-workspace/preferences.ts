import "server-only";

import { and, eq } from "drizzle-orm";
import { cache } from "react";
import pino from "pino";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { productRunArchives, users } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { authorizePeekRun } from "@/lib/runs/peek-read-model";

export type ProductWorkspaceMode = (typeof users.$inferSelect)["workspaceMode"];

const log = pino({
  name: "product-workspace-preferences",
  level: process.env.LOG_LEVEL ?? "info",
});

export const getWorkspaceMode = cache(
  async (userId: string): Promise<ProductWorkspaceMode> => {
    const [user] = await getDb()
      .select({ mode: users.workspaceMode })
      .from(users)
      .where(eq(users.id, userId));

    if (!user) throw new MaisterError("UNAUTHENTICATED", "Sign in required");

    return user.mode;
  },
);

export async function setWorkspaceMode(
  mode: ProductWorkspaceMode,
): Promise<void> {
  const user = await requireActiveSession();

  if (mode !== "engineering" && mode !== "product") {
    throw new MaisterError("CONFIG", "Invalid workspace mode");
  }

  const rows = await getDb()
    .update(users)
    .set({ workspaceMode: mode })
    .where(
      and(
        eq(users.id, user.id),
        eq(users.accountStatus, "active"),
        eq(users.mustChangePassword, false),
      ),
    )
    .returning({ id: users.id });

  if (!rows.length)
    throw new MaisterError("UNAUTHORIZED", "Account unavailable");
  log.info({ userId: user.id, mode }, "workspace mode saved");
}

export async function setPersonalRunArchive(
  runId: string,
  archived: boolean,
): Promise<void> {
  const user = await requireActiveSession();

  if (
    typeof archived !== "boolean" ||
    typeof runId !== "string" ||
    runId.length > 128
  ) {
    throw new MaisterError("CONFIG", "Invalid conversation archive request");
  }
  const access = await authorizePeekRun(user.id, runId);

  if (!access.run.projectId || !access.canReadTranscript) {
    throw new MaisterError("UNAUTHORIZED", "Conversation unavailable");
  }

  const db = getDb();
  const changed = archived
    ? await db
        .insert(productRunArchives)
        .values({ userId: user.id, runId })
        .onConflictDoNothing()
        .returning({ runId: productRunArchives.runId })
    : await db
        .delete(productRunArchives)
        .where(
          and(
            eq(productRunArchives.userId, user.id),
            eq(productRunArchives.runId, runId),
          ),
        )
        .returning({ runId: productRunArchives.runId });
  const fields = {
    userId: user.id,
    projectId: access.run.projectId,
    runId,
    archived,
  };

  if (changed.length > 0)
    log.info(fields, "personal conversation archive changed");
  else log.debug(fields, "personal conversation archive unchanged");
}
