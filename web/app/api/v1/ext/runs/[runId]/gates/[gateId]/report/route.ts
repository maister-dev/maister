import "server-only";

import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import {
  extResourceNotFoundResponse,
  extRunUnavailableTo404,
} from "../../../ext-run-visibility";

import { sharedRunById } from "@/lib/agent-conversations/shared-run";
import { getDb } from "@/lib/db/client";
import { gateResults, projects, runs } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import {
  GateNotReportableError,
  reportExternalGate,
} from "@/lib/flows/graph/gate-store";
import { readBoundedJson } from "@/lib/http/bounded-json";
import { resolveGateExternalConfig } from "@/lib/queries/readiness";
import { assertScratchRunVisibleForActor } from "@/lib/scratch-runs/visibility";
import { projectWrite } from "@/lib/tokens/project-write";
import { handleExt, httpStatusForExtCode } from "@/lib/tokens/ext-handler";
import { actorUserIdForToken } from "@/lib/tokens/verify";

const ENDPOINT = "POST /api/v1/ext/runs/[runId]/gates/[gateId]/report";
const SCOPE = "gates:report";

// A report cannot act on a run that has already finished — reject so a late CI
// report cannot re-stale an already-decided run.
const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set([
  "Done",
  "Abandoned",
  "Crashed",
  "Failed",
]);

// Thrown inside the report transaction when the run-row re-read UNDER the lock
// shows the run finalized (or vanished) after the pre-check. The pre-check
// outside the transaction is only a fast path; this locked re-read is the
// authoritative guard, so a run that finalizes in the window before the lock is
// acquired cannot still receive a gate write. Carries the response shape so the
// catch maps it without re-deriving status.
class RunNotReportableError extends Error {
  readonly httpStatus: number;
  readonly code: "CONFLICT" | "NOT_FOUND";

  constructor(
    httpStatus: number,
    code: "CONFLICT" | "NOT_FOUND",
    message: string,
  ) {
    super(message);
    this.name = "RunNotReportableError";
    this.httpStatus = httpStatus;
    this.code = code;
  }
}

type RouteParams = { params: Promise<{ runId: string; gateId: string }> };

// Inline-artifact size caps: every field below is serialized into the
// `test_report` artifact + the gate verdict jsonb, so an unbounded value from a
// token holder would bloat the DB. The whole schema reaches the same inline
// sink, so the sibling fields are capped together.
const MAX_PAYLOAD_BYTES = 65_536;
const MAX_REPORT_BODY_BYTES = 128 * 1024;

