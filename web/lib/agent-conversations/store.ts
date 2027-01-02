import "server-only";

import type { RunnerResolution } from "@/lib/acp-runners/resolve";
import type { AgentActivitySnapshot } from "@/lib/agents/activity-types";
import type { ProjectAgentProfileSnapshot } from "@/lib/agents/project-instance-profile";
import type { ExecutionDbTransaction } from "@/lib/execution-host/db";
import type { ContextManifest, ConversationEnvelope } from "./inputs";

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { contextManifest, conversationEnvelope } from "./inputs";

import { ADAPTER_IDS } from "@/lib/acp-runners/adapter-support";
import { defaultRunSessionValues } from "@/lib/acp-runners/resolve";
import {
  projectAgentConversations,
  projectAgentConversationTurns,
  runs,
  runSessions,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";

const log = pino({
  name: "private-agent-store",
  level: process.env.LOG_LEVEL ?? "info",
});

export type PrivateTurnAdmission = Readonly<{
  ownerUserId: string;
  projectId: string;
  sourceAgentId: string;
  agentLinkId: string;
  activity: AgentActivitySnapshot;
  profile: ProjectAgentProfileSnapshot;
  configuration: Record<string, unknown> | null;
  resolution: RunnerResolution;
  envelope: ConversationEnvelope;
  manifest: ContextManifest;
  receipt: { key: string; digest: string };
}>;

export type PrivateTurnIdentity = {
  conversationId: string;
  runId: string;
  sessionId: string;
};

export type TurnPosition = {
  conversationId: string;
  ordinal: number;
  priorTurnRunId: string | null;
  retryOfTurnRunId: string | null;
};

/** The caller locks the thread and checks its version and the preview before appending. */
export async function bindPrivateTurn(
  tx: ExecutionDbTransaction,
  input: PrivateTurnAdmission,
  position: TurnPosition,
): Promise<PrivateTurnIdentity> {
  const {
    ownerUserId,
    projectId,
    sourceAgentId,
    agentLinkId,
    resolution,
    activity,
    profile,
  } = input;
  const decision = resolution.isolationDecision;
  const envelope = conversationEnvelope.parse(input.envelope);
  const manifest = contextManifest.parse(input.manifest);

  if (
    !decision?.required ||
    decision.slot !== "default" ||
    decision.policy.workspace !== "none" ||
    decision.runnerId !== resolution.runnerSnapshot.id ||
    resolution.runnerId !== decision.runnerId ||
    profile.agentId !== sourceAgentId ||
    activity.agentId !== sourceAgentId ||
    profile.packageInstallId !== activity.packageInstallId
  ) {
    log.error(
      { reason: "private_turn_binding_invalid" },
      "Rejected inconsistent conversation admission",
    );
    throw new MaisterError("PRECONDITION", "Invalid conversation admission", {
      details: { reason: "profile_unqualified" },
    });
  }
  const { conversationId, ordinal } = position;
  const runId = randomUUID();
  const sessionId = randomUUID();
  const session = defaultRunSessionValues(runId, resolution);

  await tx.insert(runs).values({
    id: runId,
    projectId,
    createdByUserId: ownerUserId,
    agentConversationId: conversationId,
    runKind: "agent",
    agentKind: "code_delivery",
    agentId: sourceAgentId,
    sourceAgentId,
    agentLinkId,
    agentWorkspace: "none",
    flowVersion: "agent",
    flowRevision: "manual",
    triggerSource: "manual",
    persistent: false,
    status: "Pending",
    brainContext: false,
    agentActivitySnapshot: activity,
    projectAgentProfile: profile,
    agentConfig: input.configuration,
    launchedAt: sql`now()`,
    activitySortAt: sql`now()`,
    activityTimestampProvenance: "launch",
    isolationCaptureVersion: 1,
    isolationDecisions: { slots: [decision], workspace: null },
  });
  await tx.insert(runSessions).values({
    ...session,
    id: sessionId,
    capabilityAgent: z.enum(ADAPTER_IDS).parse(session.capabilityAgent),
  });
  await tx.insert(projectAgentConversationTurns).values({
    runId,
    ...position,
    requestKey: input.receipt.key,
    requestDigest: input.receipt.digest,
    requestEnvelope: envelope,
    contextManifest: manifest,
    disposition: "queued",
    queueDeadlineAt: sql`now() + interval '15 minutes'`,
  });
  log.info(
    { ordinal, sourceCount: manifest.sources.length, state: "queued" },
    "Bound private turn to Pending Run",
  );

  return { conversationId, runId, sessionId };
}

/** Create the immutable ownership receipt and first Run in the caller's transaction. */
export async function insertPrivateTurn(
  tx: ExecutionDbTransaction,
  input: PrivateTurnAdmission,
): Promise<PrivateTurnIdentity> {
  const { ownerUserId, projectId, sourceAgentId, agentLinkId, receipt } = input;
  const conversationId = randomUUID();

  await tx.insert(projectAgentConversations).values({
    id: conversationId,
    projectId,
    ownerUserId,
    sourceAgentId,
    agentLinkId,
    creationKey: receipt.key,
    creationDigest: receipt.digest,
  });
  return bindPrivateTurn(tx, input, {
    conversationId,
    ordinal: 1,
    priorTurnRunId: null,
    retryOfTurnRunId: null,
  });
}
