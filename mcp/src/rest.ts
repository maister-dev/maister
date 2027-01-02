import { z } from "zod";

import { encodePathSegment } from "./path-segment";
import { connection } from "./signal-tools";
import { hasLaunchReceipt } from "./task-launch-tools";

/** The only token API outside the ext namespace. */
export function eventWebhookPath(agentId: string): string {
  return "/api/agents/" + encodePathSegment(agentId, "agentId") + "/event";
}

export async function callExt(opts: {
  baseUrl: string;
  authHeader: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}): Promise<Response> {
  const { baseUrl, authHeader, method, path, body, signal } = opts;

  const headers: Record<string, string> = {
    ...opts.headers,
    Authorization: authHeader,
  };

  const init: RequestInit = { method, headers, signal, redirect: "error" };

  if (body !== undefined) {
    headers["Content-Type"] ??= "application/json";
    init.body = JSON.stringify(body);
  }

  return fetch(`${baseUrl}${path}`, init);
}

type ToolFailure = {
  isError: true;
  status: number;
  code: string;
  message: string;
  publicBody: Record<string, unknown>;
};

const identifier = z.string().regex(/^[a-z][a-z0-9_]{0,95}$/);
const locator = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const scopeToken = z.string().regex(/^[a-zA-Z0-9_:*.-]{1,128}$/);
const actionName = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/);
const safeDetails = z.object({
  reason: identifier.optional(),
  format: identifier.optional(),
  outcome: identifier.optional(),
  nextAction: identifier.optional(),
  currentRevision: z.int().nonnegative().optional(),
  occurrence: z.string().regex(/^[0-9a-f-]{36}(?::[0-9]{1,16})?$/i).optional(),
  pageExpired: z.boolean().optional(),
  retryAllowed: z.boolean().optional(),
  retryAfterSeconds: z.number().nonnegative().optional(),
  retryAfterMs: z.int().nonnegative().optional(),
  retryable: z.boolean().optional(),
  terminal: z.boolean().optional(),
  existingTaskId: locator.optional(),
  requiredScope: scopeToken.optional(),
  requiredAction: actionName.optional(),
  operation: actionName.optional(),
  operationId: locator.optional(),
  existing: locator.optional(),
  slotKey: scopeToken.optional(),
  label: z.string().min(1).max(128).optional(),
  integrityLimit: z.int().nonnegative().optional(),
  field: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/).optional(),
  issues: z.array(z.object({
    path: z.array(z.union([z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/), z.int().nonnegative()])).max(12),
    code: identifier,
  })).max(16).optional(),
});
const publicMessages = new Set([
  "operation key was used for a different request",
  "Private files have not been published. Keep the draft and its selection.",
  "Qualification is required", "already owned", "Use MAIster form schema, not JSON Schema",
]);

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function boundedError(res: Response): Promise<Record<string, unknown>> {
  const reader = res.body?.getReader();
  if (!reader) return {};
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > 32_768) {
        await reader.cancel();
        return {};
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
    const value: unknown = JSON.parse(text + decoder.decode());
    return record(value) ? value : {};
  } catch {
    // A broken or non-JSON error stream still carries a trustworthy HTTP status.
    return {};
  } finally {
    reader.releaseLock();
  }
}

const duplicateEvent=z.object({code:z.literal("CONFLICT"),outcome:z.literal("duplicate"),runId:locator,taskId:locator.optional()});
const assignmentReceipt=z.object({id:locator,status:identifier,runIds:z.array(locator).max(256),admission:z.discriminatedUnion("kind",[
  z.object({kind:z.literal("qualification_wait"),taskId:locator,reason:identifier}),
  z.object({kind:z.literal("accepted"),taskId:locator,intentId:locator,state:identifier,runId:locator.nullable()}),
]).optional()});
const webhookReceipt=z.object({runId:locator,status:z.enum(["Running","Pending"]),queuePosition:z.int().optional(),queueReason:z.string().optional()});

