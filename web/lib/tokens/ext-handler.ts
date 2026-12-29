import "server-only";

import type { ProjectAction } from "@/lib/authz";
import type { TokenAuditInput } from "@/lib/tokens/audit";
import type { TokenActor } from "@/lib/tokens/verify";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";

import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import pino from "pino";
import { ZodError } from "zod";

import { canAgentReachProject } from "@/lib/agents/cross-project-reach";
import { requireProjectActionForUser } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { assertNativeProjectStoreWrite } from "@/lib/brain/knowledge-project-sinks";
import * as schemaModule from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { queryErrorDiagnostics } from "@/lib/db/pg-error";
import {
  admitLibrarianOperation,
  markLibrarianOperationUnknown,
  refuseLibrarianOperation,
  settleLibrarianOperation,
  type LibrarianOperationResult,
  type AdmittedLibrarianOperation,
} from "@/lib/librarian/operations";
import {
  bumpTokenLastUsed,
  recordTokenAudit,
  tokenAuditIdentity,
} from "@/lib/tokens/audit";
import { tokenHasScope } from "@/lib/tokens/scopes";
import {
  externalWritePaused,
  isExternalReadOnlyEndpoint,
} from "@/lib/tokens/external-write-drain";
import {
  type PublicCredential,
  httpStatusForTokenAuth,
  TokenAuthError,
  verifyToken,
} from "@/lib/tokens/verify";

// FIXME(any): dual drizzle-orm peer-dep variants.
const { projects, librarianTurns } = schemaModule as unknown as Record<
  string,
  any
>;

// FIXME(any): dual drizzle-orm peer-dep variants.
type Db = any;

export type ExtCtx = {
  actor: TokenActor;
  projectId: string;
  scopeLabel: string;
  operationId?: string;
};
type ResolveProjectCtx = { actor: TokenActor; db: Db };
type ResolveScopeCtx = ResolveProjectCtx & { projectId: string };

export type ExtOperationContinuation = Readonly<{
  replay: (
    operation: AdmittedLibrarianOperation,
    context: ExtCtx,
  ) => Promise<NextResponse>;
  refuse: (
    operationId: string,
    response: NextResponse,
    db: ExecutionDb,
  ) => Promise<void>;
}>;

const log = pino({
  name: "ext-token-handler",
  level: process.env.LOG_LEVEL ?? "info",
});

function errorFields(err: unknown): { error: string; stack?: string } {
  if (err instanceof Error) {
    return { error: err.message, stack: err.stack };
  }

  return { error: String(err) };
}

export async function recordRequiredTokenAudit(
  input: TokenAuditInput & {
    operation?: { id: string; result: LibrarianOperationResult };
  },
  db: Db,
): Promise<void> {
  try {
    if (input.operation) {
      await settleLibrarianOperation(input.operation, db);
    }
    await recordTokenAudit(input, db);
  } catch (err) {
    log.error(
      {
        ...queryErrorDiagnostics(err),
        endpoint: input.endpoint,
        method: input.method,
        projectId: input.projectId,
        result: input.result,
        scopeUsed: input.scopeUsed,
        statusCode: input.statusCode,
        tokenId: input.tokenId,
      },
      "[FIX:token-audit-required] token audit write failed",
    );

    throw err;
  }
}

export async function unknownLibrarianEffectResponse(
  input: {
    actor: TokenActor;
    projectId: string;
    operationId: string;
    scopeLabel: string;
    endpoint: string;
    method: string;
    error: unknown;
  },
  db: Db,
): Promise<NextResponse> {
  const errorCode = isMaisterError(input.error)
    ? input.error.code
    : "outcome_unknown";

  await db.transaction(async (tx: Db) => {
    await markLibrarianOperationUnknown(
      { id: input.operationId, errorCode },
      tx,
    );
    await recordRequiredTokenAudit(
      {
        ...tokenAuditIdentity(input.actor),
        projectId: input.projectId,
        scopeUsed: input.scopeLabel,
        endpoint: input.endpoint,
        method: input.method,
        result: "error",
        statusCode: 202,
        operationId: input.operationId,
      },
      tx,
    );
  });
  log.warn(
    {
      operationId: input.operationId,
      endpoint: input.endpoint,
      errorCode,
      ...errorFields(input.error),
    },
    "external librarian effect has an unknown outcome",
  );

  return NextResponse.json(
    { operationId: input.operationId, status: "unknown" },
    { status: 202 },
  );
}

function bumpTokenLastUsedAsync(actor: TokenActor, db: Db): void {
  void bumpTokenLastUsed(actor.tokenId, db).catch((err: unknown) => {
    log.warn(
      {
        ...errorFields(err),
        projectId: actor.projectId,
        tokenId: actor.tokenId,
      },
      "[FIX:token-audit-required] token last-used update failed",
    );
  });
}

