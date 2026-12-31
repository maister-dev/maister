import "server-only";

import type { PlatformRunnerProvider } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";

import { eq } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import pino from "pino";
import { z } from "zod";

import { requireGlobalRole } from "@/lib/authz";
import {
  PERMISSION_POLICIES,
  getAdapterSupport,
  type AdapterId,
  type PermissionPolicy,
  type ProviderKind,
} from "@/lib/acp-runners/adapter-support";
import { evaluateRunnerReadiness } from "@/lib/acp-runners/readiness";
import {
  loadRunnerUsageReferences,
  type RunnerUsageReference,
} from "@/lib/acp-runners/usage";
import { getDb } from "@/lib/db/client";
import { platformAcpRunners } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import {
  executionHosts,
  type SupervisorDiagnostics,
} from "@/lib/execution-host";
import {
  type SettingsSubmission,
  assertIsolationMutationOrigin,
  parseIsolationPatch,
  prepareRunnerIsolationWrite,
  readSettingsBody,
  recordIsolationEdit,
  runnerSettingsError,
} from "@/lib/execution-isolation/settings";

const log = pino({
  name: "api-admin-acp-runner",
  level: process.env.LOG_LEVEL ?? "info",
});

const providerSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("anthropic") }).strict(),
  z
    .object({
      kind: z.literal("anthropic_compatible"),
      baseUrl: z.string().url().optional(),
      authToken: z
        .string()
        .regex(/^env:[A-Za-z_][A-Za-z0-9_]*$/)
        .optional(),
    })
    .strict(),
  z.object({ kind: z.literal("openai") }).strict(),
  z
    .object({
      kind: z.literal("openai_compatible"),
      baseUrl: z.string().url().optional(),
      apiKey: z
        .string()
        .regex(/^env:[A-Za-z_][A-Za-z0-9_]*$/)
        .optional(),
      wireApi: z.literal("responses").optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("google_gemini"),
      apiKey: z
        .string()
        .regex(/^env:[A-Za-z_][A-Za-z0-9_]*$/)
        .optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("google_vertex"),
      projectId: z.string().min(1).optional(),
      location: z.string().min(1).optional(),
      apiKey: z
        .string()
        .regex(/^env:[A-Za-z_][A-Za-z0-9_]*$/)
        .optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("google_gateway"),
      baseUrl: z.string().url().optional(),
      apiKey: z
        .string()
        .regex(/^env:[A-Za-z_][A-Za-z0-9_]*$/)
        .optional(),
    })
    .strict(),
  z.object({ kind: z.literal("agent_native") }).strict(),
]);

const runnerEnvSchema = z.record(
  z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
  z
    .string()
    .refine(
      (value) => !value.includes("\0"),
      "env value must not contain null byte",
    )
    .refine(
      (value) =>
        !value.startsWith("env:") || /^env:[A-Za-z_][A-Za-z0-9_]*$/.test(value),
      "env ref value must be env:NAME",
    ),
);

const patchBodySchema = z
  .object({
    model: z.string().trim().min(1).optional(),
    env: runnerEnvSchema.optional(),
    provider: providerSchema.optional(),
    permissionPolicy: z.enum(PERMISSION_POLICIES).optional(),
    enabled: z.boolean().optional(),
    isolation: z.unknown().optional(),
  })
  .strict()
  .refine((body) => Object.keys(body).length > 0, {
    message: "no fields to update",
  });

type RouteParams = { params: Promise<{ runnerId: string }> };
type LoadedRunner = {
  readonly adapter: AdapterId;
  readonly capabilityAgent: AdapterId;
  readonly enabled: boolean;
  readonly permissionPolicy: PermissionPolicy;
  readonly provider: PlatformRunnerProvider;
};

function statusForCode(code: string): number {
  switch (code) {
    case "UNAUTHENTICATED":
      return 401;
    case "UNAUTHORIZED":
    case "PASSWORD_CHANGE_REQUIRED":
    case "ACCOUNT_INACTIVE":
      return 403;
    case "CONFIG":
      return 422;
    case "PRECONDITION":
    case "CONFLICT":
      return 409;
    default:
      return 500;
  }
}

function errorResponse(
  err: unknown,
  runnerId: string,
  submitted: SettingsSubmission = {},
): NextResponse {
  if (isMaisterError(err)) {
    return NextResponse.json(runnerSettingsError(err, submitted), {
      status: statusForCode(err.code),
    });
  }

  log.error(
    { runnerId, errorType: err instanceof Error ? err.name : "unknown" },
    "platform ACP runner mutation error",
  );

  return NextResponse.json(
    { code: "CRASH", message: "internal error" },
    { status: 500 },
  );
}

async function loadDiagnosticsForReadiness(): Promise<{
  diagnostics: SupervisorDiagnostics | null;
}> {
  const status = await executionHosts.local().diagnostics({ refresh: true });

  return {
    diagnostics: status.kind === "ready" ? status.diagnostics : null,
  };
}

async function loadRunner(db: Db, runnerId: string): Promise<LoadedRunner> {
  const rows = await db
    .select({
      adapter: platformAcpRunners.adapter,
      capabilityAgent: platformAcpRunners.capabilityAgent,
      enabled: platformAcpRunners.enabled,
      permissionPolicy: platformAcpRunners.permissionPolicy,
      provider: platformAcpRunners.provider,
    })
    .from(platformAcpRunners)
    .where(eq(platformAcpRunners.id, runnerId));
  const runner = rows[0];

  if (!runner) {
    throw new MaisterError("PRECONDITION", `ACP runner not found: ${runnerId}`);
  }

  return runner;
}

