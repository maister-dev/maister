import "server-only";

import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { ScratchDetail } from "@/lib/scratch-runs/dialog";
import type { InjectedMemoryBlock } from "@/lib/brain/injected-memory-read";

import { and, eq, isNull, sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import pino from "pino";

import { isAcpContextFailureReason } from "../../../../../runtime/acp-context-failure";

import {
  readTranscriptStructuredAsks,
  resolveTranscriptAskReferences,
} from "@/lib/runs/structured-ask-transcript";
import { scratchRouteErrorResponse } from "@/app/api/scratch-runs/scratch-route-error";
import { projectRolesForActions, requireActiveSession, requireProjectAction } from "@/lib/authz";
import { isBrainSchemaApplied } from "@/lib/brain/guard";
import { loadInjectedMemoryForViewer } from "@/lib/brain/injected-memory-read";
import {
  assertRunKnowledgeDisclosure,
  isRunKnowledgeUnavailable,
} from "@/lib/brain/knowledge-run-disclosure";
import { getDb } from "@/lib/db/client";
import * as schemaModule from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { encodeJsonbSafe } from "@/lib/execution-host/events/jsonb-safe";
import { readBoundedJson } from "@/lib/http/bounded-json";
import { projectHitlAnswer } from "@/lib/hitl-answer-view";
import { extractOptions } from "@/lib/queries/hitl";
import { parseScratchMessageContent } from "@/lib/run-transcript/transcript";
import { loadActiveRunSession } from "@/lib/runs/active-run-session";
import { readCompactionEvidence } from "@/lib/runs/compaction-evidence";
import { readContextSnapshot } from "@/lib/runs/context-reader";
import { loadScratchTerminalCause } from "@/lib/runs/terminal-cause";
import { readOffPageScratchAsk } from "@/lib/scratch-runs/off-page-ask";
import {
  readScratchTranscript,
  scratchMessagePageRequest,
  scratchVisibleMessageContent,
} from "@/lib/scratch-runs/message-page";
import { assertLocalPackageAssistantActor } from "@/lib/scratch-runs/service";
import { lockScratchRunRows } from "@/lib/scratch-runs/turn-completion";
import {
  authorizeProjectScratchRun,
  unavailableScratchRun,
} from "@/lib/scratch-runs/visibility";
import { authorizeRunMediaReader } from "@/lib/services/workspace-media";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

// FIXME(any): dual drizzle-orm peer-dep variants.
const {
  runs,
  projects,
  hitlRequests,
  scratchCapabilityProfiles,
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
type Db = { select: any };
type ScratchWorkspaceRow = {
  id?: string;
  branch: string;
  ownershipKind: string;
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
  sourceProvenance?: (typeof schemaModule.scratchAttachments.$inferSelect)["sourceProvenance"];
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

function initialsOf(name: string | null, email: string | null): string {
  const source = (name ?? email ?? "?").trim();
  const parts = source.split(/[\s@.]+/).filter(Boolean);

  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();

  return (parts[0][0] + parts[1][0]).toUpperCase();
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
    viaOperationId?: string | null;
  },
  injectedMemory: InjectedMemoryBlock | null = null,
) {
  return {
    id: row.id,
    runId: row.runId,
    sequence: row.sequence,
    role: row.role,
    content: scratchVisibleMessageContent(row),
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
    ...(row.sourceProvenance ? { livePreviewCapture: { viewport: row.sourceProvenance.viewport } } : {}),
    createdAt: row.createdAt,
  };
}

async function visibleAttachments(
  runId: string,
  userId: string,
  rows: readonly ScratchAttachmentRow[],
): Promise<readonly ScratchAttachmentRow[]> {
  if (rows.some((row) => row.sourceProvenance)) {
    try {
      await getDb().transaction(authorizeRunMediaReader(runId, userId));
    } catch (error) {
      if (isRunKnowledgeUnavailable(error)) throw unavailableScratchRun();
      if (!isMaisterError(error) || error.details?.reason !== "resource_unavailable")
        throw error;
      return rows.filter((row) => !row.sourceProvenance);
    }
  }
  return rows;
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
  req: Request,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runId } = await params;

  try {
    const sessionUser = await requireActiveSession();

    log.debug(
      {
        route: "GET /api/scratch-runs/[runId]",
        runId,
        userId: sessionUser.id,
      },
      "scratch detail request",
    );

    const db = getDb() as unknown as Db;
    const runRows = await db.select().from(runs).where(eq(runs.id, runId));
    const baseRun = runRows[0];

    if (!baseRun || baseRun.runKind !== "scratch") {
      throw unavailableScratchRun();
    }

    const authorizeProjectRead = () =>
      authorizeProjectScratchRun(
        db as unknown as ExecutionDb,
        runId,
        sessionUser.id,
        "readScratchRun",
        { authMode: "session" },
      );

    // ADR-097: a project scratch run enforces visibility + project RBAC via
    // authorizeProjectScratchRun; a project-less local-package assistant run is
    // private to its launching user (created_by_user_id).
    if (baseRun.projectId) {
      await authorizeProjectRead();
    } else {
      await assertLocalPackageAssistantActor(baseRun, sessionUser.id, {
        requireLock: false,
      });
    }

    const [activeSession, scratchRows] = await Promise.all([
      loadActiveRunSession(db, runId),
      db.select().from(scratchRuns).where(eq(scratchRuns.runId, runId)),
    ]);
    const scratch = scratchRows[0];

    if (!scratch) {
      throw unavailableScratchRun();
    }

    const run = {
      ...baseRun,
      runnerId: activeSession?.runnerId ?? null,
      runnerResolutionTier: activeSession?.runnerResolutionTier ?? null,
      capabilityAgent: activeSession?.capabilityAgent ?? null,
      runnerSnapshot: activeSession?.runnerSnapshot ?? null,
      acpSessionId: activeSession?.acpSessionId ?? null,
    };

    const pageRequest = scratchMessagePageRequest(req);
    const [
      projectRows,
      workspaceRows,
      transcript,
      profileRows,
      pendingHitlRows,
      creatorRows,
    ] = await Promise.all([
      run.projectId
        ? db.select().from(projects).where(eq(projects.id, run.projectId))
        : Promise.resolve([]),
      db.select().from(workspaces).where(eq(workspaces.runId, runId)),
      readScratchTranscript(getDb(), runId, pageRequest),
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
        .where(
          and(
            eq(hitlRequests.runId, runId),
            isNull(hitlRequests.respondedAt),
            isNull(hitlRequests.scratchQuestionSource),
          ),
        )
        .limit(1),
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
    const pendingHitl: PendingHitlRow | undefined = pendingHitlRows[0];

    const injectedMemoryByMessageId = new Map<string, InjectedMemoryBlock>();

    if (
      transcript.messages.length > 0 &&
      (await isBrainSchemaApplied(getDb()))
    ) {
      const messageIds = transcript.messages.map(({ id }) => id);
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

    const [asks, activeAsk] = await Promise.all([
      readTranscriptStructuredAsks(
        getDb(),
        runId,
        transcript.messages
          .filter((row) => row.projectionToolKey?.startsWith("structured-ask:"))
          .map(({ id }) => id),
      ),
      transcript.page &&
      run.projectId &&
      run.status === "NeedsInput" &&
      scratch.dialogStatus === "NeedsInput"
        ? readOffPageScratchAsk(
            getDb(),
            sessionUser.id,
            runId,
            transcript.messages.map(({ id }) => id),
          )
        : null,
    ]);
    const messages = transcript.messages.map((row) => {
      const message = publicMessage(
        row,
        injectedMemoryByMessageId.get(row.id) ?? null,
      );
      const structuredAsk = asks.get(message.id);

      return structuredAsk ? { ...message, structuredAsk } : message;
    });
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

    const [context, resolvedMessages, terminalCause] = await Promise.all([
      readContextSnapshot(getDb(), runId),
      resolveTranscriptAskReferences(getDb(), sessionUser.id, runId, messages),
      loadScratchTerminalCause(
        db,
        runId,
        run.status,
        scratch.errorCode,
        scratch.errorMetadata?.reason,
      ),
    ]);

    try {
      await assertRunKnowledgeDisclosure(
        getDb(),
        { kind: "user", userId: sessionUser.id },
        runId,
      );
    } catch (error) {
      if (isRunKnowledgeUnavailable(error)) throw unavailableScratchRun();
      throw error;
    }
    const auth = run.projectId ? await authorizeProjectRead() : null;
    const attachments = await visibleAttachments(runId, sessionUser.id, transcript.attachments);
    const checkpointMessages = new Set(
      transcript.messages.filter((row) => row.role === "user" && row.hasCheckpoint).map((row) => row.id),
    );
    const canBranch = checkpointMessages.size > 0 &&
      auth?.access && activeSession?.runnerId && profileRows.length > 0 &&
      !projectRows[0]?.archivedAt &&
      workspaceRows.some((workspace: ScratchWorkspaceRow) =>
        workspace.ownershipKind === "legacy_path" && !workspace.removedAt,
      ) &&
      projectRolesForActions(["launchRun", "readRepoFiles"]).includes(auth.access.role);
    const createdByUserId = auth
      ? auth.createdByUserId
      : (run.createdByUserId ?? scratch.createdByUserId ?? null);
    const isOwn = auth?.isOwn ?? createdByUserId === sessionUser.id;
    const trimmedName = creator?.name?.trim() || null;
    const trimmedEmail = creator?.email?.trim() || null;
    const authorName = trimmedName ?? trimmedEmail;
    const authorInitials =
      trimmedName || trimmedEmail
        ? initialsOf(trimmedName, trimmedEmail)
        : null;
    const visibility = auth?.visibility ?? scratch.visibility ?? "private";
    const visibilityChangedAt =
      auth?.visibilityChangedAt ?? scratch.visibilityChangedAt ?? null;
    const visibilityChangedBy =
      auth?.visibilityChangedBy ?? scratch.visibilityChangedBy ?? null;

    return NextResponse.json({
      ...(asks.size > 0 || activeAsk
        ? {
            structuredAskViewer: {
              userId: sessionUser.id,
              canAct: sessionUser.id === scratch.createdByUserId,
            },
          }
        : {}),
      context,
      run: {
        id: run.id,
        projectId: run.projectId,
        projectSlug,
        runnerId: run.runnerId,
        runnerResolutionTier: run.runnerResolutionTier,
        capabilityAgent: run.capabilityAgent,
        runnerSnapshot: publicRunnerSnapshot(run.runnerSnapshot),
        createdByUserId,
        createdByDisplayName: authorName,
        isOwn,
        authorName,
        authorInitials,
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
        linkedTaskId: auth ? auth.linkedTaskId : (scratch.linkedTaskId ?? null),
        linkedIssueUrl: scratch.linkedIssueUrl,
        visibility,
        visibilityChangedAt,
        visibilityChangedBy,
        baseBranch: scratch.baseBranch,
        baseCommit: scratch.baseCommit,
        targetBranch: scratch.targetBranch,
        dialogStatus: scratch.dialogStatus,
        preCreateStage: scratch.preCreateStage ?? null,
        errorCode: scratch.errorCode,
        errorMessage: null,
        errorMetadata: publicErrorMetadata(scratch.errorMetadata),
        lastUserMessageAt: scratch.lastUserMessageAt,
        lastAgentMessageAt: scratch.lastAgentMessageAt,
      },
      workspace: publicWorkspace(workspaceRows[0]),
      messages: canBranch ? resolvedMessages.map((message) =>
        checkpointMessages.has(message.id) ? { ...message, canBranch: true } : message,
      ) : resolvedMessages,
      ...(transcript.page
        ? { messagePage: { ...transcript.page, activeAsk } }
        : {}),
      attachments: attachments.map(publicAttachment),
      terminalCause,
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
    return scratchRouteErrorResponse(err, {
      log,
      route: "GET /api/scratch-runs/[runId]",
      runId,
    });
  }
}

export async function PATCH(
  req: Request,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runId } = await params;

  try {
    const sessionUser = await requireActiveSession();

    assertInteractiveLaunchOrigin(req);

    log.debug(
      {
        route: "PATCH /api/scratch-runs/[runId]",
        runId,
        userId: sessionUser.id,
      },
      "scratch rename request",
    );

    const db = getDb() as unknown as ExecutionDb;
    const authorizeRename = async (
      connection: ExecutionDb,
    ): Promise<string> => {
      const auth = await authorizeProjectScratchRun(
        connection,
        runId,
        sessionUser.id,
        "renameScratchRun",
        { authMode: "session" },
      );

      if (!auth.projectId) throw unavailableScratchRun();

      return auth.projectId;
    };

    await authorizeRename(db);

    // name is body-controlled: validated for shape only (trimmed, 1..200,
    // non-empty) and written through a parameterized UPDATE — never used as a
    // path component or interpolated into SQL.
    const rawBody = await readBoundedJson(req, 16_384);
    const body =
      rawBody !== null && typeof rawBody === "object" && !Array.isArray(rawBody)
        ? (rawBody as { name?: unknown })
        : {};

    if (typeof body.name !== "string") {
      throw new MaisterError("CONFIG", "name is required");
    }
    const name = body.name.trim();

    if (name.length < 1 || name.length > 200) {
      throw new MaisterError("CONFIG", "name must be 1 to 200 characters");
    }

    const projectId = await db.transaction(async (tx) => {
      await lockScratchRunRows(tx, runId);
      const projectId = await authorizeRename(tx);

      await tx
        .update(schemaModule.scratchRuns)
        .set({ name })
        .where(eq(schemaModule.scratchRuns.runId, runId));

      return projectId;
    });

    log.info({ runId, projectId }, "scratch run renamed");

    return NextResponse.json({ ok: true, name });
  } catch (err) {
    return scratchRouteErrorResponse(err, {
      log,
      route: "PATCH /api/scratch-runs/[runId]",
      runId,
    });
  }
}
