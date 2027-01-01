import "server-only";

import type { StoredIsolationDecision } from "@/lib/db/isolation-storage-types";
import type { Db } from "./db";

import { eq } from "drizzle-orm";

import { executionHosts } from "@/lib/db/schema";
import { requireProtectedRunnerReadiness } from "@/lib/execution-isolation/preflight";

import { isConversationIsolationPolicy } from "../../../runtime/conversation-session";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";

import { readQualifiedIsolationCapability } from "./capability-evidence";
import { usesConversationWorkspace } from "./workspace-prep-predicates";
import { isolationCreateUnavailable } from "./session-isolation-predecessor";

export function conversationWorkspacePayload(runId: string) {
  const mode = "emptyDirectory";

  return {
    mode,
    inputDigest: workspaceEvidenceDigest({ mode, runId }),
  } as const;
}

/** A successful provider probe is insufficient without matching live process isolation. */
export async function requireConversationHostIsolation(
  db: Db,
  hostId: string,
  slot: StoredIsolationDecision,
) {
  if (
    !slot.required ||
    slot.slot !== "default" ||
    !slot.runnerId ||
    !isConversationIsolationPolicy(slot.policy)
  )
    isolationCreateUnavailable();
  const [host] = await db
    .select()
    .from(executionHosts)
    .where(eq(executionHosts.id, hostId));

  if (
    !host ||
    host.kind !== "local_direct" ||
    !usesConversationWorkspace(host) ||
    host.transport.kind !== "local_direct"
  )
    isolationCreateUnavailable();
  const evidence = readQualifiedIsolationCapability(host, null);

  if (
    !evidence ||
    evidence.capability.driver !== "linux_bwrap" ||
    evidence.capability.os !== "linux"
  )
    isolationCreateUnavailable();
  await requireProtectedRunnerReadiness(db, host, {
    isolation: { slots: [slot], workspace: null },
    runnerIds: [slot.runnerId],
  });

  return { host, evidence };
}
