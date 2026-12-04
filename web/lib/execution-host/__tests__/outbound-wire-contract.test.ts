import Ajv from "ajv";
import addFormats from "ajv-formats";
import { expect, test } from "vitest";

import schema from "../../../../runtime/execution-host-channel.schema.json";
import {
  executionHostWssOperations,
  readWssCommand,
  readWssReply,
} from "../../../../runtime/execution-host-control";
import { readObjectTransferOffer } from "../../../../runtime/execution-host-object-transfer";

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

  const operations = [...executionHostWssOperations].sort();
  expect([...schema.HostCommand.properties.payload.properties.operation.enum].sort()).toEqual(operations);
  expect([...schema.HostReply.properties.payload.properties.operation.enum].sort()).toEqual(operations);
});