export const PROJECT_ACTION_BY_SCOPE: Partial<Record<string, ProjectAction>> = {
  "projects:read": "readBoard",
  "work:read": "readBoard",
  "decisions:read": "readBoard",
  "activity:read": "readBoard",
  "hitl:inbox:read": "readBoard",
  "agents:trigger": "launchRun",
  "agents:read": "readRepoFiles",
  "agents:configure": "editSettings",
  "agents:launch": "launchRun",
  "schedules:manage": "manageSchedules",
  "schedules:trigger": "manageSchedules",
  "scratch:read": "readScratchRun",
  "scratch:start": "launchRun",
  "scratch:message": "operateScratchRun",
  "scratch:control": "operateScratchRun",
  "scratch:share": "operateScratchRun",
  "schedules:read": "readBoard",
  "tasks:create": "createTask",
  "assignments:read": "readBoard",
  "assignments:submit": "launchRun",
  "assignments:update": "launchRun",
  "assignments:recover": "recoverRun",
  "tasks:read": "readBoard",
  "tasks:update": "editTask",
  "tasks:complete": "editTask",
  "tasks:triage": "editTask",
  "comments:read": "readBoard",
  "comments:create": "commentTask",
  "relations:read": "readBoard",
  "relations:create": "manageTaskRelations",
  "relations:delete": "manageTaskRelations",
  "flows:read": "readBoard",
  "runners:read": "readBoard",
  "runs:launch": "launchRun",
  "runs:promote": "promoteRun",
  "runs:message": "launchRun",
  "runs:cancel": "recoverRun",
  "runs:read": "readBoard",
  "runs:collect": "readBoard",
  "runs:delegate": "launchRun",
  "runs:changes:read": "readRepoFiles",
  "runs:artifacts:read": "readRepoFiles",
  "runs:media:read": "readRepoFiles",
  // ADR-141: sync + reopen are promote-class — a user token acting cross-project
  // must clear the SAME bar as internal promote, never the `readBoard` fallback.
  "runs:sync": "promoteRun",
  // ADR-034 amendment: recover + discard are ONE scope over the ONE project
  // action ADR-034 defined for them. Must be mapped — an unmapped scope fails closed.
  "runs:recover": "recoverRun",
  "readiness:read": "readBoard",
  "gates:report": "launchRun",
  "waits:signal": "launchRun",
  "spaces:release:observe": "readRepoFiles",
  "decisions:review": "answerHitl",
  "hitl:read": "readBoard",
  "hitl:lookup:repo": "readRepoFiles",
  "hitl:request": "answerHitl",
  "hitl:respond": "answerHitl",
  "hitl:respond:human": "answerHitl",
  "hitl:attachments:upload": "answerHitl",
  "targets:read": "readBoard",
  "targets:logs": "readRepoFiles",
  "targets:restart": "launchRun",
  "targets:recover": "recoverRun",
  "memory:read": "readBrain",
  "memory:write": "writeBrain",
  "knowledge:read": "readBrain",
  "knowledge:write": "writeBrain",
  "knowledge:manage": "writeBrain",
  "observatory:read": "readBoard",
  "evaluations:context:read": "readBoard",
  "evaluations:evidence:read": "readRepoFiles",
  "evaluations:objective:read": "readBoard",
  "evaluations:result:submit": "launchRun",
  // ADR-152: MUST be mapped — an unmapped write scope fails closed instead of
  // silently resolving to the VIEWER-level action.
  "agent_memory:write": "writeAgentMemory",
  "agent_memory:read": "readRepoFiles",
  "agent_memory:propose": "readRepoFiles",
};

function projectActionForScope(scope: string): ProjectAction | undefined {
  return Object.hasOwn(PROJECT_ACTION_BY_SCOPE, scope)
    ? PROJECT_ACTION_BY_SCOPE[scope]
    : undefined;
}

// ADR-156: the two cross-project refusal sites below are near-identical, so the
// reach exception lives in ONE helper — a future change cannot fix one and miss
// the other. Returns true when a reach-granted agent token may continue;
// everything else keeps the existing existence-hidden 404 (an agent must never
// learn whether a sibling project exists).
async function agentMayReach(
  actor: TokenActor,
  targetProjectId: string,
  scopeLabel: string,
  d: unknown,
): Promise<boolean> {
  if (actor.tokenKind !== "agent" || !actor.agentId) return false;

  const decision = await canAgentReachProject({
    agentId: actor.agentId,
    targetProjectId,
    scopeLabel,
    // Server-derived from the deterministic `agent-run:<runId>` token name —
    // never a request field.
    callingRunId: actor.boundRunId,
    db: d,
  });

  return decision.allowed;
}

const UNPROCESSABLE_PRECONDITION_REASONS = new Set([
  "target_ineligible",
  "continuation_unsupported",
]);

export function httpStatusForExtError(err: MaisterError): number {
  const reason = err.details?.reason;

  if (
    err.code === "PRECONDITION" &&
    typeof reason === "string" &&
    UNPROCESSABLE_PRECONDITION_REASONS.has(reason)
  ) {
    return 422;
  }

  return httpStatusForExtCode(err.code);
}

// Canonical MaisterError `code` → HTTP status for the /api/v1/ext/* surface, so
// sibling routes never diverge. `CONFIG` (a well-formed but unprocessable
// body/config) is 422 across the whole surface; `PRECONDITION`/`CONFLICT` are
// 409 (docs/error-taxonomy.md); a missing executor/supervisor is 503.
export function httpStatusForExtCode(code: string): number {
  switch (code) {
    case "UNAUTHENTICATED":
      return 401;
    case "UNAUTHORIZED":
      return 403;
    case "PRECONDITION":
    case "CONFLICT":
      return 409;
    case "CONFIG":
      return 422;
    case "EXECUTOR_UNAVAILABLE":
    // ADR-122: embedding-provider outage on the memory recall/retain routes.
    case "EMBEDDING_UNAVAILABLE":
      return 503;
    // Supervisor rejected the delivery at the protocol level — terminal upstream
    // failure, distinct from a generic 500.
    case "ACP_PROTOCOL":
      return 502;
    default:
      return 500;
  }
}

