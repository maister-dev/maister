import pino from "pino";
import { expect, it } from "vitest";

import { redactPrivateLogger } from "../private-logger";

import { MaisterError } from "@/lib/errors";

it("keeps only safe diagnostic fields across child bindings, arrays, cycles and nested errors", () => {
  const output: string[] = [];
  const logger = redactPrivateLogger(
    pino(
      { base: null },
      {
        write: (line: string) => {
          output.push(line);
        },
      },
    ),
  ).child({ conversationId: "sensitive", phase: "recovery" });
  const failure = new MaisterError("PRECONDITION", "sensitive", {
    cause: new Error("sensitive"),
    details: { reason: "assignment_fenced", token: "sensitive" },
  });
  const entry = {
    runId: "sensitive",
    eventId: "sensitive",
    reason: "aaaaaaaa-1234-4000-8000-000000000000",
    causeCode: "a".repeat(64),
    acpSessionId: "sensitive",
    incarnationId: "sensitive",
    objectId: "sensitive",
    liveRunIds: ["sensitive"],
    requestSha256: "sensitive",
    terminalEvidenceSha256: "sensitive",
    workloads: [{ text: "sensitive" }],
    err: failure,
    cause: new Error("sensitive"),
    attempts: 3,
  };
  const errors: unknown[] = [entry];
  errors.push(errors);
  logger.warn(
    { errors, credential: "sensitive", err: "sensitive" },
    "private recovery",
  );
  expect(output).toHaveLength(1);
  expect(output[0]).not.toContain("sensitive");
  expect(output[0]).not.toContain(entry.reason);
  expect(output[0]).not.toContain(entry.causeCode);
  expect(JSON.parse(output[0])).toMatchObject({
    phase: "recovery",
    errors: [
      expect.objectContaining({
        attempts: 3,
        err: {
          type: "MaisterError",
          code: "PRECONDITION",
          reason: "assignment_fenced",
        },
        cause: { type: "Error" },
      }),
      "[Circular]",
    ],
  });
  expect(entry.runId).toBe("sensitive");
});
