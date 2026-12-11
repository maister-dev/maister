import "server-only";

import type { NextResponse } from "next/server";
import type { Db } from "@/lib/execution-host/db";
import type { KnowledgeAccessCapture } from "@/lib/company/types";
import type { TokenActor } from "@/lib/tokens/verify";
import type { PersonalMemoryReadGuard } from "./page-reader";

import { sql } from "drizzle-orm";

import { privateJson } from "@/lib/api/private-json";
import { recordKnowledgeDisclosure } from "@/lib/brain/knowledge-disclosure";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import { readLibrarianMemorySources } from "@/lib/librarian/disclosed-context";
import { lockLibrarianKnowledgeContext } from "@/lib/librarian/knowledge-authority";
import { librarianErrorResponse } from "@/lib/librarian/http";
import {
  lockScratchKnowledgeContext,
  SCRATCH_KNOWLEDGE_SCOPE,
  SCRATCH_PERSONAL_MEMORY_SCOPE,
} from "@/lib/scratch-runs/knowledge-credential";
import { handleOwnedExt } from "@/lib/tokens/owned-ext-handler";

type MemoryConsumer = Readonly<{
  ownerId: string;
  turnId: string;
}> &
  (
    | Readonly<{ kind: "scratch"; runId: string }>
    | Readonly<{
        kind: "librarian";
        runId: null;
        capture: KnowledgeAccessCapture;
      }>
  );

function scratchMemoryScope(actor: TokenActor): string | undefined {
  return [SCRATCH_PERSONAL_MEMORY_SCOPE, SCRATCH_KNOWLEDGE_SCOPE].find(
    (scope) => actor.scopes.includes(scope),
  );
}

async function resolveConsumer(
  tx: Db,
  actor: TokenActor,
): Promise<MemoryConsumer> {
  if (
    actor.tokenKind === "librarian" &&
    actor.ownerUserId &&
    actor.librarianTurnId
  ) {
    const context = await lockLibrarianKnowledgeContext(
      tx,
      actor.tokenId,
      "librarian:memory",
    );

    if (
      context.ownerId === actor.ownerUserId &&
      context.turnId === actor.librarianTurnId
    )
      return {
        ownerId: context.ownerId,
        kind: "librarian",
        runId: null,
        turnId: context.turnId,
        capture: context.capture,
      };
  }

  if (scratchMemoryScope(actor)) {
    const context = await lockScratchKnowledgeContext(tx, actor.tokenId);

    if (
      context.visibility === "private" &&
      context.use_personal_memory &&
      context.owner_id === actor.ownerUserId
    ) {
      const [current] = (
        await tx.execute(sql`
        SELECT active_prompt_intent->'owner'->'ref'->>'turnId' AS turn_id FROM scratch_runs WHERE run_id=${context.run_id}
      `)
      ).rows;

      if (typeof current?.turn_id === "string")
        return {
          ownerId: context.owner_id,
          kind: "scratch",
          runId: context.run_id,
          turnId: current.turn_id,
        };
    }
  }
  throw new MaisterError(
    "UNAUTHORIZED",
    "A current owner-only memory consumer is required",
  );
}

export async function handlePersonalMemoryRead(
  request: Request,
  endpoint: string,
  work: (
    db: Db,
    ownerId: string,
    guard: PersonalMemoryReadGuard,
  ) => Promise<unknown>,
): Promise<NextResponse> {
  const db = getDb();

  return handleOwnedExt(
    request,
    {
      endpoint,
      method: "GET",
      scopeLabel: "librarian:memory",
      admitLibrarian: true,
      admitStudioScratchMemory: true,
      resolveScopeLabel: async ({ actor }) =>
        scratchMemoryScope(actor) ?? "librarian:memory",
    },
    async ({ actor }) => {
      const consumer = await db.transaction((tx) => resolveConsumer(tx, actor));
      const guard: PersonalMemoryReadGuard = {
        async authorize(tx) {
          const current = await resolveConsumer(tx, actor);

          if (
            current.ownerId !== consumer.ownerId ||
            current.turnId !== consumer.turnId ||
            current.runId !== consumer.runId
          )
            throw new MaisterError(
              "UNAUTHORIZED",
              "The active personal memory turn changed",
            );
        },
        async disclose(tx, references) {
          if (!references.length) return;
          if (consumer.kind === "scratch")
            await tx.execute(sql`
            UPDATE scratch_runs SET personal_memory_protected_at=coalesce(personal_memory_protected_at,clock_timestamp())
            WHERE run_id=${consumer.runId} AND visibility='private'
          `);
          await tx.execute(sql`
          INSERT INTO librarian_memory_read_receipts(user_id,consumer_kind,consumer_id,turn_id,item_id,revision,forget_generation)
          SELECT ${consumer.ownerId},${consumer.kind},${consumer.runId ?? consumer.turnId},${consumer.turnId},
            ref.id,ref.revision,c.forget_generation
          FROM librarian_conversations c CROSS JOIN jsonb_to_recordset(${JSON.stringify(references)}::jsonb) ref(id text,revision int)
          WHERE c.user_id=${consumer.ownerId}
          ON CONFLICT DO NOTHING
        `);
          if (consumer.kind === "librarian") {
            const sources = (
              await readLibrarianMemorySources(tx, consumer.ownerId, [
                consumer.turnId,
              ])
            ).get(consumer.turnId);

            if (!sources)
              throw new MaisterError(
                "PRECONDITION",
                "Personal memory disclosure is unavailable for this turn",
                { details: { reason: "source_access_changed" } },
              );
            await recordKnowledgeDisclosure(
              tx,
              {
                runId: null,
                librarianTurnId: consumer.turnId,
                capture: consumer.capture,
              },
              sources,
            );
          }
        },
      };

      return privateJson(await work(db, consumer.ownerId, guard));
    },
    (error) => {
      const response = librarianErrorResponse(error, endpoint);

      response.headers.set("Cache-Control", "private, no-store");

      return response;
    },
  );
}
