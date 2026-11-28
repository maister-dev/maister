"use server";

import { refresh } from "next/cache";
import pino from "pino";

import { getProjectConversations } from "./conversations";
import { setPersonalRunArchive, setWorkspaceMode } from "./preferences";
import type { ConversationPage } from "./conversations";
import type { ProductWorkspaceMode } from "./preferences";
import { isMaisterError } from "@/lib/errors";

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
