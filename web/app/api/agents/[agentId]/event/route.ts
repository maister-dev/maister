import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { NextRequest, NextResponse } from "next/server";

import {
  hidesAgentExistenceForLaunch,
  isAgentLaunchError,
  launchAgentRun,
  publicAgentLaunchMessage,
} from "@/lib/agents/launch";
import { extractSanitizedAgentTriggerReason } from "@/lib/agents/operational-remote-launch";
import { handleCompanyAgentWebhook } from "@/lib/agents/company-webhook-http";
import { handleProjectAgentWebhook } from "@/lib/agents/project-webhook-http";
import { readBoundedStreamBytes } from "@/lib/auth/http-body";
import { getDb } from "@/lib/db/client";
import {
  readWebhookReceipt,
  type WebhookIssuer,
} from "@/lib/agents/event-claims";
import { isMaisterError } from "@/lib/errors";
import { decodeRouteParam } from "@/lib/route-params";
import { handleExt } from "@/lib/tokens/ext-handler";

// ADR-089: bounded inbound payload — stored verbatim on
// runs.trigger_payload and appended to the agent's prompt context.
const MAX_PAYLOAD_BYTES = 32 * 1024;

type RouteParams = { params: Promise<{ agentId: string }> };

function statusForCode(code: string): number {
  switch (code) {
    case "PRECONDITION":
    case "CONFLICT":
      return 409;
    case "EXECUTOR_UNAVAILABLE":
      return 503;
    case "CONFIG":
      return 422;
    default:
      return 500;
  }
}

function hasOversizedContentLength(req: NextRequest): boolean {
  const raw = req.headers.get("content-length");

  if (raw === null) return false;

  const bytes = Number.parseInt(raw, 10);

  return Number.isInteger(bytes) && bytes > MAX_PAYLOAD_BYTES;
}

function parseTriggerEventId(req: NextRequest): number | null {
  const raw = req.headers.get("x-maister-trigger-event-id");

  if (raw === null || raw.trim() === "") return null;

  const trimmed = raw.trim();
  const parsed = Number.parseInt(trimmed, 10);

  if (
    !Number.isSafeInteger(parsed) ||
    parsed < 1 ||
    String(parsed) !== trimmed
  ) {
    throw new Error("X-Maister-Trigger-Event-Id must be a positive integer");
  }

  return parsed;
}

