import "server-only";

import type { Db } from "./db";
import type { ExecutionCommand } from "@/lib/db/schema";

import { createHash } from "node:crypto";

import { eq } from "drizzle-orm";
import { z } from "zod";

import { canonicalCommandJson } from "../../../runtime/command-json";
import {
  type McpPreparationRequest,
  isMcpPreparationRequest,
} from "../../../runtime/mcp-distribution";
import { HOST_CONTROL_MAX_BYTES } from "../../../runtime/execution-host-reads";
import {
  isOutboundPublication,
  type WorkspacePublicationRequest,
} from "../../../runtime/workspace-publication";

import { PromptPayloadSchema } from "./command-request";
import { redactPayload } from "./redact";

import { executionCommandRequests } from "@/lib/db/schema";
import { pgErrorOf } from "@/lib/db/pg-error";
import { MaisterError } from "@/lib/errors";

export type PrivateCommandKind =
  (typeof executionCommandRequests.$inferSelect)["kind"];
const variants = {
  "session.steer": ["steer", "session.steer.v1"],
  "mcp.prepare": ["prepareMcp", "mcp.prepare.v1"],
  "workspace.publication": ["workspacePublication", "workspace.publication.v1"],
} as const satisfies Record<PrivateCommandKind, readonly [string, string]>;

export function isPrivateCommandKind(
  kind: ExecutionCommand["kind"],
): kind is PrivateCommandKind {
  return Object.hasOwn(variants, kind);
}

export function acceptsPrivateRequest(
  kind: PrivateCommandKind,
  operations: readonly string[],
): boolean {
  return variants[kind].every((operation) => operations.includes(operation));
}

const schemas = {
  "workspace.publication": z.custom<WorkspacePublicationRequest>(
    isOutboundPublication,
  ),
  "session.steer": z.strictObject({
    parentCommandId: z.guid(),
    contentBlocks: PromptPayloadSchema.shape.contentBlocks
      .unwrap()
      .min(1)
      .refine((blocks) =>
        blocks.every((block) => block.type !== "resource_link"),
      ),
  }),
  "mcp.prepare": z.custom<McpPreparationRequest>(isMcpPreparationRequest),
} satisfies Record<PrivateCommandKind, z.ZodType>;

function invalid(reason: string): MaisterError {
  return new MaisterError(
    "ACP_PROTOCOL",
    "A private ledger request could not be verified",
    {
      details: { reason },
    },
  );
}

function verifyRequest(command: ExecutionCommand, value: unknown) {
  const { kind } = command;

  if (!isPrivateCommandKind(kind)) throw invalid("private_request_invalid");
  const parsed = schemas[kind].safeParse(value);

  if (
    !parsed.success ||
    (kind === "mcp.prepare") !== (command.targetSessionId === null)
  )
    throw invalid("private_request_invalid");
  const payload = parsed.data;
  const { privateRequestVersion, ...projection } = command.payload;

  if (privateRequestVersion !== undefined && privateRequestVersion !== 1)
    throw invalid("private_request_mismatch");
  if (
    canonicalCommandJson(redactPayload(kind, payload)) !==
    canonicalCommandJson(projection)
  )
    throw invalid("private_request_mismatch");
  const canonical = canonicalCommandJson({
    version: 1,
    commandId: command.id,
    kind,
    hostId: command.executionHostId,
    runId: command.runId,
    assignmentId: command.executionAssignmentId,
    assignmentEpoch: command.assignmentEpoch,
    target: command.targetSessionId,
    issuedAt: command.createdAt.toISOString(),
    payload,
  });

  if (Buffer.byteLength(canonical) > HOST_CONTROL_MAX_BYTES)
    throw invalid("private_request_invalid");

  return {
    commandId: command.id,
    kind,
    requestVersion: 1,
    requestSha256: createHash("sha256").update(canonical).digest("hex"),
    payload,
  };
}

export async function storePrivateRequest(
  tx: Db,
  row: ExecutionCommand,
  value: unknown,
): Promise<void> {
  const request = verifyRequest(row, value);

  try {
    await tx.insert(executionCommandRequests).values(request);
  } catch (error) {
    // Driver query text and constraint detail can both include the private payload.
    const pg = pgErrorOf(error);

    throw new MaisterError(
      "ACP_PROTOCOL",
      "The original private command request could not be recorded",
      {
        details: {
          commandId: row.id,
          reason: "private_request_rejected",
          sqlState: pg?.code,
          constraint: pg?.constraint,
        },
      },
    );
  }
}

export async function readPrivateLedgerRequest(
  db: Db,
  row: ExecutionCommand,
): Promise<Record<string, unknown>> {
  const [stored] = await db
    .select()
    .from(executionCommandRequests)
    .where(eq(executionCommandRequests.commandId, row.id));

  if (!stored) throw invalid("private_request_missing");
  const original = verifyRequest(row, stored.payload);

  if (
    row.payload.privateRequestVersion !== stored.requestVersion ||
    stored.kind !== row.kind ||
    stored.requestVersion !== original.requestVersion ||
    stored.requestSha256 !== original.requestSha256
  )
    throw invalid("private_request_mismatch");

  return original.payload;
}
