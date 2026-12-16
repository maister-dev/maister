import "server-only";

import type { Db } from "./db";
import type { ExecutionCommand } from "@/lib/db/schema";

import { createHash } from "node:crypto";

import { eq } from "drizzle-orm";
import { z } from "zod";

import { canonicalCommandJson } from "../../../runtime/command-json";
import { isMcpDistribution } from "../../../runtime/mcp-distribution";
import { HOST_CONTROL_MAX_BYTES } from "../../../runtime/execution-host-reads";
import { GIT_OBJECT_ID } from "../../../runtime/wait-head";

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

const headRef = z
  .string()
  .regex(/^refs\/heads\/[A-Za-z0-9_][A-Za-z0-9._/-]{0,250}$/u);
const origin = { remote: z.literal("origin"), headRef };
const expected = {
  ...origin,
  expectedHead: z.string().regex(GIT_OBJECT_ID),
  repoIdentity: z
    .string()
    .min(1)
    .max(512)
    .regex(/^[a-z0-9.-]+(?::[0-9]+)?\/[a-zA-Z0-9_.\/-]+$/u),
};
const schemas = {
  "workspace.publication": z.discriminatedUnion("action", [
    z.strictObject({ ...origin, action: z.literal("inspect") }),
    z.strictObject({ ...origin, action: z.literal("evidence") }),
    z.strictObject({
      ...expected,
      action: z.literal("push"),
      expectedRemoteHead: z.string().regex(GIT_OBJECT_ID).nullable(),
    }),
    z.strictObject({
      ...expected,
      action: z.literal("open_pr"),
      baseRef: headRef,
      title: z.string().min(1).max(512),
      body: z.string().max(65_536),
      draft: z.boolean(),
    }),
  ]),
  "session.steer": z.strictObject({
    parentCommandId: z.guid(),
    contentBlocks: PromptPayloadSchema.shape.contentBlocks
      .unwrap()
      .min(1)
      .refine((blocks) =>
        blocks.every((block) => block.type !== "resource_link"),
      ),
  }),
  "mcp.prepare": z
    .record(z.string(), z.unknown())
    .refine(
      ({ refId, ...distribution }) =>
        typeof refId === "string" &&
        /^[a-zA-Z0-9_.-]{1,128}$/u.test(refId) &&
        isMcpDistribution(distribution),
    ),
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