// The inbound webhook trigger (ADR-089) — the only token-authenticated
// route outside /api/v1/ext. The project derives from the TOKEN
// (auth-context) and the agent must be attached to it; there is no
// body-controlled project identifier.
export async function POST(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { agentId: rawAgentId } = await params;

  if (req.headers.get("x-maister-owner-kind") === "company")
    return handleCompanyAgentWebhook(req, rawAgentId);
  if (req.headers.get("x-maister-owner-kind") === "project")
    return handleProjectAgentWebhook(req, rawAgentId);

  return handleExt(
    req,
    {
      scopeLabel: "agents:trigger",
      publicCredentials: ["U", "S"],
      endpoint: `POST /api/agents/[agentId]/event`,
      method: "POST",
    },
    async (ctx) => {
      if (req.headers.has("x-maister-owner-kind"))
        return NextResponse.json(
          {
            code: "CONFIG",
            message:
              "Unsupported X-Maister-Owner-Kind; use company, project or omit the header",
          },
          { status: 422 },
        );
      let agentId: string;

      try {
        agentId = decodeRouteParam(rawAgentId, "agentId");
      } catch (err) {
        if (isMaisterError(err)) {
          return NextResponse.json(
            { code: err.code, message: err.message },
            { status: statusForCode(err.code) },
          );
        }
        throw err;
      }

      if (hasOversizedContentLength(req)) {
        return NextResponse.json(
          { code: "CONFIG", message: "payload exceeds 32 KB" },
          { status: 413 },
        );
      }

      const bytes = await readBoundedStreamBytes(req.body, MAX_PAYLOAD_BYTES);

      if (bytes === null) {
        return NextResponse.json(
          { code: "CONFIG", message: "payload exceeds 32 KB" },
          { status: 413 },
        );
      }

      let payload: Record<string, unknown> = {};

      try {
        const raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        const parsed: unknown = raw.trim() === "" ? {} : JSON.parse(raw);

        if (
          typeof parsed !== "object" ||
          parsed === null ||
          Array.isArray(parsed)
        ) {
          return NextResponse.json(
            { code: "CONFIG", message: "payload must be a JSON object" },
            { status: 422 },
          );
        }
        payload = parsed as Record<string, unknown>;
      } catch (error) {
        if (!(error instanceof SyntaxError || error instanceof TypeError))
          throw error;

        return NextResponse.json(
          { code: "CONFIG", message: "Invalid UTF-8 JSON payload" },
          { status: 422 },
        );
      }

      try {
        let triggerEventId: number | null;

        try {
          triggerEventId = parseTriggerEventId(req);
        } catch (err) {
          return NextResponse.json(
            {
              code: "CONFIG",
              message: err instanceof Error ? err.message : String(err),
            },
            { status: 422 },
          );
        }

        const kind = ctx.actor.publicCredential;

        if (kind !== "S" && kind !== "U")
          return NextResponse.json(
            {
              code: "FORBIDDEN",
              message: "Project automation credential required",
            },
            { status: 403 },
          );
        const issuer: WebhookIssuer = {
          kind,
          tokenId: ctx.actor.tokenId,
          ownerUserId: ctx.actor.ownerUserId,
        };
        const input = {
          agentId,
          projectId: ctx.projectId,
          trigger: {
            source: "webhook" as const,
            eventId: triggerEventId,
            issuer,
            payload,
          },
        };
        const receipt = () =>
          getDb().transaction((tx: Db) => readWebhookReceipt(tx, input));
        const duplicate = (effect: { runId: string; taskId: string | null }) =>
          NextResponse.json(
            {
              code: "CONFLICT",
              message: "Trigger already claimed",
              outcome: "duplicate",
              runId: effect.runId,
              ...(effect.taskId ? { taskId: effect.taskId } : {}),
            },
            { status: 409 },
          );
        const existing = await receipt();

        if (existing) return duplicate(existing);
        const result = await launchAgentRun(input);

        if ("deduped" in result) {
          const current = await receipt();

          if (current) return duplicate(current);

          return NextResponse.json(
            {
              code: "CONFLICT",
              message: "Event receipt unavailable",
              outcome: "unknown",
            },
            { status: 409 },
          );
        }

        return NextResponse.json(
          {
            runId: result.runId,
            status: result.status,
            ...(result.queuePosition !== undefined
              ? { queuePosition: result.queuePosition }
              : {}),
            ...(result.queueReason ? { queueReason: result.queueReason } : {}),
          },
          { status: 202 },
        );
      } catch (err) {
        if (isMaisterError(err)) {
          const reason = err.details?.reason;

          if (reason === "agent_event_admission_paused")
            return NextResponse.json(
              {
                code: "PRECONDITION",
                message: "Webhook admission is paused",
              },
              { status: 503 },
            );
          if (
            reason === "agent_event_identity_unknown" ||
            reason === "agent_event_payload_mismatch"
          )
            return NextResponse.json(
              {
                code: "CONFLICT",
                message: "Cannot confirm this event identity",
                outcome:
                  reason === "agent_event_identity_unknown"
                    ? "unknown"
                    : "mismatch",
              },
              { status: 409 },
            );
          if (
            reason === "public_project_grant_changed" ||
            hidesAgentExistenceForLaunch(err)
          ) {
            return NextResponse.json(
              { code: "PRECONDITION", message: "agent not found" },
              { status: 404 },
            );
          }

          const safeReason = extractSanitizedAgentTriggerReason(err);

          return NextResponse.json(
            {
              code: err.code,
              message: isAgentLaunchError(err)
                ? publicAgentLaunchMessage(err)
                : err.message,
              ...(safeReason ? { details: { reason: safeReason } } : {}),
            },
            { status: statusForCode(err.code) },
          );
        }
        throw err;
      }
    },
  );
}
