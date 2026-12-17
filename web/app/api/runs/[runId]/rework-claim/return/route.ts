import "server-only";

import { NextRequest, NextResponse } from "next/server";
import pino from "pino";
import { z } from "zod";

import { runUnavailableTo404 } from "../../workbench-lifecycle/route-utils";

import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { authorizeProjectScratchRun } from "@/lib/scratch-runs/visibility";
import {
  loadRepositoryRun as loadRun,
  loadRunProjectId,
} from "@/lib/flows/graph/runner-core";
import { reworkClaimErrorResponse } from "@/lib/runs/rework-claim-http";
import {
  assertReworkRouteRunAndWorkspace,
  returnRunFromReworkClaim,
} from "@/lib/runs/rework-claim-service";

// FIXME(any): dual drizzle-orm peer-dep variants — Db handle.
type Db = any;

const log = pino({
  name: "api-rework-claim-return",
  level: process.env.LOG_LEVEL ?? "info",
});

const sourceSchema = z
  .object({
    kind: z.enum(["published", "handoff"]),
    remote: z.string().min(1).max(255).optional(),
  })
  .strict();

const bodySchema = z
  .object({
    remote: z.string().min(1).max(255).optional(),
    mode: z.enum(["complete_node", "restart_node"]).optional(),
    source: sourceSchema.optional(),
    summary: z.string().max(16384).optional(),
    allowEmptyCommits: z.boolean().optional(),
  })
  .strict();

type RouteParams = { params: Promise<{ runId: string }> };

export async function POST(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runId } = await params;

  try {
    // Auth-first: authenticate and authorize project access BEFORE parsing JSON
    // or Zod body so non-members/viewers cannot probe the request schema (400).
    const user = await requireActiveSession();
    const db = getDb() as Db;
    const auth = await authorizeProjectScratchRun(
      db,
      runId,
      user.id,
      "answerHitl",
      { allowMissingScratchRowForNonScratch: true, authMode: "session" },
    );
    const projectId = auth.projectId ?? (await loadRunProjectId(db, runId));

    if (!projectId) {
      return NextResponse.json(
        { code: "PRECONDITION", message: `run not found: ${runId}` },
        { status: 404 },
      );
    }

    if (auth.runKind !== "scratch") {
      await requireProjectAction(projectId, "answerHitl");
    }

    let rawBody: unknown = {};
    const text = await req.text();

    if (text.trim().length > 0) {
      try {
        rawBody = JSON.parse(text);
      } catch {
        throw new MaisterError("CONFIG", "request body is not valid JSON");
      }
    }

    const parsed = bodySchema.safeParse(rawBody);

    if (!parsed.success) {
      throw new MaisterError(
        "CONFIG",
        `invalid body: ${parsed.error.issues.map((i) => i.path.join(".") || "(root)").join(", ")}`,
      );
    }

    if (
      parsed.data.remote !== undefined &&
      parsed.data.source?.remote !== undefined &&
      parsed.data.remote !== parsed.data.source.remote
    ) {
      throw new MaisterError(
        "CONFIG",
        "conflicting remote values in body.remote and body.source.remote",
      );
    }

    const preCheck = await assertReworkRouteRunAndWorkspace(
      db,
      runId,
      "return",
    );

    if (!preCheck) {
      return NextResponse.json(
        { code: "PRECONDITION", message: `run not found: ${runId}` },
        { status: 404 },
      );
    }

    let loaded;

    try {
      loaded = await loadRun(db, runId);
    } catch (err) {
      if (
        isMaisterError(err) &&
        err.code === "PRECONDITION" &&
        !err.details?.reason
      ) {
        return NextResponse.json(
          { code: "PRECONDITION", message: `run not found: ${runId}` },
          { status: 404 },
        );
      }
      throw err;
    }

    if (loaded.workspace.ownershipKind === "host_owned")
      await requireProjectAction(projectId, "readRepoFiles");
    const result = await returnRunFromReworkClaim({
      db,
      runId,
      loaded,
      user,
      input: {
        remote: parsed.data.remote ?? null,
        mode: parsed.data.mode,
        source: parsed.data.source ?? null,
        summary: parsed.data.summary ?? null,
        allowEmptyCommits: parsed.data.allowEmptyCommits,
      },
    });

    return NextResponse.json(result, { status: 200 });
  } catch (err) {
    const unavailable = runUnavailableTo404(err);

    if (unavailable) return unavailable;

    return reworkClaimErrorResponse(err, { runId, operation: "return" }, log);
  }
}
