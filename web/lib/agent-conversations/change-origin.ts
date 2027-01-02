import "server-only";

import type { ChangeReceipt } from "./change-contract";
import type { Db } from "@/lib/execution-host/db";
import type { EvidenceSource } from "./source";

import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";

import { requireProjectActionForUser } from "@/lib/authz";
import { retryDigest } from "@/lib/agents/retry-digest";
import { authorizeSourceRestrictions } from "@/lib/brain/knowledge-restrictions";
import { projectAgentConversationChangeReceipts as receipts } from "@/lib/db/schema";

import { readTurnContextSources } from "./context";
import { requireConversationReader } from "./access";
import { contextPacket, sourceIdentity } from "./packet";
import { conversationRefusal } from "./http-errors";
import { retrySourceContention } from "./retry-contention";
import {
  contextManifest,
  conversationScope,
  questionFields,
  taskExceptionId,
} from "./inputs";

const id = z.string().min(1).max(256);

/** Revalidate public dependencies without reading a private thread, question or answer. */
export const exportedChangeClosure = z.strictObject({
  version: z.literal(1),
  userId: id,
  projectId: id,
  agentId: id,
  agentLinkId: id,
  packets: z
    .array(
      z.strictObject({
        scope: conversationScope.refine((scope) => !taskExceptionId(scope)),
        references: questionFields.references,
        manifest: contextManifest,
      }),
    )
    .min(1)
    .max(64),
});

export async function assertChangeOriginAvailable(
  tx: Db,
  destination: ChangeReceipt["destination"],
  proposalId: string,
  input: { required: boolean; reviewerId: string },
): Promise<void> {
  const locked = await tx
    .select({ sourceClosure: receipts.sourceClosure })
    .from(receipts)
    .where(
      and(
        eq(receipts.destinationKind, destination),
        eq(receipts.destinationId, proposalId),
      ),
    )
    .for("share");

  if (!locked.length && !input.required) return;
  await assertLockedChangeOriginAvailable(tx, locked, input.reviewerId);
}

/** A native proposal may have many submissions, but only one private export owner. */
export async function assertLockedChangeOriginAvailable(
  tx: Db,
  locked: readonly { sourceClosure: unknown }[],
  reviewerId: string,
): Promise<void> {
  if (locked.length !== 1)
    throw conversationRefusal("conversation_resource_not_found");
  const parsed = exportedChangeClosure.safeParse(locked[0].sourceClosure);

  if (!parsed.success)
    throw conversationRefusal("conversation_resource_not_found");
  const { packets, ...actor } = parsed.data;

  await requireProjectActionForUser(
    reviewerId,
    actor.projectId,
    "readRepoFiles",
    tx,
  );
  // Run NOWAIT checks inside a savepoint so transient 55P03 contention can
  // retry cleanly without aborting the caller's outer transaction.
  await retrySourceContention(
    () =>
      tx.transaction(async (sourceTx) => {
        const current =
          await sourceTx.execute(sql`SELECT 1 FROM agent_project_links l JOIN agents a ON a.id=l.agent_id
          WHERE l.project_id=${actor.projectId} AND l.id=${actor.agentLinkId} AND l.agent_id=${actor.agentId}
          AND l.enabled AND l.memory_enabled AND a.enabled AND a.quarantined_at IS NULL FOR SHARE OF l,a NOWAIT`);

        if (!current.rows.length)
          throw conversationRefusal("conversation_resource_not_found");
        await requireConversationReader(sourceTx, actor);

        const retainedPrior = new Map<string, EvidenceSource>();
        const restrictions = new Map<
          string,
          (typeof packets)[number]["manifest"]["restrictions"][number]
        >();

        for (const { scope, references, manifest } of packets) {
          const parts = await readTurnContextSources(
            sourceTx,
            actor,
            { version: 1, kind: "new", scope, references, question: "" },
            manifest,
          );
          const candidates = new Map<string, EvidenceSource>(retainedPrior);
          let turnSourceCount = 0;

          for (const part of parts) {
            for (const restriction of part.manifest.restrictions)
              restrictions.set(retryDigest(restriction), restriction);
            for (const source of part.sources) {
              turnSourceCount += 1;
              candidates.set(sourceIdentity(source), source);
            }
          }
          if (turnSourceCount > 128 || restrictions.size > 128)
            throw conversationRefusal("conversation_resource_not_found");
          // Follow-ups may cite an earlier manifest source under a new turn-local handle.
          const sources = manifest.sources.map((ref) => {
            const match = [...candidates.values()].find(
              (source) =>
                source.sourceId === ref.sourceId &&
                source.kind === ref.kind &&
                retryDigest({ ...source, handle: ref.handle }) ===
                  ref.bindingSha256,
            );

            if (!match)
              throw conversationRefusal("conversation_resource_not_found");

            return { ...match, handle: ref.handle };
          });

          if (
            retryDigest(
              contextPacket(sources, [...restrictions.values()]).manifest,
            ) !== retryDigest(manifest)
          )
            throw conversationRefusal("conversation_resource_not_found");
          for (const source of sources) {
            retainedPrior.set(sourceIdentity(source), source);
          }
          await authorizeSourceRestrictions(
            sourceTx,
            { kind: "user", userId: reviewerId },
            manifest.restrictions,
          );
        }
      }),
    "binding_changed",
  );
}
