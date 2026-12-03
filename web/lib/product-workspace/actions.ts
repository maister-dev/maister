"use server";

import type {
  ArchivedProjectConversationGroup,
  ConversationPage,
} from "./conversations";
import type { ProductWorkspaceMode } from "./preferences";

import { refresh } from "next/cache";
import pino from "pino";

import {
  readPinnedProductArtifact,
  type ProductArtifactLink,
} from "./artifact-read";
import {
  getArchivedProjectConversations,
  getProjectConversations,
} from "./conversations";
import { setPersonalRunArchive, setWorkspaceMode } from "./preferences";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { authorizePeekRun } from "@/lib/runs/peek-read-model";
import { authorizeProjectScratchRun } from "@/lib/scratch-runs/visibility";

const log = pino({
  name: "product-workspace-actions",
  level: process.env.LOG_LEVEL ?? "info",
});

export async function changeWorkspaceMode(
  mode: ProductWorkspaceMode,
): Promise<boolean> {
  try {
    await setWorkspaceMode(mode);
    refresh();

    return true;
  } catch (error) {
    log.warn(
      { code: isMaisterError(error) ? error.code : "CRASH" },
      "workspace mode change failed",
    );

    return false;
  }
}

export async function readProjectConversations(
  projectId: string,
  archived: boolean,
  cursor?: string,
): Promise<ConversationPage | null> {
  try {
    return await getProjectConversations(projectId, archived, cursor);
  } catch (error) {
    log.warn(
      { projectId, code: isMaisterError(error) ? error.code : "CRASH" },
      "project conversation read failed",
    );

    return null;
  }
}

export async function readArchivedProjectConversations(): Promise<
  ArchivedProjectConversationGroup[] | null
> {
  try {
    return await getArchivedProjectConversations();
  } catch (error) {
    log.warn(
      { code: isMaisterError(error) ? error.code : "CRASH" },
      "archived project conversations read failed",
    );

    return null;
  }
}

export async function changePersonalArchive(
  runId: string,
  archived: boolean,
): Promise<boolean> {
  try {
    await setPersonalRunArchive(runId, archived);

    return true;
  } catch (error) {
    log.warn(
      { runId, code: isMaisterError(error) ? error.code : "CRASH" },
      "personal archive change failed",
    );

    return false;
  }
}

export async function lookupPinnedArtifact(
  runId: string,
  revisionId: string,
): Promise<ProductArtifactLink | null> {
  await requireActiveSession();
  try {
    if (runId.length > 128 || revisionId.length > 128) return null;

    return await readPinnedProductArtifact(runId, revisionId);
  } catch (error) {
    log.debug(
      { runId, code: isMaisterError(error) ? error.code : "CRASH" },
      "pinned result unavailable",
    );

    return null;
  }
}

export type ProductRunProject = Readonly<{ id: string; isOwn: boolean }>;

export async function readProductRunProject(
  runId: string,
): Promise<ProductRunProject | null> {
  try {
    const user = await requireActiveSession();

    if (typeof runId !== "string" || runId.length > 128) return null;
    const { run, canReadTranscript } = await authorizePeekRun(user.id, runId);

    if (
      !canReadTranscript ||
      run.companyId ||
      run.localPackageId ||
      !run.projectId
    ) {
      return null;
    }

    const isOwn =
      run.runKind === "scratch"
        ? (
            await authorizeProjectScratchRun(
              getDb(),
              runId,
              user.id,
              "readRepoFiles",
            )
          ).isOwn
        : run.createdByUserId === user.id;

    return { id: run.projectId, isOwn };
  } catch (error) {
    log.debug(
      { runId, code: isMaisterError(error) ? error.code : "CRASH" },
      "active conversation project unavailable",
    );

    return null;
  }
}
