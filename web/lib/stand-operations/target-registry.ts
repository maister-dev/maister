import "server-only";

import type { SqlTransaction } from "@/lib/db/sql-types";
import type { ExecutionHost } from "@/lib/db/schema";
import type { ExecutionHostTransport } from "@/lib/execution-host/contracts";
import type { Db } from "@/lib/execution-host/db";
import type { StandComponentConfig, StandTarget } from "./target-types";

import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import pino from "pino";

import {
  standTargetConnectionSchema,
  standTargetDeliveryKeySchema,
  standTargetInputSchema,
  standTargetPageInputSchema,
  standTargetUpdateSchema,
} from "./target-types";

import { authorizeCompanyUserAction } from "@/lib/company/authority";
import { installationCompany } from "@/lib/company/grants";
import {
  executionHosts,
  standComponents,
  standTargetRevisions,
  standTargets,
} from "@/lib/db/schema";
import {
  defaultTransport,
  transportForExecutionHost,
} from "@/lib/execution-host/default-transport";
import { isUniqueViolation, redactQueryError } from "@/lib/db/pg-error";
import { configureKnowledgeReadExecution } from "@/lib/brain/knowledge-disclosure";
import { readKnowledgeRecord } from "@/lib/brain/knowledge-records";
import { contentDigest } from "@/lib/evaluations/digest";
import { MaisterError } from "@/lib/errors";
import { decodeKeysetCursor, encodeKeysetCursor } from "@/lib/keyset-cursor";

const log = pino({
  name: "stand-targets",
  level: process.env.LOG_LEVEL ?? "info",
});
const cursorNamespace = "maister.stand-targets.v1";

type TargetRow = typeof standTargets.$inferSelect;

/** Resolve the exact accepted procedure and supporting witness under current access. */
export async function readStandRunbookDigest(
  db: SqlTransaction,
  userId: string,
  companyId: string,
  runbook: StandComponentConfig["runbook"],
): Promise<string> {
  await configureKnowledgeReadExecution(db, "user");
  const { record } = await readKnowledgeRecord(
    db,
    { kind: "user", userId },
    runbook,
  );
  const witness = record.evidence.find(
    (entry) =>
      "witness" in entry &&
      entry.witness.id === runbook.witnessId &&
      entry.relation === "supports",
  );

  if (
    record.owner.kind !== "company" ||
    record.owner.companyId !== companyId ||
    record.kind !== "procedure" ||
    record.lifecycle !== "active" ||
    record.freshness.state === "stale" ||
    !witness ||
    !("witness" in witness) ||
    witness.witness.availability !== "available" ||
    !witness.witness.sha256
  )
    throw new MaisterError(
      "PRECONDITION",
      "The configured runbook and its exact supporting witness are unavailable",
      { details: { reason: "knowledge_reference_unavailable" } },
    );

  return witness.witness.sha256;
}

function unavailable(): MaisterError {
  return new MaisterError(
    "PRECONDITION",
    "The configured stand is unavailable",
    { details: { reason: "stand_target_unavailable" } },
  );
}

function targetDto(
  row: TargetRow,
  componentIds: readonly string[],
): StandTarget {
  return {
    id: row.id,
    owner: { kind: "company", companyId: row.companyId },
    incarnationId: row.incarnationId,
    configRevision: row.configRevision,
    enabled: row.enabled,
    componentIds,
  };
}

const currentRevision = and(
  eq(standTargetRevisions.targetId, standTargets.id),
  eq(standTargetRevisions.revision, standTargets.configRevision),
);