function isHttpOrHttpsUrl(value: string): boolean {
  try {
    const parsed = new URL(value);

    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

const bodySchema = z.object({
  status: z.enum(["passed", "failed"]),
  externalRunUrl: z
    .string()
    .max(2048)
    .refine(isHttpOrHttpsUrl, "externalRunUrl must be an http or https URL")
    .nullish(),
  commitSha: z.string().max(200).nullish(),
  summary: z.string().max(4000).nullish(),
  payload: z
    .record(z.string(), z.unknown())
    .nullish()
    .refine(
      (p) => p == null || JSON.stringify(p).length <= MAX_PAYLOAD_BYTES,
      `payload exceeds ${MAX_PAYLOAD_BYTES} bytes`,
    ),
});

export async function POST(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runId, gateId } = await params;
  const db = getDb();

  return handleExt(
    req,
    {
      scopeLabel: SCOPE,
      ...(req.headers.has("idempotency-key")
        ? { publicCredentials: ["S" as const] }
        : {}),
      endpoint: ENDPOINT,
      method: "POST",
      resolveProjectId: async ({ db: d }) => {
        const [row] = await d
          .select({ projectId: runs.projectId })
          .from(runs)
          .innerJoin(
            projects,
            and(eq(projects.id, runs.projectId), isNull(projects.archivedAt)),
          )
          .where(sharedRunById(runId))
          .limit(1);

        return row?.projectId ?? null;
      },
      successAuditInWork: true,
      db,
    },
    async (ctx) => {
      // Existence-hide before parsing the request body: a run outside the
      // token's project (or on an archived project) answers 404.
      const runRows = await db
        .select({ id: runs.id, status: runs.status })
        .from(runs)
        .innerJoin(
          projects,
          and(eq(projects.id, runs.projectId), isNull(projects.archivedAt)),
        )
        .where(and(sharedRunById(runId), eq(runs.projectId, ctx.projectId)));

      if (runRows.length === 0) {
        return extResourceNotFoundResponse();
      }

      try {
        await assertScratchRunVisibleForActor(
          db,
          runId,
          actorUserIdForToken(ctx.actor),
        );
      } catch (err) {
        const unavailable = extRunUnavailableTo404(err);

        if (unavailable) return unavailable;

        throw err;
      }

      let raw: unknown;

      try {
        raw = await readBoundedJson(req, MAX_REPORT_BODY_BYTES, undefined, {
          requireContentType: false,
        });
      } catch (err) {
        if (isMaisterError(err)) {
          const tooLarge =
            err.details &&
            typeof err.details === "object" &&
            (err.details as { reason?: unknown }).reason ===
              "json_body_too_large";

          return NextResponse.json(
            { code: err.code, message: err.message, details: err.details },
            { status: tooLarge ? 413 : httpStatusForExtCode(err.code) },
          );
        }

        return NextResponse.json(
          { code: "CONFIG", message: "invalid JSON body" },
          { status: 422 },
        );
      }
      const parsed = bodySchema.safeParse(raw);

      if (!parsed.success) {
        return NextResponse.json(
          { code: "CONFIG", message: parsed.error.message },
          { status: 422 },
        );
      }

      const body = parsed.data;

      const response = (artifactId: string) => ({
        gateId,
        status: body.status,
        artifactId,
      });

      try {
        return await projectWrite({
          db,
          request: req,
          context: ctx,
          endpoint: ENDPOINT,
          kind: "extReportGate",
          destination: `/api/v1/ext/runs/${encodeURIComponent(runId)}/gates/${encodeURIComponent(gateId)}/report`,
          body,
          replay: async (_tx, receipt) => response(receipt.nativeId),
          apply: async (tx) => {
            // Serialize concurrent reports for this run so a double-delivered CI
            // webhook for the SAME commit updates one row in place instead of
            // appending duplicate superseding rows.
            await tx.execute(
              sql`SELECT id FROM runs WHERE ${sharedRunById(runId)} FOR UPDATE`,
            );

            // Authoritative existence + terminal guard, re-read under the lock:
            // the pre-check above goes stale if the run finalizes before this
            // transaction acquires the row lock, so re-validate here or a late
            // report mutates gate/artifact state on an already-decided run.
            const lockedRun = await tx
              .select({ id: runs.id, status: runs.status })
              .from(runs)
              .innerJoin(
                projects,
                and(
                  eq(projects.id, runs.projectId),
                  isNull(projects.archivedAt),
                ),
              )
              .where(
                and(sharedRunById(runId), eq(runs.projectId, ctx.projectId)),
              );

            if (lockedRun.length === 0) {
              throw new RunNotReportableError(
                404,
                "NOT_FOUND",
                "resource not found",
              );
            }

            if (TERMINAL_RUN_STATUSES.has(lockedRun[0].status)) {
              throw new RunNotReportableError(
                409,
                "CONFLICT",
                "run is terminal",
              );
            }

            const [gate] = await tx
              .select({ kind: gateResults.kind, status: gateResults.status })
              .from(gateResults)
              .where(
                and(
                  eq(gateResults.runId, runId),
                  eq(gateResults.gateId, gateId),
                ),
              )
              .orderBy(desc(gateResults.createdAt), desc(gateResults.id))
              .limit(1);

            if (
              !gate ||
              gate.kind !== "external_check" ||
              gate.status === "overridden"
            )
              throw new RunNotReportableError(
                404,
                "NOT_FOUND",
                "gate not reportable",
              );
            const external = await resolveGateExternalConfig(runId, gateId, tx);
            const out = await reportExternalGate(
              {
                runId,
                gateId,
                status: body.status,
                verdict: {
                  externalRunUrl: body.externalRunUrl ?? undefined,
                  commitSha: body.commitSha ?? undefined,
                  reporterTokenId: ctx.actor.tokenId,
                  reportedAt: new Date().toISOString(),
                  summary: body.summary ?? null,
                  payload: body.payload ?? null,
                },
                external: { staleOnNewCommit: external.staleOnNewCommit },
              },
              tx,
            );

            return {
              body: response(out.artifactId),
              effect: {
                nativeKind: "gate_report",
                nativeId: out.artifactId,
                httpStatus: 200,
                status: "stored",
                reason: body.status,
              },
            };
          },
        });
      } catch (err) {
        if (isMaisterError(err))
          return NextResponse.json(
            { code: err.code, message: err.message, details: err.details },
            { status: httpStatusForExtCode(err.code) },
          );
        // The run finalized (or vanished) between the pre-check and the locked
        // re-read inside the transaction — return the authoritative 409/404 the
        // re-read decided, with the gate write rolled back.
        if (err instanceof RunNotReportableError) {
          return NextResponse.json(
            { code: err.code, message: err.message },
            { status: err.httpStatus },
          );
        }

        // A concurrent override sealed the gate between the reportability
        // pre-check and this transaction — surface the same 404 the pre-check
        // would have, not a 500.
        if (err instanceof GateNotReportableError) {
          return NextResponse.json(
            { code: "NOT_FOUND", message: "gate not reportable" },
            { status: 404 },
          );
        }

        throw err;
      }
    },
  );
}
