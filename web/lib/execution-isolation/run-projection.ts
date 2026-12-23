import "server-only";

import type {
  RunIsolationProjection,
  RunIsolationSlot,
} from "./run-projection-contract";
import type { Db } from "@/lib/execution-host/db";

import { createHash } from "node:crypto";

import { and, desc, eq, ne, sql } from "drizzle-orm";

import {
  executionCommands,
  executionIsolationBindings as bindings,
  runs,
  runSessionIncarnations,
  runSessions,
} from "@/lib/db/schema";
import { readRetainedIsolationDemand } from "@/lib/execution-host/operation-demand";

const MAX_SLOTS = 64;
const BROWSER_SLOT_KEY = /^[^\x00-\x1f\x7f]{1,256}$/u;
const ISOLATED_SLOT_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u;
const WORKSPACE_COMMAND_SLOT_SQL = sql.raw("'workspace_command'");

const effectiveSlotKey = sql<string>`CASE WHEN ${bindings.ownerKind} = 'workspace_command' THEN ${WORKSPACE_COMMAND_SLOT_SQL} ELSE ${bindings.slotKey} END`;
const statePriority = sql`CASE WHEN ${bindings.state} = 'held' THEN 0 WHEN ${bindings.state} <> 'retired' THEN 1 ELSE 2 END`;

type BindingLifecycle = typeof bindings.$inferSelect.state;

const RETIREMENT: Record<BindingLifecycle, RunIsolationSlot["retirement"]> = {
  pending: "pending",
  applied: "active",
  retiring: "pending",
  held: "held",
  retired: "verified",
};

export async function readRunIsolationProjection(
  db: Db,
  runId: string,
): Promise<RunIsolationProjection> {
  const [{ isolation }, sessions, evidence, priorScopes] = await Promise.all([
    readRetainedIsolationDemand(db, runId),
    db
      .select({ slotKey: runSessions.sessionName })
      .from(runSessions)
      .where(eq(runSessions.runId, runId))
      .orderBy(runSessions.sessionName)
      .limit(MAX_SLOTS),
    db
      .selectDistinctOn([effectiveSlotKey], {
        slotKey: effectiveSlotKey,
        state: bindings.state,
        driver: bindings.driver,
        currentProof: sql<boolean>`
        ${bindings.appliedAt} IS NOT NULL AND (
          ${bindings.ownerKind} = 'workspace_command' OR
          ${runSessions.hostSessionId} IS NOT DISTINCT FROM ${runSessionIncarnations.hostSessionId}
             AND ${runSessions.id} IS NOT NULL
        )`,
        workspace: sql<
          RunIsolationSlot["workspace"]
        >`${bindings.isolationIntent}->'policy'->>'workspace'`,
        noStart: sql<boolean>`${bindings.retirementKind} = 'no_start'`,
      })
      .from(bindings)
      .innerJoin(
        runs,
        and(
          eq(runs.id, bindings.runId),
          eq(runs.executionAssignmentId, bindings.assignmentId),
        ),
      )
      .innerJoin(
        executionCommands,
        eq(executionCommands.id, bindings.commandId),
      )
      .leftJoin(
        runSessionIncarnations,
        eq(runSessionIncarnations.id, bindings.incarnationId),
      )
      .leftJoin(
        runSessions,
        eq(runSessions.id, runSessionIncarnations.runSessionId),
      )
      .where(eq(bindings.runId, runId))
      .orderBy(
        effectiveSlotKey,
        statePriority,
        desc(executionCommands.createdAt),
        desc(bindings.id),
      )
      .limit(MAX_SLOTS),
    db
      .selectDistinctOn([effectiveSlotKey], {
        slotKey: effectiveSlotKey,
        state: bindings.state,
        workspace: sql<
          RunIsolationSlot["workspace"]
        >`${bindings.isolationIntent}->'policy'->>'workspace'`,
      })
      .from(bindings)
      .innerJoin(runs, eq(runs.id, bindings.runId))
      .where(
        and(
          eq(bindings.runId, runId),
          sql`${bindings.assignmentId} IS DISTINCT FROM ${runs.executionAssignmentId}`,
          ne(bindings.state, "retired"),
        ),
      )
      .orderBy(effectiveSlotKey, statePriority, desc(bindings.id))
      .limit(MAX_SLOTS),
  ]);
  const decisions = [
    ...(isolation?.slots ?? []),
    ...(isolation?.workspace ? [isolation.workspace] : []),
  ];
  const evidenceBySlot = new Map(
    evidence.flatMap((row) =>
      row.slotKey && ISOLATED_SLOT_KEY.test(row.slotKey)
        ? [[row.slotKey, row] as const]
        : [],
    ),
  );
  const priorScopeBySlot = new Map(
    priorScopes.flatMap((row) =>
      row.slotKey && ISOLATED_SLOT_KEY.test(row.slotKey)
        ? [[row.slotKey, row] as const]
        : [],
    ),
  );
  const decisionsBySlot = new Map(
    decisions.map((decision) => [decision.slot, decision]),
  );
  const slotKeys = new Set([
    ...decisionsBySlot.keys(),
    ...evidenceBySlot.keys(),
    ...priorScopeBySlot.keys(),
    ...sessions
      .map(({ slotKey }) => slotKey)
      .filter((key) => BROWSER_SLOT_KEY.test(key)),
  ]);
  const slots = [...slotKeys]
    .slice(0, MAX_SLOTS)
    .map((internalSlotKey): RunIsolationSlot => {
      const alias = createHash("sha256")
        .update(JSON.stringify([runId, internalSlotKey]))
        .digest("hex");
      const slotKey = `slot-${alias}`;
      const decision = decisionsBySlot.get(internalSlotKey);
      const binding = evidenceBySlot.get(internalSlotKey);
      const priorScope = priorScopeBySlot.get(internalSlotKey);
      const priorScopeHeld = priorScope !== undefined;

      if (!decision?.required && !binding && !priorScopeHeld) {
        return {
          slotKey,
          class: "legacy",
          os: null,
          workspace: null,
          status: "unverified",
          retirement: "unknown",
          limitingLayer: null,
          action: null,
        };
      }

      const os =
        binding?.driver === "darwin_seatbelt"
          ? "darwin"
          : binding?.driver === "linux_bwrap"
            ? "linux"
            : null;
      const workspace =
        decision?.policy.workspace ??
        binding?.workspace ??
        priorScope?.workspace ??
        null;
      const verified = Boolean(binding?.currentProof && os && workspace);
      const unavailable =
        !verified &&
        Boolean(
          binding?.noStart ||
            binding?.state === "held" ||
            priorScope?.state === "held",
        );

      return {
        slotKey,
        class: "isolated",
        os: verified ? os : null,
        workspace,
        status: verified
          ? "verified"
          : unavailable
            ? "unavailable"
            : "requested",
        retirement: priorScopeHeld
          ? "held"
          : binding && (verified || binding.state !== "applied")
            ? RETIREMENT[binding.state]
            : binding
              ? "unknown"
              : "not_started",
        limitingLayer: unavailable ? "host" : null,
        action:
          priorScopeHeld || binding?.state === "held"
            ? "retry_verification"
            : unavailable
              ? "choose_host"
              : null,
      };
    });

  return { version: 1, slots };
}
