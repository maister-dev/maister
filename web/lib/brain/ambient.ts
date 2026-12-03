import "server-only";

import type { BrainAmbientEntry } from "@/lib/flows/graph/run-context";
import type { OpenAiCompatibleClient } from "./openai-compatible";
import type { recall } from "./recall";

import { type SQL } from "drizzle-orm";
import pino from "pino";

import { resolveAmbientMemoryEnabled } from "./ambient-config";
import {
  assembleAmbientMemoryContext,
  assertAmbientDeliveryCanBeOmitted,
  loadRetainedAmbientContext,
  type AssembleAmbientContextInput,
  isAmbientNegativeCached,
  markAmbientFailure,
  resetAmbientFailureCache,
} from "./ambient-context";
import { isProjectBrainEnabled } from "./guard";
import { usesNativeKnowledgeTransport } from "./knowledge-execution-access";
import { BRAIN_POLICY } from "./policy";

import { isMaisterError } from "@/lib/errors";

const log = pino({
  name: "brain:ambient",
  level: process.env.LOG_LEVEL ?? "info",
});

type AmbientDb = {
  execute(query: SQL): Promise<{ rows: Array<Record<string, unknown>> }>;
  transaction?<T>(fn: (tx: AmbientDb) => Promise<T>): Promise<T>;
};

export const AMBIENT_FAILURE_TTL_MS = BRAIN_POLICY.ambientFailureTtlMs;

export function resetAmbientCache(): void {
  resetAmbientFailureCache();
}

export interface AmbientArgs {
  db: AmbientDb;
  projectId: string;
  brainContext: boolean | null;
  taskTitle: string;
  taskPrompt: string;
  runId: string;
  nodeAttemptId?: string | null;
  client?: OpenAiCompatibleClient;
  nowMs?: number;
}

export async function getAmbientBrainProjection(
  args: AmbientArgs,
): Promise<BrainAmbientEntry[] | undefined> {
  const nowMs = args.nowMs ?? Date.now();

  const failureKey = JSON.stringify([
    "run_projection",
    args.projectId,
    args.runId,
  ]);

  try {
    if (await usesNativeKnowledgeTransport(args.db, args.runId))
      return undefined;

    const policy = await resolveAmbientMemoryEnabled(args.db, {
      projectId: args.projectId,
      runOverride: args.brainContext,
    });

    const query = `${args.taskTitle}\n${args.taskPrompt}`.trim();
    const anchor = {
      surface: "flow" as const,
      projectId: args.projectId,
      runId: args.runId,
      nodeAttemptId: args.nodeAttemptId ?? null,
    };

    if (
      !policy.effective ||
      !(await isProjectBrainEnabled(args.db, args.projectId)) ||
      !query
    ) {
      await assertAmbientDeliveryCanBeOmitted(args.db, anchor, query);
      return undefined;
    }
    const input: AssembleAmbientContextInput = {
      db: args.db,
      anchor,
      actor: { type: "system", id: args.runId },
      queryText: query,
      maxFacts: BRAIN_POLICY.ambientK,
      projectScopes: [{ projectId: args.projectId }],
      client: args.client,
      nowMs,
    };
    const bundle = isAmbientNegativeCached(failureKey, nowMs)
      ? await loadRetainedAmbientContext(input)
      : await assembleAmbientMemoryContext(input);

    if (!bundle?.facts.length) return undefined;

    return bundle.facts.map((fact) => ({
      kind: fact.kind,
      title: fact.title,
      content: fact.excerpt,
      confidence: BRAIN_POLICY.ambientMinConfidence,
      tags: fact.chunkId ? ["indexed"] : [],
    }));
  } catch (err) {
    if (
      isMaisterError(err) &&
      err.details?.reason === "ambient_snapshot_replay_conflict"
    )
      throw err;
    markAmbientFailure(failureKey, nowMs);
    log.warn(
      {
        code: isMaisterError(err) ? err.code : "UNKNOWN",
        runId: args.runId,
      },
      "[AmbientContext.projection] ambient brain recall failed (best-effort)",
    );

    return undefined;
  }
}

export function selectAmbientItems<
  T extends Awaited<ReturnType<typeof recall>>[number],
>(items: T[]): T[] {
  const owned = items.filter((item) => item.tier === "owned");

  if (owned.length >= BRAIN_POLICY.ambientK) {
    return owned.slice(0, BRAIN_POLICY.ambientK);
  }

  const indexed = items
    .filter(
      (item) =>
        item.tier === "indexed" &&
        item.score >= BRAIN_POLICY.ambientIndexedMinScore,
    )
    .slice(0, BRAIN_POLICY.ambientIndexedMax);

  return [...owned, ...indexed].slice(0, BRAIN_POLICY.ambientK);
}
