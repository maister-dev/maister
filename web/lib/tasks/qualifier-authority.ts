import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { PublicCredential, TokenActor } from "@/lib/tokens/verify";

import { eq } from "drizzle-orm";
import pino from "pino";

import { runs } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { lockPublicProjectAuthority } from "@/lib/tokens/public-project-authority";
import { tokenHasExactScope } from "@/lib/tokens/scopes";

const log = pino({
  name: "task-qualifier-authority",
  level: process.env.LOG_LEVEL ?? "info",
});

/**
 * ADR-255 (DAR-02, EDGE-DAR-01): verifies that an `agent` bearer token is
 * bound to an active (`Running`), same-project, declared operational qualifier
 * Run. Ordinary `code_delivery` agents holding default `tasks:triage` scope,
 * settled qualifiers, unbound agent tokens, and cross-project qualifiers are
 * all refused `403 UNAUTHORIZED` (`qualifier_token_required`).
 */
export async function assertActiveProjectQualifierRun(
  db: Db,
  input: Readonly<{
    projectId: string;
    actor: TokenActor;
    taskId?: string;
  }>,
): Promise<Readonly<{ runId: string; agentId: string }>> {
  const { projectId, actor, taskId } = input;

  if (
    actor.tokenKind !== "agent" ||
    actor.projectId !== projectId ||
    !actor.boundRunId ||
    !actor.agentId
  ) {
    log.warn(
      {
        projectId,
        tokenId: actor.tokenId,
        tokenKind: actor.tokenKind,
        agentId: actor.agentId,
        boundRunId: actor.boundRunId,
        reason: "qualifier_token_required",
      },
      "task qualifier authority refused: missing bound project agent token",
    );
    throw new MaisterError(
      "UNAUTHORIZED",
      "An active project-bound qualifier run is required",
      { details: { reason: "qualifier_token_required" } },
    );
  }

  const [run] = await db
    .select({
      id: runs.id,
      projectId: runs.projectId,
      taskId: runs.taskId,
      status: runs.status,
      runKind: runs.runKind,
      agentKind: runs.agentKind,
      agentId: runs.agentId,
      sourceAgentId: runs.sourceAgentId,
      taskQualificationSnapshot: runs.taskQualificationSnapshot,
      resultContract: runs.resultContract,
    })
    .from(runs)
    .where(eq(runs.id, actor.boundRunId))
    .limit(1);

  const declaredRole =
    run?.resultContract?.kind === "agent_operational"
      ? (run.resultContract.definition.taskQualification?.role ?? null)
      : null;
  const runAgentId = run ? (run.sourceAgentId ?? run.agentId) : null;

  const valid =
    run !== undefined &&
    run.projectId === projectId &&
    run.status === "Running" &&
    run.runKind === "agent" &&
    run.agentKind === "operational" &&
    run.taskQualificationSnapshot?.role === "qualifier" &&
    declaredRole === "qualifier" &&
    runAgentId === actor.agentId &&
    (taskId === undefined ||
      (run.taskId === taskId &&
        run.taskQualificationSnapshot.taskId === taskId));

  if (!valid) {
    log.warn(
      {
        projectId,
        tokenId: actor.tokenId,
        agentId: actor.agentId,
        boundRunId: actor.boundRunId,
        runStatus: run?.status ?? null,
        runKind: run?.runKind ?? null,
        agentKind: run?.agentKind ?? null,
        snapshotRole: run?.taskQualificationSnapshot?.role ?? null,
        declaredRole,
        reason: "qualifier_token_required",
      },
      "task qualifier authority refused: bound run is not an active project qualifier",
    );
    throw new MaisterError(
      "UNAUTHORIZED",
      "An active project-bound qualifier run is required",
      { details: { reason: "qualifier_token_required" } },
    );
  }

  return { runId: run.id, agentId: actor.agentId };
}

/**
 * ADR-255 (DAR-02, EDGE-DAR-01): shared gate for the target catalog and
 * structured qualification routing. Writes also bind a qualifier to the task.
 * Requires exact non-wildcard `tasks:triage` scope (refusing wildcard-only `*`)
 * plus either a classified public triage credential (`P`/`U` with live `editTask`
 * enforced by `handleExt`, or project-bound `S`) OR an active project-bound
 * operational qualifier Run (`agent` token). Orchestrator run tokens and
 * ordinary project agents are refused `403 UNAUTHORIZED`.
 */
export async function assertTaskRoutingAuthority(
  db: Db,
  input: Readonly<{
    projectId: string;
    actor: TokenActor;
    taskId?: string;
  }>,
): Promise<void> {
  const { projectId, actor } = input;

  if (!tokenHasExactScope(actor.scopes, "tasks:triage")) {
    log.warn(
      {
        projectId,
        tokenId: actor.tokenId,
        tokenKind: actor.tokenKind,
        publicCredential: actor.publicCredential ?? null,
        reason: "exact_triage_scope_required",
      },
      "task routing refused: exact tasks:triage scope required",
    );
    throw new MaisterError(
      "UNAUTHORIZED",
      "Exact tasks:triage scope is required for task routing",
      { details: { reason: "exact_triage_scope_required" } },
    );
  }

  if (actor.tokenKind === "agent") {
    await assertActiveProjectQualifierRun(db, input);

    return;
  }

  if (
    actor.publicCredential !== "P" &&
    actor.publicCredential !== "U" &&
    actor.publicCredential !== "S"
  ) {
    log.warn(
      {
        projectId,
        tokenId: actor.tokenId,
        tokenKind: actor.tokenKind,
        originKind: actor.originKind ?? null,
        reason: "qualifier_token_required",
      },
      "task routing refused: non-public non-qualifier credential",
    );
    throw new MaisterError(
      "UNAUTHORIZED",
      "An active project-bound qualifier run or authorized triage token is required",
      { details: { reason: "qualifier_token_required" } },
    );
  }
}

/** Revalidate the issuing grant under lock on both publication and replay. */
export async function lockPublicTaskRoutingAuthority(
  tx: Db,
  projectId: string,
  author: Readonly<{
    publicCredential?: PublicCredential;
    tokenId: string;
    userId: string | null;
  }>,
): Promise<void> {
  if (!author.publicCredential)
    throw new MaisterError(
      "UNAUTHORIZED",
      "A public triage grant is required",
      {
        details: { reason: "qualification_author_revoked" },
      },
    );
  await lockPublicProjectAuthority(
    tx,
    {
      kind: author.publicCredential,
      tokenId: author.tokenId,
      ownerUserId: author.userId,
    },
    projectId,
    ["tasks:triage"],
    ["editTask"],
    { exactScopes: ["tasks:triage"] },
  );
}