export async function restResponseToToolError(res: Response,name?:string): Promise<ToolFailure> {
  const body = await boundedError(res);
  const code = typeof body.code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(body.code)
    ? body.code : "UPSTREAM";
  const message = typeof body.message === "string" && publicMessages.has(body.message)
    ? body.message : "Upstream request failed";
  const details: Record<string, unknown> = {};
  if (record(body.details)) {
    for (const [key, schema] of Object.entries(safeDetails.shape)) {
      const field = schema.safeParse(body.details[key]);
      if (field.success && field.data !== undefined) details[key] = field.data;
    }
    const reviewUrl = body.details.reviewUrl;
    if (name === "task_complete" && res.status === 409 &&
      (details.reason === "non_code_acceptance_requires_session" ||
        details.reason === "non_code_acceptance_required") &&
      typeof reviewUrl === "string" &&
      /^\/projects\/[A-Za-z0-9_-]{1,128}\/tasks\/[1-9][0-9]{0,9}$/.test(reviewUrl)) {
      details.reviewUrl = reviewUrl;
    }
    const handoff = body.details.handoff;
    if (res.status !== 401 && res.status !== 403 && res.status !== 404 &&
      typeof handoff === "string" && handoff.length <= 2048 &&
      /^\/(?:runs|projects|spaces|tasks|inbox)(?:\/[a-zA-Z0-9_-]+)*$/.test(handoff)) {
      details.handoff = handoff;
    }
  }
  if (details.retryAfterSeconds === undefined) {
    const retryAfter = res.headers.get("retry-after")?.trim();
    if (retryAfter && /^[0-9]{1,9}$/.test(retryAfter)) {
      details.retryAfterSeconds = Number(retryAfter);
    } else if (retryAfter) {
      const parsedDate = Date.parse(retryAfter);
      if (Number.isFinite(parsedDate)) {
        details.retryAfterSeconds = Math.max(
          0,
          Math.ceil((parsedDate - Date.now()) / 1000),
        );
      }
    }
  }
  if(name==="agent_event_submit"&&res.status===409){
    const replay=duplicateEvent.safeParse(body);
    if(replay.success)return {isError:true,status:409,code,message,publicBody:{...replay.data,message}};
    if(body.outcome==="unknown"||body.outcome==="mismatch")details.outcome=body.outcome;
  }
  const publicBody = { code, message, ...(Object.keys(details).length ? { details } : {}) };
  return { isError: true, status: res.status, code, message, publicBody };
}

export function uncertainResponse(status: number, method: string): ToolFailure {
  const code = status === 0 ? "NETWORK" : "UPSTREAM";
  const message = status === 0 ? "Request interrupted" : "Invalid upstream response";
  const details = {
    reason: status === 0 ? "request_interrupted" : "invalid_upstream_response",
    ...(method === "GET" ? {} : { outcome: "unknown", nextAction: "reconcile" }),
  };
  return { isError: true, status, code, message, publicBody: { code, message, details } };
}

export type ToolSuccess =
  | { isError?: false; [key: string]: unknown }
  | (readonly unknown[] & { isError?: false });

const deliveryReceipt = z.object({
  acceptedId: z.string().min(1), state: z.literal("accepted"),
  delivery: z.enum(["delivered", "pending", "failed"]), retryAllowed: z.boolean(),
  continuation: z.string(), nextAction: z.string(),
});
const clarificationReceipt = z.object({
  status: z.literal("answered"), clarificationId: z.string().min(1),
  answeredAt: z.iso.datetime(), replayed: z.boolean(),
  attribution: z.object({
    version: z.literal(1), answeredVia: z.literal("personal_token"),
    ownerUserId: z.string().min(1), tokenId: z.string().min(1), tokenLabel: z.string().min(1),
  }),
});
const operationReceipt = z.object({
  operationId: z.string().min(1),
  status: z.enum(["stored", "delivered", "accepted", "blocked", "queued", "running", "refused", "refused_requires_rework", "failed", "launch_failed", "unknown", "expired", "completed"]),
  nativeId: z.string().min(1).optional(),
  nativeKind: z.string().min(1).optional(),
}).refine(value => Boolean(value.nativeId) === Boolean(value.nativeKind) &&
  (!["stored", "delivered", "completed"].includes(value.status) || Boolean(value.nativeId)));
