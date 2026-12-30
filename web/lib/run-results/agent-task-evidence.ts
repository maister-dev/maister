import "server-only";

import type { SqlTransaction } from "@/lib/db/sql-types";
import type { KnowledgeAccessWalk } from "@/lib/brain/knowledge-restrictions";
import type { AgentResultDecision } from "./agent-result";
import type { RunResultContract } from "./types";

import { sql } from "drizzle-orm";
import pino from "pino";

import {
  agentTaskResultV1Schema,
  isAgentTaskContract,
} from "./agent-task-schema";

import { resolveRunKnowledgePrincipal } from "@/lib/brain/knowledge-execution-access";
import { authorizeRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import {
  inspectKnowledgeEvidenceReference,
  matchesReferenceWitness,
} from "@/lib/brain/knowledge-reference";
import { contentDigest } from "@/lib/evaluations/digest";
import { isMaisterError, MaisterError } from "@/lib/errors";

const log = pino({
  name: "agent-task-evidence",
  level: process.env.LOG_LEVEL ?? "info",
});

const OBSERVED_VERIFICATION_ARTIFACT_KINDS = [
  "test_report",
  "lint_report",
  "ai_judgment",
  "mutation_report",
] as const;

/**
 * Atomically validate every retained artifact, observed verification, and
 * evidence reference claimed in a standalone `agent_task` result against
 * server-owned records inside the finalization transaction.
 */
export async function validateAgentTaskEvidenceReferences(
  tx: SqlTransaction,
  runId: string,
  contract: RunResultContract | null,
  decision: AgentResultDecision,
): Promise<AgentResultDecision> {
  if (decision.kind !== "valid" || !isAgentTaskContract(contract)) {
    return decision;
  }

  const parsed = agentTaskResultV1Schema.safeParse(decision.value);

  if (!parsed.success) {
    return {
      kind: "invalid",
      reason: "schema_mismatch",
      message: "Standalone agent_task result failed schema validation",
    };
  }

  const result = parsed.data;
  const observedChecks = result.verification.observedChecks ?? [];
  const evidenceRefs = result.evidenceReferences ?? [];

  if (observedChecks.length === 0 && evidenceRefs.length === 0) {
    return decision;
  }

  // 1. Validate observedChecks against server-recorded verification artifacts on this Run.
  if (observedChecks.length > 0) {
    const ids = [...new Set(observedChecks.map((check) => check.verificationId))];
    const recorded = (
      await tx.execute(sql`
        SELECT id
        FROM artifact_instances
        WHERE run_id = ${runId}
          AND validity = 'current'
          AND kind IN (${sql.join(
            OBSERVED_VERIFICATION_ARTIFACT_KINDS.map((kind) => sql`${kind}`),
            sql`, `,
          )})
          AND id IN (${sql.join(
            ids.map((id) => sql`${id}`),
            sql`, `,
          )})
      `)
    ).rows as Array<{ id: string }>;
    const validIds = new Set(recorded.map((row) => row.id));
    const missing = ids.find((id) => !validIds.has(id));

    if (missing) {
      log.warn(
        { runId, verificationId: missing },
        "agent_task observedCheck verification artifact missing or invalid",
      );

      return {
        kind: "invalid",
        reason: "reference_invalid",
        message: `Observed verification "${missing}" is not a recorded current verification artifact for this run`,
      };
    }
  }

  // 2. Validate artifact references against retained artifact_instances for this Run.
  const artifactRefs = evidenceRefs.filter((ref) => ref.kind === "artifact");

  if (artifactRefs.length > 0) {
    const ids = [...new Set(artifactRefs.map((ref) => ref.artifactId))];
    const rows = (
      await tx.execute(sql`
        SELECT id, hash, validity
        FROM artifact_instances
        WHERE run_id = ${runId}
          AND id IN (${sql.join(
            ids.map((id) => sql`${id}`),
            sql`, `,
          )})
      `)
    ).rows as Array<{ id: string; hash: string | null; validity: string }>;
    const byId = new Map(rows.map((row) => [row.id, row]));

    for (const ref of artifactRefs) {
      const row = byId.get(ref.artifactId);

      if (!row || row.validity !== "current") {
        log.warn(
          { runId, artifactId: ref.artifactId },
          "agent_task artifact evidence reference missing or non-current",
        );

        return {
          kind: "invalid",
          reason: "reference_invalid",
          message: `Referenced artifact "${ref.artifactId}" does not exist as a current retained artifact on this run`,
        };
      }
      if (ref.sha256 !== undefined && row.hash !== ref.sha256) {
        log.warn(
          { runId, artifactId: ref.artifactId },
          "agent_task artifact evidence hash mismatch",
        );

        return {
          kind: "invalid",
          reason: "reference_invalid",
          message: `Referenced artifact "${ref.artifactId}" hash does not match the retained artifact digest`,
        };
      }
    }
  }

  // 3. Validate knowledge / witness / result references against live principal & project ownership.
  const nonArtifactRefs = evidenceRefs.filter((ref) => ref.kind !== "artifact");

  if (nonArtifactRefs.length > 0) {
    const runRow = (
      await tx.execute(sql`
        SELECT project_id AS "projectId"
        FROM runs
        WHERE id = ${runId}
        LIMIT 1
      `)
    ).rows[0] as { projectId: string | null } | undefined;
    const principal = await resolveRunKnowledgePrincipal(tx, runId).catch(
      () => null,
    );

    if (!principal) {
      log.warn(
        { runId },
        "agent_task evidence reference principal unavailable",
      );

      return {
        kind: "invalid",
        reason: "reference_invalid",
        message: "Run principal cannot authorize non-artifact evidence references",
      };
    }

    let access: KnowledgeAccessWalk = {
      visited: [],
      remaining: 64,
    };

    for (const ref of nonArtifactRefs) {
      try {
        if (ref.kind === "knowledge" || ref.kind === "witness") {
          access = await inspectKnowledgeEvidenceReference(
            tx,
            principal,
            ref,
            access,
          );
        } else if (ref.kind === "result") {
          await authorizeRunKnowledgeDisclosure(tx, principal, ref.id);
          const row = (
            await tx.execute(sql`
              SELECT result.value, target.project_id
              FROM run_results result
              JOIN runs target ON target.id = result.run_id
              WHERE target.id = ${ref.id}
                AND target.project_id = ${runRow?.projectId ?? ""}
                AND result.revision = ${ref.revision}
                AND result.validity IN ('valid', 'superseded')
              FOR SHARE OF result, target
            `)
          ).rows[0];

          if (
            !row ||
            !matchesReferenceWitness(
              ref,
              ref.revision,
              String(ref.revision),
              contentDigest(row.value),
            )
          ) {
            return {
              kind: "invalid",
              reason: "reference_invalid",
              message: `Referenced result "${ref.id}@${ref.revision}" is unavailable or mismatched`,
            };
          }
        }
      } catch (error) {
        log.warn(
          {
            runId,
            refKind: ref.kind,
            code: isMaisterError(error) ? error.code : undefined,
          },
          "agent_task non-artifact evidence reference refused",
        );

        return {
          kind: "invalid",
          reason: "reference_invalid",
          message: "One or more evidence references could not be verified",
        };
      }
    }
  }

  return decision;
}

/**
 * R12 / F05: Re-verify every non-artifact evidence reference (`knowledge`,
 * `witness`, `result`) cited in a frozen `agent_task` result against the
 * accepting human viewer's current disclosure authority inside the acceptance
 * transaction.
 */
export async function verifyAgentTaskNonArtifactEvidenceForViewer(
  tx: SqlTransaction,
  args: {
    runId: string;
    projectId: string;
    resultValue: unknown;
    viewerUserId: string;
  },
): Promise<void> {
  const parsed = agentTaskResultV1Schema.safeParse(args.resultValue);

  if (!parsed.success) return;

  const nonArtifactRefs = (parsed.data.evidenceReferences ?? []).filter(
    (ref) => ref.kind !== "artifact",
  );

  if (nonArtifactRefs.length === 0) return;

  const viewerPrincipal = { kind: "user" as const, userId: args.viewerUserId };
  let access: KnowledgeAccessWalk = {
    visited: [],
    remaining: 64,
  };

  for (const ref of nonArtifactRefs) {
    try {
      if (ref.kind === "knowledge" || ref.kind === "witness") {
        access = await inspectKnowledgeEvidenceReference(
          tx,
          viewerPrincipal,
          ref,
          access,
        );
      } else if (ref.kind === "result") {
        await authorizeRunKnowledgeDisclosure(tx, viewerPrincipal, ref.id);
        const row = (
          await tx.execute(sql`
            SELECT result.value, target.project_id
            FROM run_results result
            JOIN runs target ON target.id = result.run_id
            WHERE target.id = ${ref.id}
              AND target.project_id = ${args.projectId}
              AND result.revision = ${ref.revision}
              AND result.validity IN ('valid', 'superseded')
            FOR SHARE OF result, target
          `)
        ).rows[0];

        if (
          !row ||
          !matchesReferenceWitness(
            ref,
            ref.revision,
            String(ref.revision),
            contentDigest(row.value),
          )
        ) {
          throw new MaisterError(
            "CONFLICT",
            "Referenced report evidence was withdrawn or changed before acceptance",
            {
              details: {
                reason: "evidence_changed",
                runId: args.runId,
                evidenceKind: "result",
                evidenceId: ref.id,
              },
            },
          );
        }
      }
    } catch (error) {
      if (
        isMaisterError(error) &&
        (error.code === "UNAUTHORIZED" ||
          (error.code === "CONFLICT" &&
            error.details?.reason === "evidence_changed"))
      ) {
        throw error;
      }

      log.warn(
        {
          runId: args.runId,
          refKind: ref.kind,
          code: isMaisterError(error) ? error.code : undefined,
        },
        "non-code report acceptance refused: non-artifact evidence reference unavailable",
      );
      throw new MaisterError(
        "CONFLICT",
        "Referenced report evidence was withdrawn or is no longer accessible",
        {
          details: {
            reason: "evidence_changed",
            runId: args.runId,
            evidenceKind: ref.kind,
          },
        },
      );
    }
  }
}