type OwnerAdmissionOpts = {
  scopeLabel: string;
  endpoint: string;
  method: string;
};

// A global token acts as its owner, so a project-addressed request is admitted
// only when the owner's LIVE project role allows the scope's action (ADR-046
// for personal tokens, ADR-186 for librarian tokens). A project the owner cannot
// see answers exactly like a missing one. A librarian token whose owner CAN see
// the project but lacks the action gets a 403 naming the action, so the
// librarian can tell the owner why instead of claiming the project is absent.
async function refuseGlobalOwnerAction(
  actor: TokenActor,
  projectId: string,
  opts: OwnerAdmissionOpts,
  auditProjectId: string | null,
  notFoundMessage: string,
  d: Db,
): Promise<NextResponse | null> {
  const action = projectActionForScope(opts.scopeLabel);

  if (!action) {
    await recordRequiredTokenAudit(
      {
        ...tokenAuditIdentity(actor),
        projectId: auditProjectId,
        scopeUsed: opts.scopeLabel,
        endpoint: opts.endpoint,
        method: opts.method,
        result: "error",
        statusCode: 403,
      },
      d,
    );

    return NextResponse.json(
      { code: "UNAUTHORIZED", message: "No public action for scope" },
      { status: 403 },
    );
  }
  let decision: "allow" | "forbidden" | "hidden" = "hidden";

  if (actor.tokenKind === "space_librarian" && actor.ownerUserId) {
    // ADR-229 (SDS-06): a space_librarian turn may ONLY touch projects in its
    // snapshotted selectedProjectIds subset, AND the owner must STILL hold the
    // live project read action on that project. Unselected projects answer 404.
    const selected = actor.spaceDiscussionSelectedProjectIds ?? [];

    if (selected.includes(projectId)) {
      try {
        await requireProjectActionForUser(actor.ownerUserId, projectId, action);
        decision = "allow";
      } catch (err) {
        if (!isMaisterError(err)) throw err;
        decision = "hidden";
      }
    } else {
      decision = "hidden";
    }
  } else if (
    (actor.tokenKind === "user" || actor.tokenKind === "librarian") &&
    actor.ownerUserId
  ) {
    try {
      await requireProjectActionForUser(actor.ownerUserId, projectId, action);
      decision = "allow";
    } catch (err) {
      if (!isMaisterError(err)) throw err;

      if (actor.tokenKind === "librarian" && action !== "readBoard") {
        try {
          await requireProjectActionForUser(
            actor.ownerUserId,
            projectId,
            "readBoard",
          );
          decision = "forbidden";
        } catch (visibilityErr) {
          if (!isMaisterError(visibilityErr)) throw visibilityErr;
        }
      }
    }
  }

  if (actor.tokenKind === "librarian") {
    const entry = {
      turnId: actor.librarianTurnId,
      scope: opts.scopeLabel,
      action,
      projectId,
      decision,
    };

    if (decision === "allow") {
      log.debug(entry, "librarian owner admission");
    } else {
      log.warn(entry, "librarian owner admission refused");
    }
  }

  if (decision === "allow") return null;

  const statusCode = decision === "forbidden" ? 403 : 404;

  await recordRequiredTokenAudit(
    {
      ...tokenAuditIdentity(actor),
      projectId: auditProjectId,
      scopeUsed: opts.scopeLabel,
      endpoint: opts.endpoint,
      method: opts.method,
      result: "error",
      statusCode,
    },
    d,
  );

  return decision === "forbidden"
    ? NextResponse.json(
        {
          code: "UNAUTHORIZED",
          message: `the owner's project role does not allow '${action}'`,
          details: { requiredAction: action },
        },
        { status: 403 },
      )
    : NextResponse.json(
        { code: "NOT_FOUND", message: notFoundMessage },
        { status: 404 },
      );
}

/** Public actions always use the final resolved grant, including project-bound users. */
export async function refusePublicProjectAction(
  actor: TokenActor,
  projectId: string,
  opts: OwnerAdmissionOpts,
  db: ReturnType<typeof getDb>,
  hidden = "resource not found",
): Promise<NextResponse | null> {
  if (!Object.hasOwn(PROJECT_ACTION_BY_SCOPE, opts.scopeLabel)) {
    await recordRequiredTokenAudit(
      {
        ...tokenAuditIdentity(actor),
        projectId,
        scopeUsed: opts.scopeLabel,
        endpoint: opts.endpoint,
        method: opts.method,
        result: "error",
        statusCode: 403,
      },
      db,
    );

    return NextResponse.json(
      { code: "UNAUTHORIZED", message: "No public action for scope" },
      { status: 403 },
    );
  }
  if (actor.publicCredential === "S") return null;

  return refuseGlobalOwnerAction(actor, projectId, opts, projectId, hidden, db);
}