/** Persist the complete reviewed revision before a later operation can reference it. */
export async function saveStandTarget(
  db: Db,
  userId: string,
  deliveryKey: unknown,
  raw: unknown,
  targetId?: string,
): Promise<{ target: StandTarget; duplicate: boolean }> {
  const parsed = (
    targetId === undefined ? standTargetInputSchema : standTargetUpdateSchema
  ).safeParse(raw);
  const key = standTargetDeliveryKeySchema.safeParse(deliveryKey);

  if (!parsed.success || !key.success)
    throw new MaisterError(
      "CONFIG",
      "Provide explicit stand configuration and an Idempotency-Key",
    );
  const input = parsed.data;
  const expectedRevision =
    "expectedRevision" in input ? input.expectedRevision : undefined;
  const requestDigest = contentDigest({ targetId: targetId ?? null, input });

  try {
    const result = await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout='10s'`);
      await tx.execute(sql`SET LOCAL lock_timeout='5s'`);
      const authority = await authorizeCompanyUserAction(
        tx,
        userId,
        input.owner.companyId,
        "targets:manage",
      );

      await authorizeCompanyUserAction(
        tx,
        userId,
        input.owner.companyId,
        "targets:read",
      );
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`stand-target:${userId}:${key.data}`},0))`,
      );
      const [previous] = await tx
        .select({
          head: standTargets,
          revision: standTargetRevisions.revision,
          enabled: standTargetRevisions.enabled,
          componentIds: standTargetRevisions.componentIds,
          digest: standTargetRevisions.requestDigest,
        })
        .from(standTargetRevisions)
        .innerJoin(
          standTargets,
          eq(standTargets.id, standTargetRevisions.targetId),
        )
        .where(
          and(
            eq(standTargetRevisions.actorId, userId),
            eq(standTargetRevisions.deliveryKey, key.data),
            eq(standTargets.companyId, input.owner.companyId),
          ),
        );

      if (previous) {
        if (previous.digest !== requestDigest)
          throw new MaisterError(
            "CONFLICT",
            "The stand configuration delivery key already names different input",
          );

        return {
          target: targetDto(
            {
              ...previous.head,
              configRevision: previous.revision,
              enabled: previous.enabled,
            },
            previous.componentIds,
          ),
          duplicate: true,
        };
      }
      let current: TargetRow | undefined;

      if (targetId !== undefined) {
        [current] = await tx
          .select()
          .from(standTargets)
          .where(
            and(
              eq(standTargets.id, targetId),
              eq(standTargets.companyId, input.owner.companyId),
            ),
          )
          .for("no key update");
        if (!current) throw unavailable();
        if (current.incarnationId !== input.incarnationId)
          throw new MaisterError(
            "CONFLICT",
            "Register a replacement stand under a new target incarnation",
          );
        if (current.configRevision !== expectedRevision)
          throw new MaisterError(
            "CONFLICT",
            "The stand configuration changed",
            { details: { currentRevision: current.configRevision } },
          );
      }
      const revision = current ? current.configRevision + 1 : 1;
      const [head] = current
        ? await tx
            .update(standTargets)
            .set({ configRevision: revision, enabled: input.enabled })
            .where(eq(standTargets.id, current.id))
            .returning()
        : await tx
            .insert(standTargets)
            .values({
              companyId: input.owner.companyId,
              incarnationId: input.incarnationId,
              enabled: input.enabled,
            })
            .returning();

      if (!head) throw unavailable();
      const componentIds = input.components
        .map((component) => component.id)
        .sort();

      await tx.insert(standTargetRevisions).values({
        targetId: head.id,
        revision,
        enabled: input.enabled,
        connection: standTargetConnectionSchema.strip().parse(input),
        componentIds,
        actorId: authority.actor.id,
        authority: authority.witness,
        deliveryKey: key.data,
        requestDigest,
      });
      const runbooks = new Map<string, string>();
      const components: (typeof standComponents.$inferInsert)[] = [];

      for (const config of input.components) {
        const key = contentDigest(config.runbook);
        let runbookSha256 = runbooks.get(key);

        if (!runbookSha256) {
          runbookSha256 = await readStandRunbookDigest(
            tx,
            userId,
            head.companyId,
            config.runbook,
          );
          runbooks.set(key, runbookSha256);
        }
        components.push({
          targetId: head.id,
          configRevision: revision,
          componentId: config.id,
          config,
          runbookSha256,
          canonicalResourceKey: contentDigest({
            incarnationId: head.incarnationId,
            manager: config.serviceManager,
            scope: config.scope,
            user: config.user,
            unit: config.unit,
          }),
        });
      }
      await tx.insert(standComponents).values(components);

      return {
        target: targetDto(head, componentIds),
        duplicate: false,
      };
    });

    log.info(
      {
        targetId: result.target.id,
        incarnationId: result.target.incarnationId,
        configRevision: result.target.configRevision,
        duplicate: result.duplicate,
      },
      "stand configuration retained",
    );

    return result;
  } catch (error) {
    if (isUniqueViolation(error, "stand_targets_company_incarnation_unique"))
      throw new MaisterError(
        "CONFLICT",
        "The configured stand incarnation already exists",
      );
    throw redactQueryError(error);
  }
}

