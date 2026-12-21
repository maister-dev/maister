import "server-only";

import type { NextResponse } from "next/server";
import type { Db } from "@/lib/execution-host/db";
import type { SpecialistIntakeReceipt } from "@/lib/specialist-assignments/intake-types";

import { readBoundedJson } from "@/lib/http/bounded-json";
import { handleOwnedExt } from "@/lib/tokens/owned-ext-handler";
import { tokenHasScope } from "@/lib/tokens/scopes";
import { requirePersonalAssignmentUser } from "@/lib/specialist-assignments/external";
import {
  knowledgeErrorResponse,
  knowledgeJson,
} from "@/lib/brain/knowledge-http";
import { wakeAcceptedTaskLaunch } from "@/lib/tasks/launch-wake";
import { getDb } from "@/lib/db/client";
import { decodeRouteParam } from "@/lib/route-params";
import { MaisterError } from "@/lib/errors";

const endpoint = "POST /api/agents/[agentId]/event";
const MAX_PAYLOAD_BYTES = 32 * 1024;

type NativeWebhookSubmit = (
  db: Db,
  userId: string,
  agentId: string,
  deliveryId: string | null,
  value: unknown,
) => Promise<SpecialistIntakeReceipt>;

/** One authenticated, bounded transport serves native assignment webhooks; the domain adapter owns current scope and admission. */
export async function handleOwnedAgentWebhook(
  request: Request,
  rawAgentId: string,
  submit: NativeWebhookSubmit,
): Promise<NextResponse> {
  return handleOwnedExt(
    request,
    { scopeLabel: "agents:trigger", endpoint, method: "POST" },
    async ({ actor }) => {
      const userId = requirePersonalAssignmentUser(actor);

      if (!tokenHasScope(actor.scopes, "assignments:submit"))
        throw new MaisterError(
          "UNAUTHORIZED",
          "Native assignment webhook intake requires assignments:submit",
        );
      if (request.headers.has("x-maister-trigger-event-id"))
        throw new MaisterError(
          "CONFIG",
          "Native assignment webhook intake uses Idempotency-Key rather than a domain-event identity",
        );
      const agentId = decodeRouteParam(rawAgentId, "agentId");
      const value = await readBoundedJson(request, MAX_PAYLOAD_BYTES);
      const receipt = await submit(
        getDb(),
        userId,
        agentId,
        request.headers.get("idempotency-key"),
        value,
      );

      if (receipt.projectAdmission?.kind === "accepted")
        wakeAcceptedTaskLaunch(getDb(), receipt.projectAdmission.receipt);

      const status = receipt.duplicate ? 200 : 201;
      const media = "application/vnd.maister.agent-event.v1+json";

      if (request.headers.get("accept") === media) {
        const { id, runIds, status: state } = receipt.assignment;
        const admission = receipt.projectAdmission;
        const response = knowledgeJson(
          {
            id,
            runIds,
            status: state,
            ...(admission
              ? {
                  admission:
                    admission.kind === "qualification_wait"
                      ? admission
                      : admission.kind === "pending_source"
                        ? {
                            kind: "pending_source",
                            requestId: admission.requestId,
                            receipt: admission.receipt,
                          }
                        : {
                            kind: "accepted",
                            intentId: admission.receipt.intentId,
                            taskId: admission.receipt.taskId,
                            state: admission.receipt.state,
                            runId: admission.receipt.runId,
                          },
                }
              : {}),
          },
          status,
        );

        response.headers.set("Content-Type", media);
        response.headers.append("Vary", "Accept");

        return response;
      }

      return knowledgeJson(receipt.assignment, status);
    },
    (error) => {
      if (
        error instanceof MaisterError &&
        error.details?.reason === "external_write_paused"
      )
        return knowledgeJson(
          {
            code: "EXECUTOR_UNAVAILABLE",
            message: "New webhook intake is paused",
            details: { reason: "external_write_paused" },
          },
          503,
        );
      const response = knowledgeErrorResponse(error, endpoint);

      if (
        error instanceof MaisterError &&
        error.details?.reason === "json_body_too_large"
      )
        return knowledgeJson(
          {
            code: "CONFIG",
            message: "Native assignment webhook body exceeds 32 KiB",
          },
          413,
        );

      if (response.status === 400)
        return knowledgeJson(
          {
            code: "CONFIG",
            message: "Native assignment webhook request is invalid",
          },
          422,
        );

      return response;
    },
  );
}
