import "server-only";

import { eq } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import pino from "pino";

import { runUnavailableTo404 } from "@/app/api/runs/[runId]/workbench-lifecycle/route-utils";
import { peekQuery, peekResponse, parsePeekRunId } from "@/lib/runs/peek-http";
import { authorizePeekRun } from "@/lib/runs/peek-read-model";
import { readTranscriptPage } from "@/lib/runs/transcript-page";
import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import { loadInjectedMemoryForViewer } from "@/lib/brain/injected-memory-read";
import { assertRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { getDb } from "@/lib/db/client";
import { runs } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { compileManifest } from "@/lib/flows/graph/compile";
import { getRunDetail } from "@/lib/queries/run";
import { loadRunManifest } from "@/lib/queries/run-manifest";
import {
  authorizeProjectScratchRun,
  unavailableScratchRun,
} from "@/lib/scratch-runs/visibility";
import {
  getAgentRunTranscript,
  getRunNodeTranscript,
  mapInjectedMemoryAnchors,
  projectRunTranscript,
} from "@/lib/runs/run-transcript-projector";

const log = pino({
  name: "api-run-transcript",
  level: process.env.LOG_LEVEL ?? "info",
});

type RouteParams = { params: Promise<{ runId: string }> };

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

function errorResponse(err: unknown, runId: string): NextResponse {
  const unavailable = runUnavailableTo404(err);

  if (unavailable) return unavailable;
  if (isMaisterError(err)) {
    const status =
      err.code === "PRECONDITION" && err.details?.reason === "run_unavailable"
        ? 404
        : httpStatusForCode(err.code);

    return NextResponse.json(
      { code: err.code, message: err.message },
      { status },
    );
  }
  const message = err instanceof Error ? err.message : String(err);

  log.error({ runId, err: message }, "GET /api/runs/[runId]/transcript");

  return NextResponse.json(
    { code: "CRASH", message: "internal error" },
    { status: 500 },
  );
}

// GET /api/runs/{runId}/transcript[?node={nodeId}]
// With ?node: per-node-attempt transcript for a flow run. Without ?node: the
// whole-run transcript for a standalone agent (no flow-node ledger). Authz is
// `readRepoFiles` (MEMBER) — a transcript exposes tool outputs / file contents a
// viewer must not see (mirrors the workbench file-content gate, NOT readBoard).
export async function GET(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runId } = await params;

  if (
    [
      "scope",
      "limit",
      "before",
      "after",
      "windowBefore",
      "windowAfter",
      "through",
      "anchor",
    ].some((key) => new URL(req.url).searchParams.has(key))
  ) {
    return peekResponse("transcript", async (userId) => {
      const startedAt = performance.now();
      const page = await readTranscriptPage(
        userId,
        parsePeekRunId(runId),
        peekQuery(req, [
          "node",
          "scope",
          "limit",
          "before",
          "after",
          "windowBefore",
          "windowAfter",
          "through",
          "anchor",
        ]),
      );

      log.debug(
        {
          runId,
          nodeId: new URL(req.url).searchParams.get("node"),
          durationMs: Math.round(performance.now() - startedAt),
          messageCount: page.messages.length,
          responseBytes: Buffer.byteLength(JSON.stringify(page)),
          previewCount: page.messages.filter((message) => message.preview)
            .length,
          hasEarlier: page.hasEarlier,
          hasLater: page.hasLater,
          direction: new URL(req.url).searchParams.has("after")
            ? "after"
            : new URL(req.url).searchParams.has("before")
              ? "before"
              : "latest_or_window",
          projectionState: page.projection.state,
        },
        "[FIX:run-transcript-loading] transcript page read",
      );

      return page;
    });
  }

  try {
    const user = await requireActiveSession();
    const detail = await getRunDetail(runId);

    if (
      (detail as { runKind?: string } | null)?.runKind === "librarian" ||
      (detail as { runKind?: string } | null)?.runKind === "space_librarian"
    ) {
      throw unavailableScratchRun();
    }

    const authorizeScratchRead =
      detail?.runKind === "scratch"
        ? () =>
            authorizeProjectScratchRun(
              getDb(),
              runId,
              user.id,
              "readRepoFiles",
              { authMode: "session" },
            )
        : undefined;

    if (authorizeScratchRead) {
      await authorizeScratchRead();
    } else if (detail?.projectId) {
      await requireProjectAction(detail.projectId, "readRepoFiles");
    } else if (detail && detail.projectId === null) {
      const access = await authorizePeekRun(user.id, runId);

      if (!access.canReadTranscript) {
        throw new MaisterError(
          "UNAUTHORIZED",
          "Transcript requires repository read access",
        );
      }
    } else {
      const db = getDb();

      if (typeof (db as { select?: unknown })?.select !== "function") {
        return NextResponse.json({ message: "not found" }, { status: 404 });
      }

      const [companyRun] = await db
        .select({
          id: runs.id,
          runKind: runs.runKind,
          companyId: runs.companyId,
        })
        .from(runs)
        .where(eq(runs.id, runId))
        .limit(1);

      if (
        !companyRun ||
        !companyRun.companyId ||
        companyRun.runKind === "librarian" ||
        companyRun.runKind === "space_librarian"
      ) {
        return NextResponse.json({ message: "not found" }, { status: 404 });
      }

      const access = await authorizePeekRun(user.id, runId);

      if (!access.canReadTranscript) {
        throw new MaisterError(
          "UNAUTHORIZED",
          "Transcript requires repository read access",
        );
      }
    }
    const hasCompanyOwner = !detail?.projectId;
    const recipient = { kind: "user" as const, userId: user.id };

    await assertRunKnowledgeDisclosure(getDb(), recipient, runId);

    const nodeId = new URL(req.url).searchParams.get("node");

    // No ?node → whole-run transcript for a standalone agent / no-graph run:
    // coalesce the durable events log in memory (no flow-node ledger exists).
    if (!nodeId) {
      const transcript = await getAgentRunTranscript(runId);

      await assertRunKnowledgeDisclosure(getDb(), recipient, runId);
      await authorizeScratchRead?.();

      const blocks =
        transcript.messages.length > 0
          ? await loadInjectedMemoryForViewer(getDb(), user.id, {
              kind: "run",
              runId,
            })
          : [];
      const withAttemptId = transcript.messages.map((m) => ({
        ...m,
        attemptId: m.attemptId ?? null,
      }));
      const memoryByMessageId = mapInjectedMemoryAnchors(withAttemptId, blocks);

      log.debug(
        {
          runId,
          scope: "agent",
          hasCompanyOwner,
          snapshotBlocks: blocks.length,
        },
        "[TranscriptRoute.get] loaded whole-run transcript",
      );

      return NextResponse.json({
        messages: withAttemptId.map((m) => ({
          ...m,
          injectedMemory: memoryByMessageId.get(m.id) ?? null,
        })),
        usage: transcript.usage,
      });
    }

    // Server-state validation: the node must belong to this run's compiled
    // graph. Never a path/body value — an unknown node is a typed PRECONDITION.
    const loaded = await loadRunManifest(runId);

    if (!loaded) {
      throw new MaisterError("PRECONDITION", "run has no compiled flow graph");
    }

    if (!loaded.compatible) {
      return NextResponse.json({
        compatible: false,
        incompatibility: loaded.incompatibility,
        messages: [],
        usage: null,
      });
    }

    const compiled = compileManifest(loaded.manifest);

    if (!compiled.nodes.has(nodeId)) {
      throw new MaisterError("PRECONDITION", `unknown node for run: ${nodeId}`);
    }

    await projectRunTranscript(runId);
    const transcript = await getRunNodeTranscript(runId, nodeId);

    await assertRunKnowledgeDisclosure(getDb(), recipient, runId);
    await authorizeScratchRead?.();

    const rawMessages = transcript?.messages ?? [];
    const blocks =
      rawMessages.length > 0
        ? await loadInjectedMemoryForViewer(
            getDb(),
            user.id,
            transcript?.attemptId
              ? {
                  kind: "node_attempts",
                  runId,
                  attemptIds: [transcript.attemptId],
                }
              : { kind: "run", runId },
          )
        : [];
    const withAttemptId = rawMessages.map((m) => ({
      ...m,
      attemptId: m.attemptId ?? transcript?.attemptId ?? null,
    }));
    const memoryByMessageId = mapInjectedMemoryAnchors(withAttemptId, blocks);

    log.debug(
      {
        runId,
        scope: "node",
        hasCompanyOwner,
        snapshotBlocks: blocks.length,
      },
      "[TranscriptRoute.get] loaded node transcript",
    );

    return NextResponse.json({
      compatible: true,
      incompatibility: null,
      messages: withAttemptId.map((m) => ({
        ...m,
        injectedMemory: memoryByMessageId.get(m.id) ?? null,
      })),
      usage: transcript?.usage ?? null,
    });
  } catch (err) {
    return errorResponse(err, runId);
  }
}
