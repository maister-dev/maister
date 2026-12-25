import "server-only";

import type { KnowledgeDatabase } from "./knowledge-access";

import { sql } from "drizzle-orm";
import { z } from "zod";

import { configureKnowledgeReadExecution } from "./knowledge-disclosure";
import { authorizeRunKnowledgeDisclosure } from "./knowledge-run-disclosure";
import { authorizeWorkspaceRun } from "./knowledge-workspace-sources";
import {
  authorizeKnowledgeRevisionRead,
  unavailableKnowledgeReference,
} from "./knowledge-restrictions";
import { inspectKnowledgeWitness } from "./knowledge-witnesses";
import {
  knowledgeNavigationOperation,
  knowledgeNavigationReference,
} from "./knowledge-navigation-receipts";

import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";

const row = z.object({
  step: z.string(),
  operation: knowledgeNavigationOperation,
  selection: z.record(z.string(), z.unknown()),
  refs: z.array(knowledgeNavigationReference).max(80),
  node_attempt_id: z.string().nullable(),
  scratch_turn_key: z.string().nullable(),
  created_at: z.string(),
});

export async function readRunKnowledgeNavigation(
  db: KnowledgeDatabase | undefined,
  userId: string,
  runId: string,
  projectId: string,
) {
  const principal = { kind: "user" as const, userId };
  const handle = db ?? getDb();

  return handle.transaction(async (tx) => {
    await configureKnowledgeReadExecution(tx, "user");
    await authorizeRunKnowledgeDisclosure(tx, principal, runId);
    const { rows } = await tx.execute(sql`
      SELECT ordinal::text AS step,operation,selection,"references" AS refs,node_attempt_id,scratch_turn_key,created_at::text
      FROM knowledge_navigation_receipts WHERE run_id=${runId} ORDER BY ordinal DESC NULLS LAST LIMIT 25
    `);
    const result = [];

    for (const item of z.array(row).parse(rows).reverse()) {
      let entitled = true;

      for (const reference of item.refs) {
        try {
          if (reference.kind === "knowledge") {
            if (reference.revision === undefined)
              throw unavailableKnowledgeReference();
            await authorizeKnowledgeRevisionRead(
              tx,
              principal,
              reference.id,
              reference.revision,
            );
          } else if (reference.kind === "run_result") {
            if (reference.revision === undefined)
              throw unavailableKnowledgeReference();
            await authorizeWorkspaceRun(
              tx,
              principal,
              { kind: "project", projectId },
              reference.id,
            );
          } else if (reference.kind === "witness")
            await inspectKnowledgeWitness(tx, principal, reference.id);
        } catch (error) {
          if (
            !isMaisterError(error) ||
            !["UNAUTHORIZED", "PRECONDITION"].includes(error.code)
          )
            throw error;
          entitled = false;
          break;
        }
      }
      if (entitled) result.push(item);
    }

    const [run] = (
      await tx.execute(sql`
      SELECT memory_authoring_revision_id, knowledge_language
      FROM runs WHERE id=${runId} AND memory_authoring_command_id IS NOT NULL
    `)
    ).rows;
    const guide =
      typeof run?.memory_authoring_revision_id === "string"
        ? {
            revision: run.memory_authoring_revision_id,
            language: String(run.knowledge_language ?? ""),
          }
        : null;

    return { receipts: result, guide };
  });
}
