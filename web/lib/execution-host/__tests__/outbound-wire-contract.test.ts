import { randomUUID } from "node:crypto";

import Ajv from "ajv";
import addFormats from "ajv-formats";
import { expect, test } from "vitest";

import schema from "../../../../runtime/execution-host-channel.schema.json";
import {
  executionHostWssOperations,
  permitsExecutionHostControl,
  readWssCommand,
  readWssReply,
  readLedgerFault,
} from "../../../../runtime/execution-host-control";
import { readObjectTransferOffer } from "../../../../runtime/execution-host-object-transfer";

import { WorkspaceWorkloadPayloadSchema } from "@/lib/execution-host/workspace-prepare-schema";

test("EDGE-HCH-05 codec and published schema agree on commands, replies and separate transfer offers", () => {
  const ajv = addFormats(new Ajv({ strict: false }));
  const compile = (name: string) => ajv.compile({
    $ref: `#/components/schemas/${name}`,
    components: { schemas: schema },
  });
  const toHost = compile("ToHostFrame");
  const toWeb = compile("ToWebFrame");
  const id = "bba6706f-1d31-42d6-b52e-8a6d211a440c";
  const when = "2026-12-04T12:00:00.000Z";
  const sha256 = "d".repeat(64);
  const context = { sessionId: id, generation: "2", correlationId: id };
  const commands = [
    ["acknowledgeRuntimeEvents", [{ streamId: id, throughSequence: "4" }]],
    ["openRuntimeObjectContent", [id, { start: 0, end: 15 }]],
    ["uploadRuntimeObject", [{
      command: { kind: "runtime_object.upload", id, issuedAt: when },
      fence: { hostKey: "owner-host", assignmentId: id, assignmentEpoch: 1, runId: id },
      payload: { objectId: id, generation: 1, sizeBytes: 16, sha256 },
    }]],
  ] as const;

  for (const [operation, args] of commands) {
    const command = readWssCommand({ ...context, kind: "command", payload: { operation, arguments: args } });
    expect(toHost(command), `${operation}: ${ajv.errorsText(toHost.errors)}`).toBe(true);
    expect(toWeb(command)).toBe(false);
    const reply = readWssReply({
      ...context,
      kind: "reply",
      payload: { operation, result: { status: 200, body: null } },
    });
    expect(toWeb(reply), `${operation}: ${ajv.errorsText(toWeb.errors)}`).toBe(true);
    expect(toHost(reply)).toBe(false);
  }

  const offer = readObjectTransferOffer({
    ...context,
    kind: "transfer",
    payload: { transferId: id, operation: "uploadRuntimeObject", direction: "toHost", length: 16, offset: "0", sha256, expiresAt: when },
  });
  expect(toHost(offer), ajv.errorsText(toHost.errors)).toBe(true);
  expect(toWeb(offer)).toBe(false);
  const wrongDirection = { ...offer, payload: { ...offer.payload, direction: "toWeb" } };
  expect(toHost(wrongDirection)).toBe(false);
  expect(() => readObjectTransferOffer(wrongDirection)).toThrow();
  const standalone = { ...context, kind: "eventAck", payload: commands[0][1][0] };
  expect(toHost(standalone)).toBe(false);
  expect(() => readWssCommand(standalone)).toThrow();

  const probe = (args: unknown[]) => readWssCommand({
    ...context,
    kind: "command",
    payload: { operation: "probeProjectFacade", arguments: args },
  }).payload;
  const narrow = ["probeProjectFacade"];
  const proof = { challenge: id, revision: "1", digest: sha256 };
  const proved = probe(["project", proof]);
  expect(permitsExecutionHostControl(narrow, probe(["project"]))).toBe(true);
  expect(permitsExecutionHostControl(narrow, proved)).toBe(false);
  expect(permitsExecutionHostControl([...narrow, "project.facade.https-proof.v1"], proved)).toBe(true);
  expect(() => probe(["project", { ...proof, variant: "workspace.git.v1" }])).toThrow();

  const operations = [...executionHostWssOperations].sort();
  expect([...schema.HostCommand.properties.payload.properties.operation.enum].sort()).toEqual(operations);
  expect([...schema.HostReply.properties.payload.properties.operation.enum].sort()).toEqual(operations);
});

test("RPE RPW-03 T30 shared WSS and HTTPS command decoder rejects a valid answer file", () => {
  const payload = {
    generation: 1,
    inputGeneration: 1,
    inputDigest: "a".repeat(64),
    workload: "check",
    declarationId: "node:check",
  };
  const frame = (input: typeof payload) => ({
    sessionId: randomUUID(),
    generation: "1",
    correlationId: randomUUID(),
    kind: "command",
    payload: {
      operation: "sendWorkspaceWorkload",
      arguments: [
        `ws_${randomUUID().replaceAll("-", "")}`,
        {
          workspaceProtocol: 1,
          command: {
            id: randomUUID(),
            kind: "workspace.run",
            issuedAt: new Date().toISOString(),
          },
          owner: {
            kind: "assignment",
            hostKey: `eh_${randomUUID().replaceAll("-", "")}`,
            runId: randomUUID(),
            assignmentId: randomUUID(),
            assignmentEpoch: 1,
          },
          payload: input,
        },
      ],
    },
  });

  expect(readWssCommand(frame(payload)).payload.operation).toBe(
    "sendWorkspaceWorkload",
  );
  const answered = WorkspaceWorkloadPayloadSchema.parse({
    ...payload,
    answerFiles: [
      { alias: "ANSWER", objectId: randomUUID(), sha256: "b".repeat(64) },
    ],
  });

  expect(() => readWssCommand(frame(answered))).toThrow(
    "Invalid execution-host workspace workload",
  );
});

test("IT-RPC-03 accepts a command disposition only for the negotiated delivery and exact relay", () => {
  const commandId = randomUUID();
  const correlationId = randomUUID();
  const effective = ["sendWorkspacePreparation", "delivery.command-outcome.v1"];
  const body = { commandId, correlationId, outcome: "unknown", reason: "effect_unconfirmed" };
  const result = { status: 503, body };

  expect(readLedgerFault(result, effective, correlationId, commandId)).toEqual(body);
  expect(() => readLedgerFault(result, [], correlationId, commandId)).toThrow();
  expect(() => readLedgerFault(result, effective, randomUUID(), commandId)).toThrow();
  expect(() => readLedgerFault(result, effective, correlationId, randomUUID())).toThrow();
  expect(() => readLedgerFault({ status: 200, body }, effective, correlationId, commandId)).toThrow();
  expect(readLedgerFault({ status: 200, body: { outcome: "unknown" } }, effective, correlationId, undefined)).toBeNull();
  for (const patch of [{ outcome: "not_sent" }, { message: "private" }, { reason: "workload_admission_refused" }]) {
    expect(() => readLedgerFault({ ...result, body: { ...body, ...patch } }, effective, correlationId, commandId)).toThrow();
  }
});