/** Shared bearer verification and identified-failure audit for project and owner-aware entry points. */
export async function authenticateExtRequest(
  req: Request,
  opts: Readonly<{
    scopeLabel: string;
    endpoint: string;
    method: string;
    admitStudioScratchMemory?: true;
    publicCredentials?: readonly PublicCredential[];
  }>,
  d: ReturnType<typeof getDb>,
): Promise<TokenActor | NextResponse> {
  // 1. Extract bearer token.
  const authHeader = req.headers.get("authorization") ?? "";
  const match = /^Bearer (.+)$/i.exec(authHeader);

  if (!match) {
    return NextResponse.json(
      { code: "UNAUTHENTICATED", message: "Missing bearer token" },
      { status: 401 },
    );
  }

  const presented = match[1];

  // 2. Verify token. Unidentifiable (invalid) → 401 with NO audit row.
  let actor: TokenActor;

  try {
    actor = await verifyToken(presented, d);
  } catch (err) {
    if (err instanceof TokenAuthError) {
      const status = httpStatusForTokenAuth(err.kind);

      if (err.tokenId && err.kind !== "invalid") {
        // Identified failure: write audit row, then return the mapped status.
        await recordRequiredTokenAudit(
          {
            tokenId: err.tokenId,
            projectId: err.projectId ?? null,
            actorLabel: "token:?",
            scopeUsed: opts.scopeLabel,
            endpoint: opts.endpoint,
            method: opts.method,
            result: "error",
            statusCode: status,
          },
          d,
        );
      }

      return NextResponse.json(
        {
          code: status === 403 ? "UNAUTHORIZED" : "UNAUTHENTICATED",
          message: err.message,
        },
        { status },
      );
    }

    throw err;
  }

  const profile = req.headers.get("x-maister-mcp-profile");
  // A caller-supplied profile can only narrow the route's own admission.
  const admitted = actor.publicCredential;
  const profileAllowed =
    profile === null ||
    (profile === "personal-assistant" &&
      (admitted === "P" || admitted === "U")) ||
    (profile === "project-integration" &&
      (admitted === "U" || admitted === "S"));

  if (
    !profileAllowed ||
    (opts.publicCredentials &&
      (!admitted || !opts.publicCredentials.includes(admitted)))
  ) {
    await recordRequiredTokenAudit(
      {
        ...tokenAuditIdentity(actor),
        projectId: actor.projectId,
        scopeUsed: opts.scopeLabel,
        endpoint: opts.endpoint,
        method: opts.method,
        result: "error",
        statusCode: 403,
      },
      d,
    );

    return NextResponse.json(
      {
        code: "UNAUTHORIZED",
        message: "Public credential required",
        details: { reason: "public_credential_required" },
      },
      { status: 403, headers: { "Cache-Control": "private, no-store" } },
    );
  }

  if (admitted && externalWritePaused(opts)) {
    await recordRequiredTokenAudit(
      {
        ...tokenAuditIdentity(actor),
        projectId: actor.projectId,
        scopeUsed: opts.scopeLabel,
        endpoint: opts.endpoint,
        method: opts.method,
        result: "error",
        statusCode: 503,
      },
      d,
    );

    return NextResponse.json(
      {
        code: "EXECUTOR_UNAVAILABLE",
        message:
          "External writes are paused. Reconcile accepted work using its receipt.",
        details: { reason: "external_write_paused" },
      },
      { status: 503, headers: { "Cache-Control": "private, no-store" } },
    );
  }

  if (
    actor.originKind === "scratch_personal_memory" &&
    (!opts.admitStudioScratchMemory || req.method !== "GET")
  ) {
    await recordRequiredTokenAudit(
      {
        ...tokenAuditIdentity(actor),
        projectId: null,
        scopeUsed: opts.scopeLabel,
        endpoint: opts.endpoint,
        method: opts.method,
        result: "error",
        statusCode: 403,
      },
      d,
    );
    log.warn(
      { tokenId: actor.tokenId, endpoint: opts.endpoint },
      "[FIX:studio-memory-admission] projectless Scratch credential refused before resource lookup",
    );

    return NextResponse.json(
      {
        code: "UNAUTHORIZED",
        message:
          "This endpoint does not admit a Studio Scratch memory credential",
      },
      { status: 403, headers: { "Cache-Control": "private, no-store" } },
    );
  }

  return actor;
}

type InstallationExtAdapter = Readonly<{
  scope: string;
  work: (actor: TokenActor) => Promise<NextResponse>;
}>;

async function handleInstallationExt(
  actor: TokenActor,
  adapter: InstallationExtAdapter | undefined,
  endpoint: string,
  method: string,
  db: ExecutionDb,
): Promise<NextResponse> {
  let response: NextResponse;

  if (!adapter || !actor.scopes.includes(adapter.scope)) {
    response = NextResponse.json(
      {
        code: "UNAUTHORIZED",
        message: "This endpoint does not admit an installation agent",
      },
      { status: 403, headers: { "Cache-Control": "private, no-store" } },
    );
  } else {
    try {
      response = await adapter.work(actor);
    } catch (error) {
      if (!isMaisterError(error)) throw error;
      const status =
        error.details?.reason === "installation_resource_unavailable"
          ? 404
          : httpStatusForExtCode(error.code);

      response = NextResponse.json(
        { code: error.code, message: error.message },
        { status, headers: { "Cache-Control": "private, no-store" } },
      );
    }
  }
  await recordRequiredTokenAudit(
    {
      ...tokenAuditIdentity(actor),
      projectId: null,
      scopeUsed: adapter?.scope ?? "installation:denied",
      endpoint,
      method,
      result: response.status < 400 ? "ok" : "error",
      statusCode: response.status,
    },
    db,
  );
  await bumpTokenLastUsed(actor.tokenId, db);

  return response;
}