export async function getStandTarget(
  db: Db,
  userId: string,
  targetId: string,
): Promise<StandTarget> {
  return db.transaction(async (tx) => {
    const companyId = await installationCompany(tx);

    await authorizeCompanyUserAction(tx, userId, companyId, "targets:read");
    const [target] = await tx
      .select({
        head: standTargets,
        componentIds: standTargetRevisions.componentIds,
      })
      .from(standTargets)
      .innerJoin(standTargetRevisions, currentRevision)
      .where(
        and(
          eq(standTargets.id, targetId),
          eq(standTargets.companyId, companyId),
        ),
      );

    if (!target) throw unavailable();

    return targetDto(target.head, target.componentIds);
  });
}

export async function listStandTargets(
  db: Db,
  userId: string,
  raw: unknown,
): Promise<{ items: StandTarget[]; nextCursor: string | null }> {
  const parsed = standTargetPageInputSchema.safeParse(raw);

  if (!parsed.success)
    throw new MaisterError("CONFIG", "Invalid stand pagination query");
  const { cursor, limit, enabledOnly } = parsed.data;

  return db.transaction(async (tx) => {
    const companyId = await installationCompany(tx);
    const authority = await authorizeCompanyUserAction(
      tx,
      userId,
      companyId,
      "targets:read",
    );
    const scope = contentDigest({
      authority,
      limit,
      ...(enabledOnly ? { enabledOnly } : {}),
    });
    const after = cursor
      ? decodeKeysetCursor(cursorNamespace, cursor, scope)
      : null;
    const upper =
      after?.upper ??
      (
        await tx.execute<{ at: string }>(
          sql`SELECT to_char(transaction_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`,
        )
      ).rows[0]!.at;
    const rows = await tx
      .select({
        head: standTargets,
        componentIds: standTargetRevisions.componentIds,
        at: sql<string>`to_char(${standTargets.createdAt} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      })
      .from(standTargets)
      .innerJoin(standTargetRevisions, currentRevision)
      .where(
        and(
          eq(standTargets.companyId, companyId),
          enabledOnly ? eq(standTargets.enabled, true) : undefined,
          sql`${standTargets.createdAt}<=${upper}::timestamptz`,
          after
            ? sql`(${standTargets.createdAt},${standTargets.id})>(${after.at}::timestamptz,${after.id})`
            : undefined,
        ),
      )
      .orderBy(asc(standTargets.createdAt), asc(standTargets.id))
      .limit(limit + 1);
    const selected = rows.slice(0, limit);
    const last = selected.at(-1);

    return {
      items: selected.map((row) => targetDto(row.head, row.componentIds)),
      nextCursor:
        rows.length > limit && last
          ? encodeKeysetCursor(cursorNamespace, {
              version: 1,
              scope,
              at: last.at,
              id: last.head.id,
              upper,
            })
          : null,
    };
  });
}

const routingLog = pino({
  name: "stand-operations.routing",
  level: process.env.LOG_LEVEL ?? "info",
});

export type StandTargetRouteOptions = Readonly<{
  allowDisabled?: boolean;
  operationId?: string;
  specialistHostId?: string;
}>;

/**
 * Resolve the owning direct execution host for a stand target.
 * Stand connector operations are strictly `directOnly` and NEVER route
 * through an outbound remote specialist's execution channel.
 */
export async function resolveStandTargetOwnerHost(
  db: Pick<Db, "select">,
  targetId: string,
  options: StandTargetRouteOptions = {},
): Promise<ExecutionHost> {
  const [target] = await db
    .select({ id: standTargets.id, enabled: standTargets.enabled })
    .from(standTargets)
    .where(eq(standTargets.id, targetId))
    .limit(1);

  if (!target || (!options.allowDisabled && !target.enabled)) {
    throw unavailable();
  }

  const [directHost] = await db
    .select()
    .from(executionHosts)
    .where(
      and(
        eq(executionHosts.kind, "local_direct"),
        isNull(executionHosts.retiredAt),
        eq(executionHosts.readiness, "ready"),
      ),
    )
    .orderBy(
      sql`CASE WHEN ${executionHosts.hostKey} = 'local' THEN 0 ELSE 1 END`,
      asc(executionHosts.id),
    )
    .limit(1);

  if (!directHost) {
    routingLog.warn(
      {
        targetId,
        operationId: options.operationId ?? null,
        specialistHostId: options.specialistHostId ?? null,
        reason: "stand_connector_route_unavailable",
      },
      "stand target has no ready direct connector host route",
    );
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "No ready direct stand connector route is available for this target",
      {
        details: {
          reason: "stand_connector_route_unavailable",
          targetId,
        },
      },
    );
  }

  return directHost;
}

/**
 * Resolve the direct stand-connector transport for a stand target, keeping
 * stand operations strictly isolated from the invoking specialist's host.
 */
export async function resolveStandTargetTransport(
  db: Pick<Db, "select">,
  targetId: string,
  options: StandTargetRouteOptions = {},
): Promise<Readonly<{ host: ExecutionHost | null; transport: ExecutionHostTransport }>> {
  let host: ExecutionHost | null = null;
  let transport: ExecutionHostTransport;

  try {
    host = await resolveStandTargetOwnerHost(db, targetId, options);
    transport = transportForExecutionHost(host);
  } catch (error) {
    const isRouteUnavailable =
      error instanceof MaisterError &&
      error.code === "EXECUTOR_UNAVAILABLE" &&
      (error.details as { reason?: string } | undefined)?.reason ===
        "stand_connector_route_unavailable";
    if (!isRouteUnavailable || options.specialistHostId) throw error;

    // Single-host installations (and direct recovery/observation calls before
    // localHost() has populated execution_hosts) fall back to defaultTransport()
    // ONLY when the host registry is completely uninitialized (0 rows). Once any
    // execution host exists in execution_hosts (retired/unavailable local_direct
    // or outbound remote hosts), stand routing stays strictly fail-closed.
    const [anyHost] = await db
      .select({ id: executionHosts.id })
      .from(executionHosts)
      .limit(1);
    if (anyHost) throw error;
    transport = defaultTransport();
  }

  if (
    typeof transport.observeStandOperation !== "function" ||
    typeof transport.readStandLogs !== "function" ||
    typeof transport.verifyStandOperation !== "function" ||
    typeof transport.dispatchStandRestart !== "function" ||
    typeof transport.readStandReceipt !== "function"
  ) {
    routingLog.warn(
      {
        targetId,
        operationId: options.operationId ?? null,
        connectorHostId: host?.id ?? null,
        reason: "stand_connector_route_unavailable",
      },
      "selected direct host transport lacks stand connector operations",
    );
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "The stand target's direct execution host does not expose stand connector operations",
      {
        details: {
          reason: "stand_connector_route_unavailable",
          targetId,
          hostId: host?.id ?? null,
        },
      },
    );
  }

  routingLog.info(
    {
      operationId: options.operationId ?? null,
      targetId,
      specialistHostId: options.specialistHostId ?? null,
      connectorHostId: host?.id ?? null,
    },
    "stand operation routed to target direct connector host",
  );

  return { host, transport };
}

/**
 * Verify before reserving or preparing a remote company workload that every
 * referenced stand target has a ready direct stand-connector route.
 */
export async function assertCompanyStandTargetsRoutable(
  db: Pick<Db, "select">,
  companyId: string,
  targetIds: readonly string[],
): Promise<void> {
  const uniqueIds = [...new Set(targetIds.filter((id) => id.length > 0))];
  if (uniqueIds.length === 0) return;

  const matchedTargets = await db
    .select({ id: standTargets.id })
    .from(standTargets)
    .where(
      and(
        eq(standTargets.companyId, companyId),
        inArray(standTargets.id, uniqueIds),
      ),
    );

  for (const target of matchedTargets) {
    await resolveStandTargetTransport(db, target.id);
  }
}