const agreementReceipt=z.object({confirmationId:locator,initiativeId:locator,agreementRevision:z.int().positive(),version:z.union([z.literal(1),z.literal(2)]),tasks:z.array(z.object({taskId:locator,itemId:locator,projectId:locator,taskKey:locator.nullable()})).min(1),edges:z.array(z.object({fromItemId:locator,toItemId:locator,kind:locator,relationId:locator.nullable()}))});
const operatorReceipt = z.object({
  runId: z.string().min(1),
  outcome: z.enum(["delivered", "queued", "refused_requires_rework"]),
});
const signalReceipt=z.object({receiptId:locator,waitId:locator,disposition:z.enum(["accepted","duplicate"]),application:z.enum(["pending","applied","not_applied"])});
const observationReceipt=z.object({observationId:locator,stepId:locator,stepStatus:identifier,verdict:z.enum(["verified","mismatch","failed"]),replayed:z.boolean()});
const gateReceipt=z.object({artifactId:locator,gateId:z.string().min(1),status:z.enum(["passed","failed"])});
const replayReceipt=z.object({deliveryId:z.string().min(1),replayOf:z.string().min(1),eventId:z.string().min(1),
  connectionId:z.string().min(1),intentRevision:z.int().positive(),destinationRevision:z.int().positive(),state:z.enum(["queued","sent","failed","unknown","cancelled"])});
const operationWrites=new Set(["initiative_evidence","initiative_review","initiative_proposal_edit","space_discussion_create","space_discussion_append","space_discussion_stop","space_discussion_bind","space_reference_link","space_reference_unlink","space_relation_create","space_relation_delete","space_create","space_rename","space_retire","space_restore","space_member_invite","space_member_remove","space_project_enroll","space_project_withdraw","space_member_role","scratch_interrupt","scratch_stop","scratch_recover","scratch_discard","scratch_branch","scratch_handoff","scratch_send","scratch_start","agent_schedule_create","agent_schedule_update","agent_schedule_delete","agent_schedule_run_now","task_schedule_create","task_schedule_update","task_schedule_delete","task_schedule_run_now","scheduled_launch_create","scheduled_launch_reschedule","scheduled_launch_cancel","scheduled_launch_run_now","scheduled_launch_rearm","agent_attach","agent_update","agent_detach","agent_launch","agent_retry"]);
const bodyless = new Set(["notification_subscription_delete", "hitl_media_upload_cancel"]);

export async function readToolResponse(
  res: Response, name: string, method: string,
): Promise<ToolFailure | ToolSuccess> {
  if (!res.ok) return restResponseToToolError(res,name);
  if (res.status === 204 && method === "DELETE" && bodyless.has(name)) return { status: 204 };
  let value: unknown;
  try {
    value = await res.json();
  } catch {
    return uncertainResponse(res.status, method);
  }
  if(name==="agent_event_submit"){
    if(res.status===202){
      const receipt=webhookReceipt.safeParse(value);
      return receipt.success?receipt.data:uncertainResponse(res.status,method);
    }
    const receipt=assignmentReceipt.safeParse(value);
    return receipt.success&&(res.status===200||res.status===201)
      ?{...receipt.data,duplicate:res.status===200}:uncertainResponse(res.status,method);
  }
  if (name === "run_collect" && Array.isArray(value)) return value;
  if (!record(value) || Object.hasOwn(value, "isError") || !hasLaunchReceipt(name, value) ||
      ((name==="notification_subscription_create"||name==="notification_subscription_update")&&!connection.safeParse(value).success) ||
      (name==="notification_subscription_preview"&&!z.strictObject({consentDigest:z.string().regex(/^[a-f0-9]{64}$/),impacts:z.array(z.string()),expiresAt:z.string(),maskedDestination:z.string()}).safeParse(value).success) ||
      (name==="notification_delivery_replay"&&!replayReceipt.safeParse(value).success) ||
      (name==="event_reference_resolve"&&(!value.kind||!value.resourceId)) ||
      (name==="wait_signal"&&!signalReceipt.safeParse(value).success) ||
      (name==="space_release_observe"&&!observationReceipt.safeParse(value).success) ||
      (name==="gate_report"&&!gateReceipt.safeParse(value).success) ||
      ((name==="initiative_confirm"||name==="initiative_amend")&&!agreementReceipt.safeParse(value).success) ||
      (name === "operation_get" && !operationReceipt.safeParse(value).success) ||
      (operationWrites.has(name) && (!operationReceipt.safeParse(value).success || !value.nativeId)) ||
      (name === "hitl_delivery_retry" && !deliveryReceipt.safeParse(value).success) ||
      (name === "clarification_answer" && !clarificationReceipt.safeParse(value).success) ||
      (name === "run_operator_message" && !operatorReceipt.safeParse(value).success)) {
    return uncertainResponse(res.status, method);
  }
  return value;
}