export async function handleExt(
  req: Request,
  opts: {
    slug?: string;
    scopeLabel: string;
    endpoint: string;
    method: string;
    db?: Db;
    // M16 §D: when set, `work` owns the success token_audit_log INSERT inside its
    // own db.transaction (so a rollback discards the audit too). handleExt then
    // SKIPS its success after-audit on a <400 response, but STILL writes the
    // failure audit on >=400 (work never reaches its in-tx audit on failure).
    successAuditInWork?: boolean;
    /** True after work committed an acceptance audit even if delivery later fails. */
    hasCommittedWorkAudit?: () => boolean;
    // Scope enforcement is default-on. A route can explicitly pass
    // requireScope:false only while preserving an older compatibility contract.
    // The 403 body never reveals which scopes the token holds.
    requireScope?: boolean;
    publicCredentials?: readonly PublicCredential[];
    // Mixed native/public routes keep their native owners and enforce the
    // live project action for every classified public caller.
    checkPublicAction?: true;
    allowGlobalActorWithoutProject?: boolean;
    allowCompanyActorWithoutProject?: boolean;
    auditProjectId?: string | null;
    resolveProjectId?: (ctx: ResolveProjectCtx) => Promise<string | null>;
    admitProjectlessResource?: (ctx: ResolveProjectCtx) => Promise<boolean>;
    resolveScopeLabel?: (ctx: ResolveScopeCtx) => Promise<string>;
    // ADR-186: a librarian token is refused unless the route opts in. Opting in
    // is a statement that the route is part of the owner's business-work
    // surface; human-only and coordinator routes never set it.
    admitLibrarian?: boolean;
    // ADR-229: a space_librarian token is refused by default unless the route
    // explicitly opts in AND serves a read-only GET/HEAD request.
    admitSpaceLibrarian?: boolean;
    installation?: InstallationExtAdapter;
    // ADR-186: how a project-less librarian token finds the project a
    // resource-addressed route acts in (the run's project, for example). Other
    // kinds keep their existing admission, so a global personal token's answer
    // on these routes does not change.
    resolveLibrarianProjectId?: (
      ctx: ResolveProjectCtx,
    ) => Promise<string | null>;
    idempotency?: {
      kind: string;
      target: Record<string, string>;
      parseBody: (req: Request, turnId: string) => Promise<unknown>;
      projectReplay?: (
        body: unknown,
        tokenId: string,
        operationId: string,
        original: LibrarianOperationResult,
      ) => Promise<LibrarianOperationResult>;
      keyMaxLength?: 128 | 256;
      continuation?: ExtOperationContinuation;
    };
  },
  work: (ctx: ExtCtx) => Promise<NextResponse>,
): Promise<NextResponse> {
  const d = opts.db ?? getDb();

  const authenticated = await authenticateExtRequest(req, opts, d);

  if (authenticated instanceof NextResponse) return authenticated;
  const actor = authenticated;

  let targetProjectId: string | null = actor.projectId;
  let auditProjectId: string | null =
    "auditProjectId" in opts ? (opts.auditProjectId ?? null) : actor.projectId;

  if (actor.installationScope)
    return handleInstallationExt(
      actor,
      opts.installation,
      opts.endpoint,
      opts.method,
      d,
    );

  if (actor.tokenKind === "librarian" && !opts.admitLibrarian) {
    await recordRequiredTokenAudit(
      {
        ...tokenAuditIdentity(actor),
        projectId: auditProjectId,
        scopeUsed: opts.scopeLabel,
        endpoint: opts.endpoint,
        method: opts.method,
        result: "error",
        statusCode: 403,
      },
      d,
    );
    log.warn(
      {
        turnId: actor.librarianTurnId,
        endpoint: opts.endpoint,
        scope: opts.scopeLabel,
        decision: "not_admitted",
      },
      "librarian token refused on a route that does not admit it",
    );

    return NextResponse.json(
      {
        code: "UNAUTHORIZED",
        message: "this endpoint does not admit a librarian token",
        details: { reason: "librarian_not_admitted" },
      },
      { status: 403 },
    );
  }

  if (
    actor.tokenKind === "space_librarian" &&
    (!opts.admitSpaceLibrarian ||
      (req.method !== "GET" && req.method !== "HEAD"))
  ) {
    await recordRequiredTokenAudit(
      {
        ...tokenAuditIdentity(actor),
        projectId: auditProjectId,
        scopeUsed: opts.scopeLabel,
        endpoint: opts.endpoint,
        method: opts.method,
        result: "error",
        statusCode: 403,
      },
      d,
    );
    log.warn(
      {
        turnId: actor.spaceDiscussionTurnId,
        endpoint: opts.endpoint,
        scope: opts.scopeLabel,
        method: req.method,
        decision: "not_admitted",
      },
      "space_librarian token refused on a route that does not admit it",
    );

    return NextResponse.json(
      {
        code: "UNAUTHORIZED",
        message: "this endpoint does not admit a space_librarian token",
        details: { reason: "space_librarian_not_admitted" },
      },
      { status: 403 },
    );
  }

  // 3. If slug provided: resolve project and validate token project ownership.
  if (opts.slug) {
    const rows = await d
      .select()
      .from(projects)
      .where(eq(projects.slug, opts.slug));
    const project = rows[0];

    if (!project || project.archivedAt) {
      await recordRequiredTokenAudit(
        {
          ...tokenAuditIdentity(actor),
          projectId: actor.projectId,
          scopeUsed: opts.scopeLabel,
          endpoint: opts.endpoint,
          method: opts.method,
          result: "error",
          statusCode: 404,
        },
        d,
      );

      return NextResponse.json(
        { code: "NOT_FOUND", message: "project not found" },
        { status: 404 },
      );
    }

    targetProjectId = project.id;
    auditProjectId = project.id;

    if (
      actor.projectId !== null &&
      project.id !== actor.projectId &&
      !(await agentMayReach(actor, project.id, opts.scopeLabel, d))
    ) {
      await recordRequiredTokenAudit(
        {
          ...tokenAuditIdentity(actor),
          projectId: auditProjectId,
          scopeUsed: opts.scopeLabel,
          endpoint: opts.endpoint,
          method: opts.method,
          result: "error",
          statusCode: 404,
        },
        d,
      );

      return NextResponse.json(
        { code: "NOT_FOUND", message: "project not found" },
        { status: 404 },
      );
    }
  }

  const resolveProjectId =
    opts.resolveProjectId ??
    (actor.tokenKind === "librarian" || actor.tokenKind === "space_librarian"
      ? opts.resolveLibrarianProjectId
      : undefined);

  if (!opts.slug && resolveProjectId) {
    let resolvedProjectId: string | null;

    try {
      resolvedProjectId = await resolveProjectId({ actor, db: d });
    } catch (error) {
      if (!isMaisterError(error) || error.code !== "CONFIG") throw error;
      await recordRequiredTokenAudit(
        {
          ...tokenAuditIdentity(actor),
          projectId: auditProjectId,
          scopeUsed: opts.scopeLabel,
          endpoint: opts.endpoint,
          method: opts.method,
          result: "error",
          statusCode: 422,
        },
        d,
      );

      return NextResponse.json(
        { code: error.code, message: error.message, details: error.details },
        { status: 422 },
      );
    }

    if (
      resolvedProjectId === null &&
      !(await opts.admitProjectlessResource?.({ actor, db: d }))
    ) {
      await recordRequiredTokenAudit(
        {
          ...tokenAuditIdentity(actor),
          projectId: auditProjectId,
          scopeUsed: opts.scopeLabel,
          endpoint: opts.endpoint,
          method: opts.method,
          result: "error",
          statusCode: 404,
        },
        d,
      );

      return NextResponse.json(
        { code: "NOT_FOUND", message: "resource not found" },
        { status: 404 },
      );
    }

    targetProjectId = resolvedProjectId;
    auditProjectId = resolvedProjectId;

    if (
      resolvedProjectId !== null &&
      opts.method !== "GET" &&
      opts.method !== "HEAD" &&
      !isExternalReadOnlyEndpoint(opts.endpoint)
    ) {
      const [resolvedProject] = await d
        .select({ archivedAt: projects.archivedAt })
        .from(projects)
        .where(eq(projects.id, resolvedProjectId));

      if (!resolvedProject || resolvedProject.archivedAt) {
        await recordRequiredTokenAudit(
          {
            ...tokenAuditIdentity(actor),
            projectId: auditProjectId,
            scopeUsed: opts.scopeLabel,
            endpoint: opts.endpoint,
            method: opts.method,
            result: "error",
            statusCode: 404,
          },
          d,
        );

        return NextResponse.json(
          { code: "NOT_FOUND", message: "resource not found" },
          { status: 404 },
        );
      }
    }

    if (
      actor.projectId !== null &&
      resolvedProjectId !== null &&
      actor.projectId !== resolvedProjectId &&
      !(await agentMayReach(actor, resolvedProjectId, opts.scopeLabel, d))
    ) {
      await recordRequiredTokenAudit(
        {
          ...tokenAuditIdentity(actor),
          projectId: auditProjectId,
          scopeUsed: opts.scopeLabel,
          endpoint: opts.endpoint,
          method: opts.method,
          result: "error",
          statusCode: 404,
        },
        d,
      );

      return NextResponse.json(
        { code: "NOT_FOUND", message: "resource not found" },
        { status: 404 },
      );
    }
  }

  if (
    targetProjectId === null &&
    !opts.allowGlobalActorWithoutProject &&
    !(opts.allowCompanyActorWithoutProject && actor.companyId !== undefined)
  ) {
    await recordRequiredTokenAudit(
      {
        ...tokenAuditIdentity(actor),
        projectId: auditProjectId,
        scopeUsed: opts.scopeLabel,
        endpoint: opts.endpoint,
        method: opts.method,
        result: "error",
        statusCode: 403,
      },
      d,
    );

    return NextResponse.json(
      { code: "UNAUTHORIZED", message: "project-bound token required" },
      { status: 403 },
    );
  }

  const scopeLabel = opts.resolveScopeLabel
    ? await opts.resolveScopeLabel({
        actor,
        projectId: targetProjectId ?? "",
        db: d,
      })
    : opts.scopeLabel;

  const isUserOwnedActor =
    actor.tokenKind === "user" ||
    actor.tokenKind === "librarian" ||
    actor.tokenKind === "space_librarian";

  if (
    targetProjectId &&
    (isUserOwnedActor ||
      opts.publicCredentials ||
      (opts.checkPublicAction && actor.publicCredential) ||
      req.headers.has("x-maister-mcp-profile"))
  ) {
    const denied = await refusePublicProjectAction(
      actor,
      targetProjectId,
      { ...opts, scopeLabel },
      d,
      opts.slug ? "project not found" : "resource not found",
    );

    if (denied) return denied;
  }

  // 3b. Scope enforcement. Two facts sit on deliberately opposite sides of one
  // line (ADR-168 D5):
  //   SECRET — which scopes THIS TOKEN HOLDS. The body must never reveal it,
  //     neither directly nor by differing between two callers of this route.
  //   PUBLIC — which scope THIS ROUTE REQUIRES. It is identical for every
  //     caller, published in docs/api/external/operations.openapi.yaml, and
  //     printed in this file. Naming it is what makes a misconfigured token
  //     diagnosable; withholding it protected nothing and cost a Postgres
  //     UPDATE to debug.
  // Widening the first by one field is an erosion. Naming the second is not.
  if (opts.requireScope !== false && !tokenHasScope(actor.scopes, scopeLabel)) {
    await recordRequiredTokenAudit(
      {
        ...tokenAuditIdentity(actor),
        projectId: auditProjectId,
        scopeUsed: scopeLabel,
        endpoint: opts.endpoint,
        method: opts.method,
        result: "error",
        statusCode: 403,
      },
      d,
    );
    bumpTokenLastUsedAsync(actor, d);

    return NextResponse.json(
      {
        code: "UNAUTHORIZED",
        message: `insufficient scope: this endpoint requires '${scopeLabel}'`,
        details: { requiredScope: scopeLabel },
      },
      { status: 403 },
    );
  }

  let operationId: string | undefined;
  let replayedOperation: AdmittedLibrarianOperation | undefined;

  if (
    actor.tokenKind === "librarian" &&
    opts.admitLibrarian &&
    req.method !== "GET" &&
    req.method !== "HEAD" &&
    !opts.idempotency
  ) {
    await recordRequiredTokenAudit(
      {
        ...tokenAuditIdentity(actor),
        projectId: auditProjectId,
        scopeUsed: scopeLabel,
        endpoint: opts.endpoint,
        method: opts.method,
        result: "error",
        statusCode: 503,
      },
      d,
    );

    return NextResponse.json(
      {
        code: "CONFIG",
        message: "librarian effect route has no idempotency contract",
      },
      { status: 503 },
    );
  }

  if (actor.tokenKind === "librarian" && opts.idempotency) {
    if (!opts.successAuditInWork) {
      throw new MaisterError(
        "CONFIG",
        "a librarian operation route must audit inside its domain transaction",
      );
    }

    const key = req.headers.get("Idempotency-Key")?.trim();
    const keyMaxLength = opts.idempotency.keyMaxLength ?? 128;

    if (!key || key.length > keyMaxLength) {
      await recordRequiredTokenAudit(
        {
          ...tokenAuditIdentity(actor),
          projectId: auditProjectId,
          scopeUsed: scopeLabel,
          endpoint: opts.endpoint,
          method: opts.method,
          result: "error",
          statusCode: 422,
        },
        d,
      );

      return NextResponse.json(
        {
          code: "CONFIG",
          message: `Idempotency-Key must contain 1 to ${keyMaxLength} characters`,
        },
        { status: 422 },
      );
    }

    const turn = await d.query.librarianTurns.findFirst({
      where: eq(librarianTurns.id, actor.librarianTurnId),
      columns: { id: true, conversationId: true, segmentId: true },
    });

    if (!turn) {
      throw new MaisterError(
        "PRECONDITION",
        "verified librarian token has no running turn",
      );
    }

    let body: unknown;

    try {
      body = await opts.idempotency.parseBody(req.clone(), turn.id);
    } catch (err) {
      if (isMaisterError(err)) {
        const reason =
          err.details &&
          typeof err.details === "object" &&
          "reason" in err.details
            ? String((err.details as { reason?: unknown }).reason ?? "")
            : "";
        const status =
          reason === "json_body_too_large" || reason === "body_too_large"
            ? 413
            : httpStatusForExtCode(err.code);

        await recordRequiredTokenAudit(
          {
            ...tokenAuditIdentity(actor),
            projectId: auditProjectId,
            scopeUsed: scopeLabel,
            endpoint: opts.endpoint,
            method: opts.method,
            result: "error",
            statusCode: status,
          },
          d,
        );

        return NextResponse.json(
          { code: err.code, message: err.message, details: err.details },
          { status },
        );
      }
      if (!(err instanceof SyntaxError || err instanceof ZodError)) throw err;

      await recordRequiredTokenAudit(
        {
          ...tokenAuditIdentity(actor),
          projectId: auditProjectId,
          scopeUsed: scopeLabel,
          endpoint: opts.endpoint,
          method: opts.method,
          result: "error",
          statusCode: 422,
        },
        d,
      );

      return NextResponse.json(
        { code: "CONFIG", message: "invalid request body" },
        { status: 422 },
      );
    }
    let operation: Awaited<ReturnType<typeof admitLibrarianOperation>>;

    try {
      operation = await admitLibrarianOperation(
        {
          conversationId: turn.conversationId,
          segmentId: turn.segmentId,
          turnId: turn.id,
          idempotencyKey: key,
          kind: opts.idempotency.kind,
          target: opts.idempotency.target,
          body,
          allowDuplicate:
            req.headers.get("X-Maister-Allow-Duplicate") === "true",
        },
        d,
      );
      if (
        operation.reused &&
        operation.status === "succeeded" &&
        operation.result &&
        opts.idempotency.projectReplay
      ) {
        operation = {
          ...operation,
          result: await opts.idempotency.projectReplay(
            body,
            actor.tokenId,
            operation.id,
            operation.result,
          ),
        };
      }
    } catch (err) {
      if (!isMaisterError(err)) throw err;

      const status = httpStatusForExtCode(err.code);

      await recordRequiredTokenAudit(
        {
          ...tokenAuditIdentity(actor),
          projectId: auditProjectId,
          scopeUsed: scopeLabel,
          endpoint: opts.endpoint,
          method: opts.method,
          result: "error",
          statusCode: status,
        },
        d,
      );

      return NextResponse.json(
        { code: err.code, message: err.message, details: err.details },
        { status },
      );
    }

    if (operation.reused && !opts.idempotency.continuation) {
      await recordRequiredTokenAudit(
        {
          ...tokenAuditIdentity(actor),
          operationId: operation.id,
          projectId: auditProjectId,
          scopeUsed: scopeLabel,
          endpoint: opts.endpoint,
          method: opts.method,
          result: operation.status === "succeeded" ? "ok" : "error",
          statusCode: operation.result?.statusCode ?? 202,
        },
        d,
      );

      return operation.result
        ? NextResponse.json(operation.result.body, {
            status: operation.result.statusCode,
          })
        : NextResponse.json(
            { operationId: operation.id, status: operation.status },
            { status: 202 },
          );
    }

    operationId = operation.id;
    if (operation.reused) replayedOperation = operation;
  }

  // 4. Run work().
  let response: NextResponse;

  if (actor.boundRunId && opts.method !== "GET" && opts.method !== "HEAD") {
    try {
      await assertNativeProjectStoreWrite(d, actor.boundRunId, scopeLabel);
    } catch (error) {
      if (
        !isMaisterError(error) ||
        ![
          "native_unclassified_sink",
          "knowledge_reference_unavailable",
        ].includes(String(error.details?.reason))
      )
        throw error;
      await recordRequiredTokenAudit(
        {
          ...tokenAuditIdentity(actor),
          projectId: auditProjectId,
          scopeUsed: scopeLabel,
          endpoint: opts.endpoint,
          method: opts.method,
          result: "error",
          statusCode: 409,
        },
        d,
      );
      log.warn(
        {
          runId: actor.boundRunId,
          tokenId: actor.tokenId,
          scope: scopeLabel,
          reason: error.details?.reason,
        },
        "native unclassified project write refused before effects",
      );

      return NextResponse.json(
        { code: error.code, message: error.message, details: error.details },
        { status: 409 },
      );
    }
  }

  try {
    const context: ExtCtx = {
      actor,
      projectId: targetProjectId ?? "",
      scopeLabel,
      operationId,
    };

    response =
      replayedOperation && opts.idempotency?.continuation
        ? await opts.idempotency.continuation.replay(replayedOperation, context)
        : await work(context);
  } catch (err) {
    // Map TokenAuthError("wrong-project") thrown from authorize callback → 404.
    if (err instanceof TokenAuthError) {
      const status = httpStatusForTokenAuth(err.kind);
      const resp = NextResponse.json(
        { code: "NOT_FOUND", message: err.message },
        { status },
      );

      await recordRequiredTokenAudit(
        {
          ...tokenAuditIdentity(actor),
          projectId: auditProjectId,
          scopeUsed: scopeLabel,
          endpoint: opts.endpoint,
          method: opts.method,
          result: "error",
          statusCode: status,
        },
        d,
      );
      bumpTokenLastUsedAsync(actor, d);

      return resp;
    }

    throw err;
  }

  // 5. Audit the result AFTER work resolves. When `successAuditInWork` is set,
  // `work` already wrote the success audit inside its own transaction — skip the
  // duplicate here on <400. An acceptance recorded before an attempted delivery
  // also suppresses fallback auditing once the acceptance transaction commits.
  const statusCode = response.status;

  if (operationId && statusCode >= 400) {
    if (opts.idempotency?.continuation)
      await opts.idempotency.continuation.refuse(operationId, response, d);
    else {
      const body = (await response.clone().json()) as Record<string, unknown>;

      await refuseLibrarianOperation(
        {
          id: operationId,
          errorCode: typeof body.code === "string" ? body.code : "PRECONDITION",
          statusCode,
          body,
        },
        d,
      );
    }
  }

  if (
    !(opts.successAuditInWork && statusCode < 400) &&
    !opts.hasCommittedWorkAudit?.()
  ) {
    await recordRequiredTokenAudit(
      {
        ...tokenAuditIdentity(actor),
        operationId,
        projectId: auditProjectId,
        scopeUsed: scopeLabel,
        endpoint: opts.endpoint,
        method: opts.method,
        result: statusCode < 400 ? "ok" : "error",
        statusCode,
      },
      d,
    );
  }

  bumpTokenLastUsedAsync(actor, d);

  return response;
}
