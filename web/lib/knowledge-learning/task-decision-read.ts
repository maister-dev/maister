import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { SqlTransaction } from "@/lib/db/sql-types";
import type { KnowledgeAccessRestriction } from "@/lib/company/types";

import { sql } from "drizzle-orm";

import {
  readExactTaskDecisionSources,
  readExactTaskRunEvidence,
  readTaskRunDecisionHistory,
} from "./decision-history";

import { authorizeWorkspaceRun } from "@/lib/brain/knowledge-workspace-sources";
import { isMaisterError } from "@/lib/errors";
import { lockProjectRepositoryReadGrant } from "@/lib/project-action-authority";

type TaskEvidenceReader = Readonly<{ runId: string; userId: string }>;
type AgentDecisionReader = TaskEvidenceReader & Readonly<{
  projectId: string;
  taskId: string;
  agentId: string;
  agentLinkId: string;
}>;

async function withAuthorizedTaskEvidence<T>(
  db: Db,
  input: TaskEvidenceReader,
  read: (tx: SqlTransaction, restrictions: readonly KnowledgeAccessRestriction[]) => Promise<T>,
): Promise<T | null> {
  try {
    return await db.transaction(async (tx) => {
      const [run] = (
        await tx.execute(
          sql`SELECT project_id,task_id,run_kind FROM runs
            WHERE id=${input.runId} AND agent_conversation_id IS NULL FOR SHARE`,
        )
      ).rows;

      if (
        typeof run?.project_id !== "string" ||
        !run.task_id ||
        run.run_kind === "scratch"
      )
        return null;
      if (
        !(await lockProjectRepositoryReadGrant(
          tx,
          run.project_id,
          input.userId,
        ))
      )
        return null;
      const { restrictions } = await authorizeWorkspaceRun(
        tx,
        { kind: "user", userId: input.userId },
        { kind: "project", projectId: run.project_id },
        input.runId,
      );
      return read(tx, restrictions);
    });
  } catch (error) {
    if (
      isMaisterError(error) &&
      (error.code === "UNAUTHORIZED" ||
        error.details?.reason === "knowledge_reference_unavailable")
    )
      return null;
    throw error;
  }
}

export async function readAuthorizedTaskEvidence(
  db: Db,
  input: TaskEvidenceReader & { evidenceId: string },
) {
  return withAuthorizedTaskEvidence(db, input, async (tx) => {
    const [source] = await readExactTaskRunEvidence(tx, input.runId, [input.evidenceId]);

    return source ?? null;
  });
}

/** Restrict discovery and replay to a single witnessed agent Run under the inspector grants. */
export async function readAuthorizedTaskDecisions(
  db: Db,
  input: AgentDecisionReader,
  selected?: readonly string[],
) {
  return withAuthorizedTaskEvidence(db, input, async (tx, restrictions) => {
    const [bound] = (await tx.execute(sql`
      SELECT 1 FROM runs WHERE id=${input.runId} AND project_id=${input.projectId}
        AND task_id=${input.taskId} AND source_agent_id=${input.agentId}
        AND COALESCE(execution_witness->>'attachmentId', agent_link_id)=${input.agentLinkId}
        AND agent_conversation_id IS NULL
    `)).rows;

    if (!bound) return null;
    const ids = selected ?? (await readTaskRunDecisionHistory(tx, input.runId))
      .flatMap((episode) => episode.evidence)
      .reverse()
      .filter(({kind}) => kind !== "result" && kind !== "check")
      .slice(0,4)
      .map((item) => item.identity);
    const sources = await readExactTaskDecisionSources(tx, input.runId, ids);

    return { sources, restrictions: [...restrictions] };
  });
}
