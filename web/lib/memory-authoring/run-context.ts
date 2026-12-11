import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { MemoryAuthoringContext } from "./settings";

import { sql } from "drizzle-orm";
import { z } from "zod";

import {
  readMemoryAuthoringRevision,
  readMemoryAuthoringSettings,
} from "./settings";

import { MaisterError } from "@/lib/errors";

const runContext = z.object({
  memory_authoring_revision_id: z.string().nullable(),
  knowledge_language: z.enum(["en", "ru"]).nullable(),
  destination_language: z.enum(["en", "ru"]).nullable(),
});

export async function retainRunMemoryAuthoring(
  db: Db,
  runId: string,
): Promise<MemoryAuthoringContext> {
  return db.transaction((tx) =>
    retainRunMemoryAuthoringInTransaction(tx, runId),
  );
}

export async function retainRunMemoryAuthoringInTransaction(
  tx: Db,
  runId: string,
): Promise<MemoryAuthoringContext> {
  const installation = await readMemoryAuthoringSettings(tx);
  const [row] = (
    await tx.execute(sql`
      SELECT r.memory_authoring_revision_id,r.knowledge_language,
        coalesce(p.knowledge_language,c.personal_memory_language) AS destination_language
      FROM runs r
      LEFT JOIN projects p ON p.id=r.project_id
      LEFT JOIN scratch_runs s ON s.run_id=r.id AND s.project_id IS NULL
        AND s.local_package_id=r.local_package_id AND s.visibility='private'
      LEFT JOIN librarian_conversations c ON c.user_id=s.created_by_user_id
      WHERE r.id=${runId} FOR UPDATE OF r
    `)
  ).rows;

  if (!row)
    throw new MaisterError(
      "PRECONDITION",
      "The Run is unavailable for memory authoring",
    );
  const retained = runContext.parse(row);

  if (retained.memory_authoring_revision_id) {
    if (!retained.knowledge_language)
      throw new MaisterError(
        "PRECONDITION",
        "The Run is missing its pinned knowledge language",
      );

    return {
      guide: await readMemoryAuthoringRevision(
        tx,
        retained.memory_authoring_revision_id,
      ),
      language: retained.knowledge_language,
    };
  }
  const guide = installation.authoringGuide;
  const language =
    retained.destination_language ?? installation.knowledgeLanguage;

  await tx.execute(sql`
      UPDATE runs SET memory_authoring_revision_id=${guide.revision},knowledge_language=${language} WHERE id=${runId}
    `);

  return { guide, language };
}

export async function recordRunMemoryAuthoringDelivery(
  db: Db,
  runId: string,
  commandId: string,
  prompt: string,
): Promise<void> {
  await db.execute(sql`
    UPDATE runs r SET memory_authoring_command_id=${commandId}
    FROM memory_authoring_revisions v
    WHERE r.id=${runId} AND r.memory_authoring_revision_id=v.id AND r.memory_authoring_command_id IS NULL
      AND EXISTS(SELECT FROM execution_commands cmd WHERE cmd.id=${commandId} AND cmd.run_id=r.id
        AND cmd.kind='session.prompt' AND cmd.accepted_at IS NOT NULL)
      AND strpos(${prompt},'## MAIster memory-authoring (' || v.id || ')' || E'\\n\\n' || v.content)>0
  `);
}