function assertProviderSupported(args: {
  readonly adapter: AdapterId;
  readonly providerKind: ProviderKind;
  readonly permissionPolicy: PermissionPolicy;
}): void {
  const adapter = getAdapterSupport().find((item) => item.id === args.adapter);

  if (!adapter) {
    throw new MaisterError("CONFIG", `unsupported adapter: ${args.adapter}`);
  }
  if (!adapter.providerKinds.includes(args.providerKind)) {
    throw new MaisterError(
      "CONFIG",
      `provider ${args.providerKind} is not supported by adapter ${args.adapter}`,
    );
  }
  if (!adapter.permissionPolicies.includes(args.permissionPolicy)) {
    throw new MaisterError(
      "CONFIG",
      `permission policy ${args.permissionPolicy} is not supported by adapter ${args.adapter}`,
    );
  }
}

async function assertCanDisable(
  db: Db,
  runnerId: string,
  enabled: boolean | undefined,
): Promise<void> {
  if (enabled !== false) return;

  const { inUse, visible } = await loadRunnerUsageReferences(db, runnerId);

  if (inUse) {
    throw new MaisterError(
      "CONFLICT",
      visible.length
        ? `cannot disable ACP runner ${runnerId}; referenced by ${visible.length} usage references`
        : `cannot disable ACP runner ${runnerId} while in use`,
    );
  }
}

function summarizeRefs(refs: RunnerUsageReference[]): string {
  return refs
    .map((ref) => {
      switch (ref.kind) {
        case "platformDefault":
          return "platformDefault";
        case "projectDefault":
          return `projectDefault:${ref.projectId}`;
        case "platformFlowDefault":
          return `platformFlowDefault:${ref.flowRevisionId}`;
        case "projectFlowDefault":
          return `projectFlowDefault:${ref.projectId}`;
        case "flowStepRemap":
          return `flowStepRemap:${ref.slotKey}`;
        case "activeRun":
          return `activeRun:${ref.runId}`;
        case "activeRunSession":
          return `activeRunSession:${ref.runId}:${ref.sessionName}`;
        case "historicalRunSnapshot":
          return `historicalRunSnapshot:${ref.runId}`;
        case "scratchRun":
          return `scratchRun:${ref.runId}`;
        default:
          return ref satisfies never;
      }
    })
    .join(", ");
}

export async function DELETE(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runnerId } = await params;

  try {
    await requireGlobalRole("admin");

    const db = getDb();

    await loadRunner(db, runnerId);

    const { inUse, visible } = await loadRunnerUsageReferences(db, runnerId);

    if (inUse) {
      log.info(
        { runnerId, refs: visible.length },
        "platform ACP runner delete blocked",
      );
      throw new MaisterError(
        "CONFLICT",
        visible.length
          ? `cannot delete ACP runner ${runnerId}; referenced by: ${summarizeRefs(visible)}`
          : `cannot delete ACP runner ${runnerId} while in use`,
      );
    }

    await db
      .delete(platformAcpRunners)
      .where(eq(platformAcpRunners.id, runnerId));

    log.info({ runnerId }, "platform ACP runner deleted");

    return new NextResponse(null, { status: 204 });
  } catch (err) {
    return errorResponse(err, runnerId);
  }
}

export async function PATCH(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runnerId } = await params;

  let submitted: SettingsSubmission = null;

  try {
    const actor = await requireGlobalRole("admin");
    const body = await readSettingsBody(req, patchBodySchema, {
      requireOrigin: false,
    });

    submitted = body;
    const { isolation, ...changes } = body;

    if (isolation !== undefined) assertIsolationMutationOrigin(req);
    const patch =
      isolation === undefined ? undefined : parseIsolationPatch(isolation);
    const diagnostics = await loadDiagnosticsForReadiness();

    await getDb().transaction(async (tx) => {
      const columns = patch
        ? await prepareRunnerIsolationWrite(tx, actor.id, runnerId, patch)
        : undefined;
      const currentRunner = await loadRunner(tx, runnerId);

      await assertCanDisable(tx, runnerId, changes.enabled);
      const nextRunner = { ...currentRunner, ...changes };

      assertProviderSupported({
        adapter: nextRunner.adapter,
        providerKind: nextRunner.provider.kind,
        permissionPolicy: nextRunner.permissionPolicy,
      });
      const readiness = evaluateRunnerReadiness({
        runner: nextRunner,
        diagnostics: diagnostics.diagnostics,
      });

      await tx
        .update(platformAcpRunners)
        .set({
          ...changes,
          ...columns,
          readinessStatus: readiness.status,
          readinessReasons: readiness.reasons,
          updatedAt: new Date(),
        })
        .where(eq(platformAcpRunners.id, runnerId));
      if (columns) {
        await recordIsolationEdit(
          tx,
          { scope: "runner", ownerId: runnerId, actorUserId: actor.id },
          columns,
        );
      }
    });

    return NextResponse.json({ ok: true });
  } catch (err) {
    return errorResponse(err, runnerId, submitted);
  }
}
