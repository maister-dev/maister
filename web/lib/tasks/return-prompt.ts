import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { Run } from "@/lib/db/schema";

import { and, eq } from "drizzle-orm";
import pino from "pino";

import { authorizeRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { runResults, taskLaunchIntents } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import { computeRetainedResultDigest } from "@/lib/run-results/retained-result-digest";

const log = pino({
  name: "task-return-for-corrections",
  level: process.env.LOG_LEVEL ?? "info",
});

function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  const buf = Buffer.from(value, "utf8").subarray(0, maxBytes - 3);

  return `${buf.toString("utf8").replace(/\uFFFD+$/u, "")}...`;
}

/**
 * ADR-255 / ADR-256 (P8/T42 / DAC-09): load the bounded, disclosure-verified
 * return-for-corrections context block for successor session prompt assembly
 * without mutating `tasks.prompt`.
 */
export async function loadApprovedReturnForCorrectionsPromptBlock(
  db: Db,
  run: Pick<
    Run,
    | "id"
    | "projectId"
    | "taskLaunchIntentId"
    | "createdByUserId"
    | "executionWitness"
  >,
): Promise<string | null> {
  const handoff = run.executionWitness?.predecessorHandoff;

  if (handoff?.kind !== "return_for_corrections") {
    return null;
  }

  const [intent] = run.taskLaunchIntentId
    ? await db
        .select()
        .from(taskLaunchIntents)
        .where(eq(taskLaunchIntents.id, run.taskLaunchIntentId))
    : [];
  const returnContext =
    intent?.settingsSnapshot.version === 2
      ? intent.settingsSnapshot.returnContext
      : undefined;

  if (!returnContext || returnContext.predecessorRunId !== handoff.predecessorRunId || !run.projectId) {
    throw new MaisterError("PRECONDITION", "Verified correction context is unavailable", {
      details: { reason: "return_context_missing" },
    });
  }
  const projectId = run.projectId;

  // Re-verify predecessor knowledge disclosure before injecting into prompt.
  const actorUserId = intent?.actorUserId ?? run.createdByUserId ?? null;

  if (!actorUserId) {
    throw new MaisterError(
      "UNAUTHORIZED",
      "Return-for-corrections successor requires a verified actor for predecessor disclosure",
      { details: { reason: "return_actor_missing" } },
    );
  }

  const priorResult = await db.transaction(async (tx) => {
    if (!(await lockProjectWriteGrant(tx, projectId, actorUserId, [
      "editTask", "launchRun", "readRepoFiles",
    ]))) throw new MaisterError("UNAUTHORIZED", "Correction context access was revoked");

    await authorizeRunKnowledgeDisclosure(
      tx, { kind: "user", userId: actorUserId }, returnContext.predecessorRunId,
    );
    if (returnContext.priorResultRevision === null && returnContext.priorResultSha256 === null)
      return null;
    const [retained] = returnContext.priorResultRevision
      ? await tx.select({
          value: runResults.value, validity: runResults.validity,
          revision: runResults.revision, schemaSha256: runResults.schemaSha256,
        }).from(runResults).where(and(
          eq(runResults.runId, returnContext.predecessorRunId),
          eq(runResults.revision, returnContext.priorResultRevision),
        )).for("share")
      : [];

    if (!retained || retained.validity !== "valid" || computeRetainedResultDigest({
      runId: returnContext.predecessorRunId,
      revision: retained.revision,
      schemaSha256: retained.schemaSha256,
      value: retained.value,
    }) !== returnContext.priorResultSha256) {
      log.warn({ runId: run.id, predecessorRunId: returnContext.predecessorRunId },
        "[FIX:DAC-09] retained result no longer matches the accepted correction");
      throw new MaisterError("CONFLICT", "The reviewed predecessor result changed or is unavailable", {
        details: { reason: "retained_result_changed" },
      });
    }

    return retained;
  });
  const priorSummary =
    priorResult?.validity === "valid" &&
    priorResult.value &&
    typeof priorResult.value === "object" &&
    !Array.isArray(priorResult.value) &&
    typeof (priorResult.value as Record<string, unknown>).summary === "string"
      ? String((priorResult.value as Record<string, unknown>).summary)
      : null;

  const lines: string[] = [
    "## Return for Corrections (Untrusted Reviewer Feedback)",
    `Predecessor Run: ${returnContext.predecessorRunId}`,
    `Starting seed: ${returnContext.seedKind}${returnContext.verifiedSeedSha ? ` (${returnContext.verifiedSeedSha.slice(0, 12)})` : ""}`,
  ];

  if (priorSummary) {
    lines.push(`Prior attempt summary: ${truncateUtf8(priorSummary, 1024)}`);
  }
  if (returnContext.formattedFeedback.trim().length > 0) {
    lines.push("", returnContext.formattedFeedback.trim());
  } else if (returnContext.instructions.trim().length > 0) {
    lines.push("", `Reviewer instructions:\n${returnContext.instructions.trim()}`);
  }

  lines.push(
    "",
    "Verify every finding independently against the current checkout before editing, apply the minimal correction, and run relevant verification checks.",
  );

  log.info(
    {
      runId: run.id,
      predecessorRunId: returnContext.predecessorRunId,
      seedKind: returnContext.seedKind,
      feedbackCount: returnContext.feedbackReferences.length,
    },
    "return-for-corrections prompt context verified and assembled",
  );

  return lines.join("\n");
}
