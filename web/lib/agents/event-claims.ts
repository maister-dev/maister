import "server-only";

import type { Pool } from "pg";
import type { Db } from "@/lib/execution-host/db";

import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pino from "pino";

import * as schema from "@/lib/db/schema";
import {
  agentEventClaims,
  agentEventQuarantine,
  domainEvents,
  runs,
} from "@/lib/db/schema";
import {
  AGENT_EVENT_WRITER_SETTING,
  AGENT_EVENT_WRITER_CAPABILITY,
} from "@/lib/db/writer-capability";
import { lockProjectAutomationSource } from "@/lib/domain-events/project-automation";
import { MaisterError } from "@/lib/errors";
import { externalFamilyPaused } from "@/lib/tokens/external-write-drain";
import {
  lockPublicProjectAuthority,
  type PublicIssuer,
} from "@/lib/tokens/public-project-authority";

const log = pino({
  name: "agent-event-claims",
  level: process.env.LOG_LEVEL ?? "info",
});

export type AgentEventClaim = typeof agentEventClaims.$inferSelect;
export type WebhookIssuer = PublicIssuer & { readonly kind: "S" | "U" };
export type EventSource = Readonly<{
  projectId: string;
  agentId: string;
  trigger: {
    source: string;
    eventId?: number | null;
    payload?: Record<string, unknown> | null;
    issuer?: WebhookIssuer;
  };
}>;

function conflict(reason: string): never {
  throw new MaisterError("CONFLICT", "Cannot confirm this event identity", {
    details: { reason },
  });
}

export async function declareAgentEventWriter(tx: Db): Promise<void> {
  await tx.execute(
    sql`SELECT set_config(${AGENT_EVENT_WRITER_SETTING},${AGENT_EVENT_WRITER_CAPABILITY},true)`,
  );
}

async function nativeDigest(
  tx: Db,
  projectId: string,
  id: number,
): Promise<string> {
  await lockProjectAutomationSource(tx, projectId, id);
  const [fact] = await tx
    .select({
      digest: sql<string>`agent_event_digest(jsonb_build_array(${domainEvents.kind},${domainEvents.payload}))`,
    })
    .from(domainEvents)
    .where(
      and(
        eq(domainEvents.projectId, projectId),
        eq(domainEvents.id, id),
        sql`${domainEvents.companyId} IS NULL`,
      ),
    )
    .for("share");

  if (!fact) conflict("agent_event_identity_unknown");

  return fact.digest;
}

function webhookDigest(payload: Record<string, unknown> | null | undefined) {
  return sql<string>`agent_event_digest(${JSON.stringify(payload ?? {})}::jsonb)`;
}

function lockWebhookIssuer(
  tx: Db,
  issuer: WebhookIssuer,
  projectId: string,
): Promise<void> {
  return lockPublicProjectAuthority(
    tx,
    issuer,
    projectId,
    ["agents:trigger"],
    ["launchRun"],
  );
}

/** A disabled agent can still have an accepted event. Only its current issuer may reconcile it. */
export async function readWebhookReceipt(
  tx: Db,
  source: EventSource,
): Promise<{ runId: string; taskId: string | null } | null> {
  const { projectId, agentId, trigger } = source;

  if (!trigger.issuer || trigger.source !== "webhook")
    conflict("agent_event_identity_unknown");
  await lockWebhookIssuer(tx, trigger.issuer, projectId);
  if (trigger.eventId == null) {
    requireWebhookAdmission();

    return null;
  }
  const [receipt] = await tx
    .select({
      matches: sql<boolean>`${agentEventClaims.payloadDigest}=${webhookDigest(trigger.payload)}`,
      original: agentEventClaims.runId,
      runId: runs.id,
      taskId: agentEventClaims.taskId,
    })
    .from(agentEventClaims)
    .leftJoin(
      runs,
      and(
        eq(runs.agentEventClaimId, agentEventClaims.id),
        eq(runs.id, agentEventClaims.runId),
        eq(runs.projectId, projectId),
      ),
    )
    .where(
      and(
        eq(agentEventClaims.projectId, projectId),
        eq(agentEventClaims.sourceAgentId, agentId),
        eq(agentEventClaims.triggerSource, "webhook"),
        eq(agentEventClaims.issuerKind, trigger.issuer.kind),
        eq(agentEventClaims.issuerKey, trigger.issuer.tokenId),
        eq(agentEventClaims.issuerTokenId, trigger.issuer.tokenId),
        eq(agentEventClaims.externalEventId, trigger.eventId),
      ),
    )
    .for("share", { of: agentEventClaims });

  if (!receipt) return null;
  if (!receipt.matches) conflict("agent_event_payload_mismatch");
  if (!receipt.original) return null;
  if (!receipt.runId) conflict("agent_event_identity_unknown");

  return { runId: receipt.runId, taskId: receipt.taskId };
}

function requireWebhookAdmission(eventId?: number): void {
  if (
    externalFamilyPaused("signals") ||
    (eventId !== undefined &&
      process.env.MAISTER_AGENT_EVENT_ADMISSION === "drain")
  )
    throw new MaisterError("PRECONDITION", "Webhook admission is paused", {
      details: { reason: "agent_event_admission_paused" },
    });
}

