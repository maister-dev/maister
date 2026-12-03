import "server-only";

import type { ScratchDetail } from "@/lib/scratch-runs/dialog";
import type { InjectedMemoryBlock } from "@/lib/brain/injected-memory-read";

import { eq, sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import pino from "pino";

import { isAcpContextFailureReason } from "../../../../../runtime/acp-context-failure";

import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import { isBrainSchemaApplied } from "@/lib/brain/guard";
import { loadInjectedMemoryForViewer } from "@/lib/brain/injected-memory-read";
import { assertRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { getDb } from "@/lib/db/client";
import * as schemaModule from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { encodeJsonbSafe } from "@/lib/execution-host/events/jsonb-safe";
import { projectHitlAnswer } from "@/lib/hitl-answer-view";
import { extractOptions } from "@/lib/queries/hitl";
import { parseScratchMessageContent } from "@/lib/run-transcript/transcript";
import { loadActiveRunSession } from "@/lib/runs/active-run-session";
import { readCompactionEvidence } from "@/lib/runs/compaction-evidence";
import { readContextSnapshot } from "@/lib/runs/context-reader";
import { loadScratchTerminalCause } from "@/lib/runs/terminal-cause";
import { assertLocalPackageAssistantActor } from "@/lib/scratch-runs/service";

// FIXME(any): dual drizzle-orm peer-dep variants.
const {
  runs,
  projects,
  hitlRequests,
  scratchAttachments,
  scratchCapabilityProfiles,
  scratchMessages,
  scratchRuns,
  users,
  workspaces,
} = schemaModule as unknown as Record<string, any>;

const log = pino({
  name: "api-scratch-run",
  level: process.env.LOG_LEVEL ?? "info",
});

type RouteParams = { params: Promise<{ runId: string }> };
// FIXME(any): route tests use a minimal drizzle-like fake DB.
type Db = { select: any; update: any };
type ScratchWorkspaceRow = {
  id?: string;
  branch: string;
  removedAt: Date | string | null;
};
type ScratchCapabilityProfileRow = {
  profileDigest: string;
  selectedMcpIds: string[];
  selectedSkillIds: string[];
  selectedRuleIds: string[];
  restrictions: Record<string, unknown>;
  downgradeNotes: Record<string, unknown> | null;
};
type ScratchAttachmentRow = {
  id: string;
  runId: string;
  messageId: string | null;
  kind: string;
  label: string | null;
  value: string;
  fileName: string | null;
  mimeType: string | null;
  byteSize: number | null;
  sha256: string | null;
  createdAt: Date | string;
};
type PendingHitlRow = {
  id: string;
  kind: "permission" | "form" | "human";
  prompt: string;
  schema: unknown;
  respondedAt: Date | null;
  response: unknown;
  responseIsNotNull: boolean;
  humanConfidence: number | null;
};
type PublicRunnerSnapshot = {
  id: string;
  adapter: string;
  capabilityAgent: string;
  model: string;
  providerKind: string;
  permissionPolicy: string;
};

function httpStatusForCode(code: string): number {
  switch (code) {
    case "UNAUTHENTICATED":
      return 401;
    case "UNAUTHORIZED":
    case "PASSWORD_CHANGE_REQUIRED":
    case "ACCOUNT_INACTIVE":
      return 403;
    case "CONFIG":
      return 400;
    case "PRECONDITION":
    case "CONFLICT":
      return 409;
    default:
      return 500;
  }
}

function errorResponse(err: unknown): NextResponse {
  if (isMaisterError(err)) {
    return NextResponse.json(
      { code: err.code, message: err.message },
      { status: httpStatusForCode(err.code) },
    );
  }
  const message = err instanceof Error ? err.message : String(err);

  log.error({ err: message }, "/api/scratch-runs/[runId] error");

  return NextResponse.json(
    { code: "CRASH", message: "internal error" },
    { status: 500 },
  );
}

async function loadScratchRun(db: Db, runId: string) {
  const runRows = await db.select().from(runs).where(eq(runs.id, runId));
  const baseRun = runRows[0];

  if (!baseRun) {
    throw new MaisterError("PRECONDITION", `run not found: ${runId}`);
  }

  // M42 (ADR-114): runner identity + resume handle come from the run's ACTIVE
  // session (run_sessions), not the dropped runs columns.
  const activeSession = await loadActiveRunSession(db, runId);
  const run = {
    ...baseRun,
    runnerId: activeSession?.runnerId ?? null,
    runnerResolutionTier: activeSession?.runnerResolutionTier ?? null,
    capabilityAgent: activeSession?.capabilityAgent ?? null,
    runnerSnapshot: activeSession?.runnerSnapshot ?? null,
    acpSessionId: activeSession?.acpSessionId ?? null,
  };

  if (run.runKind !== "scratch") {
    throw new MaisterError("PRECONDITION", `run is not scratch: ${runId}`);
  }

  const scratchRows = await db
    .select()
    .from(scratchRuns)
    .where(eq(scratchRuns.runId, runId));
  const scratch = scratchRows[0];

  if (!scratch) {
    throw new MaisterError(
      "PRECONDITION",
      `scratch metadata not found: ${runId}`,
    );
  }

  return { run, scratch };
}

function publicWorkspace(
  row: ScratchWorkspaceRow | undefined,
): { id?: string; branch: string; removedAt: Date | string | null } | null {
  if (!row) return null;

  return {
    id: row.id,
    branch: row.branch,
    removedAt: row.removedAt,
  };
}

function publicCapabilityProfile(
  row: ScratchCapabilityProfileRow | undefined,
):
  | (ScratchCapabilityProfileRow & { selectedAgentDefinitionIds: string[] })
  | null {
  if (!row) return null;

  const restrictionIds = Array.isArray(row.restrictions.selectedRestrictionIds)
    ? row.restrictions.selectedRestrictionIds
    : [];
  const agentDefinitionIds = Array.isArray(
    row.restrictions.selectedAgentDefinitionIds,
  )
    ? row.restrictions.selectedAgentDefinitionIds
    : [];

  return {
    profileDigest: row.profileDigest,
    selectedMcpIds: row.selectedMcpIds,
    selectedSkillIds: row.selectedSkillIds,
    selectedRuleIds: row.selectedRuleIds,
    selectedAgentDefinitionIds: agentDefinitionIds,
    restrictions: {
      ...row.restrictions,
      selectedRestrictionIds: restrictionIds,
    },
    downgradeNotes: row.downgradeNotes,
  };
}

// The documented `ScratchMessage`: a message row also carries ledger and
// projection handles (`steer_command_id`, `prompt_dispatch_key`) the browser
// has no use for.
function publicMessage(
  row: {
    id: string;
    runId: string;
    sequence: number;
    role: string;
    content: string;
    supervisorEventId: string | null;
    createdAt: Date;
    delivery: string | null;
  },
  injectedMemory: InjectedMemoryBlock | null = null,
) {
  return {
    id: row.id,
    runId: row.runId,
    sequence: row.sequence,
    role: row.role,
    content: row.content,
    supervisorEventId: row.supervisorEventId,
    createdAt: row.createdAt,
    delivery: row.delivery,
    injectedMemory,
  };
}

function publicAttachment(row: ScratchAttachmentRow) {
  const artifactRef = row.kind === "uploaded_file" ? row.value : null;

  return {
    id: row.id,
    runId: row.runId,
    messageId: row.messageId,
    kind: row.kind,
    label: row.label,
    value: row.value,
    fileName: row.fileName,
    mimeType: row.mimeType,
    byteSize: row.byteSize,
    sha256: row.sha256,
    artifactRef,
    createdAt: row.createdAt,
  };
}

function publicHitlSchema(row: PendingHitlRow): unknown {
  if (row.kind !== "permission") return row.schema;

  return {
    options: extractOptions(row.kind, row.schema),
  };
}

function publicRunnerSnapshot(raw: unknown): PublicRunnerSnapshot | null {
  if (raw === null || typeof raw !== "object") return null;

  const snapshot = raw as {
    id?: unknown;
    adapter?: unknown;
    capabilityAgent?: unknown;
    model?: unknown;
    providerKind?: unknown;
    permissionPolicy?: unknown;
  };

  if (
    typeof snapshot.id !== "string" ||
    typeof snapshot.adapter !== "string" ||
    typeof snapshot.capabilityAgent !== "string" ||
    typeof snapshot.model !== "string" ||
    typeof snapshot.providerKind !== "string" ||
    typeof snapshot.permissionPolicy !== "string"
  ) {
    return null;
  }

  return {
    id: snapshot.id,
    adapter: snapshot.adapter,
    capabilityAgent: snapshot.capabilityAgent,
    model: snapshot.model,
    providerKind: snapshot.providerKind,
    permissionPolicy: snapshot.permissionPolicy,
  };
}

// Only the closed tokens leave the route; anything else the column holds stays
// server-side.
function publicErrorMetadata(
  value: unknown,
): ScratchDetail["scratch"]["errorMetadata"] {
  const metadata = value as {
    cause?: unknown;
    reason?: unknown;
    causeCode?: unknown;
  } | null;

  if (isAcpContextFailureReason(metadata?.reason))
    return { reason: metadata.reason };
  if (metadata?.cause === "host_pressure") return { cause: "host_pressure" };
  if (metadata?.reason === "scratch_dispatch_unknown")
    return { reason: "scratch_dispatch_unknown" };
  if (metadata?.reason === "prompt_terminal_conflict")
    return {
      reason: "prompt_terminal_conflict",
      ...(typeof metadata.causeCode === "string"
        ? { causeCode: metadata.causeCode }
        : {}),
    };

  return null;
}

export async function GET(
  _req: Request,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runId } = await params;

  try {
    const sessionUser = await requireActiveSession();

    const db = getDb() as unknown as Db;
    const { run, scratch } = await loadScratchRun(db, runId);

    // ADR-097: a project scratch run keeps its project-scoped read gate; a
    // project-less local-package assistant run is private to its launching user
    // (created_by_user_id) — any other active user is denied. No lock needed to
    // READ (a crashed transcript stays viewable after the editor lock lapses).
    if (run.projectId) {
      await requireProjectAction(run.projectId, "readScratchRun");
    } else {
      await assertLocalPackageAssistantActor(run, sessionUser.id, {
        requireLock: false,
      });
    }

    const [
      projectRows,
      workspaceRows,
      messageRows,
      attachmentRows,
      profileRows,
      pendingHitlRows,
      creatorRows,
    ] = await Promise.all([
      run.projectId
        ? db.select().from(projects).where(eq(projects.id, run.projectId))
        : Promise.resolve([]),
      db.select().from(workspaces).where(eq(workspaces.runId, runId)),
      db.select().from(scratchMessages).where(eq(scratchMessages.runId, runId)),
      db
        .select()
        .from(scratchAttachments)
        .where(eq(scratchAttachments.runId, runId)),
      db
        .select()
        .from(scratchCapabilityProfiles)
        .where(eq(scratchCapabilityProfiles.runId, runId)),
      db
        .select({
          id: hitlRequests.id,
          kind: hitlRequests.kind,
          prompt: hitlRequests.prompt,
          schema: hitlRequests.schema,
          respondedAt: hitlRequests.respondedAt,
          response: hitlRequests.response,
          responseIsNotNull: sql<boolean>`${hitlRequests.response} is not null`,
          humanConfidence: hitlRequests.humanConfidence,
        })
        .from(hitlRequests)
        .where(eq(hitlRequests.runId, runId)),
      (run.createdByUserId ?? scratch.createdByUserId)
        ? db
            .select()
            .from(users)
            .where(eq(users.id, run.createdByUserId ?? scratch.createdByUserId))
        : Promise.resolve([]),
    ]);
    const creator = creatorRows[0];
    const projectSlug =
      (projectRows[0] as { slug?: string } | undefined)?.slug ?? null;
    const pendingHitl =
      (pendingHitlRows.find(
        (row: PendingHitlRow) => row.respondedAt === null,
      ) as PendingHitlRow | undefined) ?? null;

    const sortedRows = [...messageRows].sort(
      (a: { sequence: number }, b: { sequence: number }) =>
        a.sequence - b.sequence,
    );
    const injectedMemoryByMessageId = new Map<string, InjectedMemoryBlock>();

    if (sortedRows.length > 0 && (await isBrainSchemaApplied(getDb()))) {
      const messageIds = sortedRows.map((row: { id: string }) => row.id);
      const blocks = await loadInjectedMemoryForViewer(
        getDb(),
        sessionUser.id,
        {
          kind: "scratch_messages",
          runId,
          messageIds,
        },
      );

      if (blocks.length > 0) {
        const snapRows = (
          await getDb().execute(sql`
            SELECT id, scratch_message_id
            FROM brain_snapshots
            WHERE id IN (${sql.join(
              blocks.map((block) => sql`${block.snapshotId}`),
              sql`, `,
            )})
              AND run_id = ${runId}
              AND scratch_message_id IS NOT NULL
          `)
        ).rows;
        const blockBySnapId = new Map(blocks.map((b) => [b.snapshotId, b]));

        for (const snapRow of snapRows) {
          const messageId =
            typeof snapRow.scratch_message_id === "string"
              ? snapRow.scratch_message_id
              : null;
          const block = blockBySnapId.get(String(snapRow.id));

          if (messageId && block) {
            injectedMemoryByMessageId.set(messageId, block);
          }
        }
      }
    }

    const messages = sortedRows.map(
      (row: {
        id: string;
        runId: string;
        sequence: number;
        role: string;
        content: string;
        supervisorEventId: string | null;
        createdAt: Date;
        delivery: string | null;
      }) => publicMessage(row, injectedMemoryByMessageId.get(row.id) ?? null),
    );
    const markers = messages.flatMap((message) => {
      if (message.role !== "system") return [];
      const marker = parseScratchMessageContent("system", message.content);

      return marker.kind === "compaction" ? [{ message, marker }] : [];
    });

    if (markers.length > 0) {
      const evidence = await readCompactionEvidence(
        getDb(),
        runId,
        markers.map(({ message }) => message.id),
      );

      try {
        if (run.projectId)
          await requireProjectAction(run.projectId, "readRepoFiles");
        await assertRunKnowledgeDisclosure(
          getDb(),
          { kind: "user", userId: sessionUser.id },
          runId,
        );
        for (const { message, marker } of markers) {
          message.content = JSON.stringify(
            encodeJsonbSafe({ ...marker, ...evidence.get(message.id) }),
          );
        }
      } catch (error) {
        if (!isMaisterError(error) || error.code !== "UNAUTHORIZED")
          throw error;
        for (const { message, marker } of markers) {
          message.content = JSON.stringify({
            v: 1,
            kind: "compaction",
            status: marker.status,
            ...evidence.get(message.id),
          });
        }
      }
    }

    return NextResponse.json({
      context: await readContextSnapshot(getDb(), runId),
      run: {
        id: run.id,
        projectId: run.projectId,
        projectSlug,
        runnerId: run.runnerId,
        runnerResolutionTier: run.runnerResolutionTier,
        capabilityAgent: run.capabilityAgent,
        runnerSnapshot: publicRunnerSnapshot(run.runnerSnapshot),
        createdByUserId: run.createdByUserId ?? scratch.createdByUserId ?? null,
        createdByDisplayName: creator?.name ?? creator?.email ?? null,
        status: run.status,
        currentStepId: run.currentStepId,
        startedAt: run.startedAt,
        endedAt: run.endedAt,
      },
      scratch: {
        name: scratch.name,
        workMode: scratch.workMode,
        reasoningEffort: scratch.reasoningEffort,
        planMode: scratch.planMode,
        linkedTaskId: scratch.linkedTaskId,
        linkedIssueUrl: scratch.linkedIssueUrl,
        baseBranch: scratch.baseBranch,
        baseCommit: scratch.baseCommit,
        targetBranch: scratch.targetBranch,
        dialogStatus: scratch.dialogStatus,
        errorCode: scratch.errorCode,
        errorMessage: scratch.errorMessage,
        errorMetadata: publicErrorMetadata(scratch.errorMetadata),
        lastUserMessageAt: scratch.lastUserMessageAt,
        lastAgentMessageAt: scratch.lastAgentMessageAt,
      },
      workspace: publicWorkspace(workspaceRows[0]),
      messages,
      attachments: attachmentRows.map(publicAttachment),
      terminalCause: await loadScratchTerminalCause(
        db,
        runId,
        run.status,
        scratch.errorCode,
        scratch.errorMetadata?.reason,
      ),
      capabilityProfile: publicCapabilityProfile(profileRows[0]),
      pendingHitl: pendingHitl
        ? {
            hitlRequestId: pendingHitl.id,
            kind: pendingHitl.kind,
            prompt: pendingHitl.prompt,
            schema: publicHitlSchema(pendingHitl),
            options: extractOptions(pendingHitl.kind, pendingHitl.schema),
            ...projectHitlAnswer({
              kind: pendingHitl.kind,
              schema: pendingHitl.schema,
              response: pendingHitl.response,
              responseIsNotNull: pendingHitl.responseIsNotNull,
              respondedAt: pendingHitl.respondedAt,
              confidence: pendingHitl.humanConfidence,
            }),
          }
        : null,
    });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function PATCH(
  req: Request,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runId } = await params;

  try {
    await requireActiveSession();

    const db = getDb() as unknown as Db;
    // projectId is server-state (resolved from the run row), never a body
    // field. loadScratchRun also enforces the scratch-only guard: a missing
    // or non-scratch run throws PRECONDITION (409).
    const { run } = await loadScratchRun(db, runId);
    const projectId = run.projectId as string;

    await requireProjectAction(projectId, "renameScratchRun");

    // name is body-controlled: validated for shape only (trimmed, 1..200,
    // non-empty) and written through a parameterized UPDATE — never used as a
    // path component or interpolated into SQL.
    const body = (await req.json().catch(() => ({}))) as { name?: unknown };

    if (typeof body.name !== "string") {
      throw new MaisterError("CONFIG", "name is required");
    }
    const name = body.name.trim();

    if (name.length < 1 || name.length > 200) {
      throw new MaisterError("CONFIG", "name must be 1 to 200 characters");
    }

    await db
      .update(scratchRuns)
      .set({ name })
      .where(eq(scratchRuns.runId, runId));

    log.info({ runId, projectId }, "scratch run renamed");

    return NextResponse.json({ ok: true, name });
  } catch (err) {
    return errorResponse(err);
  }
}