/** Call inside the allocating transaction. Carrier and Run writers take this lock first. */
export async function lockAgentEventClaim(
  tx: Db,
  source: EventSource,
): Promise<AgentEventClaim | null> {
  const { projectId, agentId: sourceAgentId, trigger } = source;
  const { eventId: externalEventId, source: triggerSource, issuer } = trigger;

  if (issuer) await lockWebhookIssuer(tx, issuer, projectId);
  if (externalEventId == null) {
    if (issuer && triggerSource === "webhook") requireWebhookAdmission();

    return null;
  }
  if (
    !Number.isSafeInteger(externalEventId) ||
    externalEventId <= 0 ||
    (triggerSource !== "domain_event" && triggerSource !== "webhook") ||
    (triggerSource === "webhook") !== Boolean(issuer)
  )
    conflict("agent_event_identity_unknown");
  const issuerKey = issuer?.tokenId ?? "domain_events";
  const issuerKind = issuer?.kind ?? "native";
  const payloadDigest = issuer
    ? (
        await tx
          .select({
            digest: webhookDigest(trigger.payload),
          })
          .from(sql`(VALUES(1)) AS input(n)`)
      )[0].digest
    : await nativeDigest(tx, projectId, externalEventId);

  await declareAgentEventWriter(tx);
  const [quarantined] = await tx
    .select({ source: agentEventQuarantine.triggerSource })
    .from(agentEventQuarantine)
    .where(
      and(
        eq(agentEventQuarantine.projectId, projectId),
        eq(agentEventQuarantine.sourceAgentId, sourceAgentId),
        eq(agentEventQuarantine.externalEventId, externalEventId),
        inArray(agentEventQuarantine.triggerSource, ["*", triggerSource]),
      ),
    );

  if (quarantined) conflict("agent_event_identity_unknown");
  const identity = {
    projectId,
    sourceAgentId,
    triggerSource,
    issuerKey,
    externalEventId,
  } as const;

  const [created] = await tx
    .insert(agentEventClaims)
    .values({
      ...identity,
      issuerKind,
      issuerTokenId: issuer?.tokenId ?? null,
      payloadDigest,
    })
    .onConflictDoNothing()
    .returning({ id: agentEventClaims.id });

  if (created && triggerSource === "webhook")
    requireWebhookAdmission(externalEventId);
  const [claim] = await tx
    .select()
    .from(agentEventClaims)
    .where(
      and(
        eq(agentEventClaims.projectId, projectId),
        eq(agentEventClaims.sourceAgentId, sourceAgentId),
        eq(agentEventClaims.triggerSource, triggerSource),
        eq(agentEventClaims.issuerKey, issuerKey),
        eq(agentEventClaims.externalEventId, externalEventId),
      ),
    )
    .for("update");

  if (!claim || claim.issuerKind !== issuerKind)
    conflict("agent_event_identity_unknown");
  if (claim.payloadDigest !== payloadDigest)
    conflict("agent_event_payload_mismatch");
  log.debug(
    {
      claimId: claim.id,
      issuerKind,
      triggerSource,
      projectId,
      sourceAgentId,
      externalEventId,
      runId: claim.runId,
      taskId: claim.taskId,
    },
    "agent event locked",
  );

  return claim;
}

/** Keep Git and filesystem work outside transactions. A dead allocator loses
 * its session lock. The next owner validates the persisted carrier before use. */
export async function withEventAllocation<T>(
  db: Db & { $client?: Pool },
  source: EventSource,
  claimId: string,
  allocate: (connection: Db, claim: AgentEventClaim) => Promise<T>,
): Promise<T> {
  return withAllocationLock(
    db,
    "maister.agent-event:" + claimId,
    async (connection) => {
      const current = await connection.transaction((tx) =>
        lockAgentEventClaim(tx, source),
      );

      if (!current || current.id !== claimId)
        conflict("agent_event_identity_unknown");

      return allocate(connection, current);
    },
  );
}

export async function withAllocationLock<T>(
  db: Db & { $client?: Pool },
  key: string,
  allocate: (connection: Db) => Promise<T>,
): Promise<T> {
  const pool = db.$client;

  if (!pool || typeof pool.connect !== "function")
    throw new MaisterError(
      "CONFIG",
      "Event allocation requires the owning project pool",
    );
  const client = await pool.connect();
  let released = false;

  try {
    await client.query("SELECT pg_advisory_lock(hashtextextended($1,0))", [
      key,
    ]);
    try {
      const connection = drizzle(client, { schema });

      return await allocate(connection);
    } finally {
      const result = await client.query<{ unlocked: boolean }>(
        "SELECT pg_advisory_unlock(hashtextextended($1,0)) AS unlocked",
        [key],
      );

      released = result.rows[0]?.unlocked === true;
      if (!released)
        throw new MaisterError(
          "CONFLICT",
          "Event allocator no longer owns this session",
        );
    }
  } finally {
    client.release(!released);
  }
}

// On 0528 these writes own linkage. On 0529 the insert triggers have already set it.
export async function linkInitialEventRun(
  tx: Db,
  id: string,
  runId: string,
): Promise<void> {
  await tx
    .update(agentEventClaims)
    .set({ runId })
    .where(and(eq(agentEventClaims.id, id), isNull(agentEventClaims.runId)));
}

export async function linkEventTask(
  tx: Db,
  id: string,
  taskId: string,
): Promise<void> {
  await tx
    .update(agentEventClaims)
    .set({ taskId })
    .where(and(eq(agentEventClaims.id, id), isNull(agentEventClaims.taskId)));
}
