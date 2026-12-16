import assert from "node:assert/strict";
import { test } from "node:test";

import * as cap from "../structured-ask-capability.ts";

const VALID_BASE = {
  dataPlaneVersion: "execution-host-data-plane.v1",
  eventStream: true,
  asyncPrompt: true,
  runtimeObjects: true,
  limits: {
    maxEventBytes: 1_048_576,
    maxObjectBytes: 26_214_400,
    maxReplayBatch: 500,
  },
};

test("UT-SID-01 parses valid execution-host capabilities with consistent structured-ask tuple and identity correlation", () => {
  const parseCapabilities = (
    cap as unknown as {
      parseExecutionHostCapabilities: (
        raw: unknown,
      ) => { ok: true; value: Record<string, unknown> } | { ok: false; reason: string };
    }
  ).parseExecutionHostCapabilities;

  assert.equal(typeof parseCapabilities, "function");

  const plain = parseCapabilities(VALID_BASE);
  assert.equal(plain.ok, true);

  const qualified = parseCapabilities({
    ...VALID_BASE,
    hostKey: "host-alpha-01",
    bootId: "11111111-1111-4111-8111-111111111111",
    storeId: "store-alpha-01",
    structuredAskMediaVersion: 2,
    structuredAskFileRunners: ["claude:claude-sonnet-4-6", "agy:gemini-4-neon"],
    multiWindowUploadV2: true,
    workspaceFileRefV1: true,
  });
  assert.equal(qualified.ok, true);
  if (qualified.ok) {
    assert.equal(qualified.value.structuredAskMediaVersion, 2);
    assert.deepEqual(qualified.value.structuredAskFileRunners, [
      "claude:claude-sonnet-4-6",
      "agy:gemini-4-neon",
    ]);
    assert.equal(qualified.value.hostKey, "host-alpha-01");
    assert.equal(
      qualified.value.bootId,
      "11111111-1111-4111-8111-111111111111",
    );
  }
});

test("UT-SID-01 rejects inconsistent structured-ask tuples, duplicates, >20 runners, and unknown fields", () => {
  const parseCapabilities = (
    cap as unknown as {
      parseExecutionHostCapabilities: (
        raw: unknown,
      ) => { ok: true; value: Record<string, unknown> } | { ok: false; reason: string };
    }
  ).parseExecutionHostCapabilities;

  const invalidCases: Array<[string, unknown]> = [
    [
      "version-only without runners",
      { ...VALID_BASE, structuredAskMediaVersion: 2 },
    ],
    [
      "runners without version",
      { ...VALID_BASE, structuredAskFileRunners: ["claude:claude-sonnet-4-6"] },
    ],
    [
      "empty runner array",
      {
        ...VALID_BASE,
        structuredAskMediaVersion: 2,
        structuredAskFileRunners: [],
      },
    ],
    [
      "duplicate runners",
      {
        ...VALID_BASE,
        structuredAskMediaVersion: 2,
        structuredAskFileRunners: [
          "claude:claude-sonnet-4-6",
          "claude:claude-sonnet-4-6",
        ],
      },
    ],
    [
      "more than 20 runners",
      {
        ...VALID_BASE,
        structuredAskMediaVersion: 2,
        structuredAskFileRunners: Array.from(
          { length: 21 },
          (_, i) => `claude:model-${i}`,
        ),
      },
    ],
    [
      "unknown adapter prefix",
      {
        ...VALID_BASE,
        structuredAskMediaVersion: 2,
        structuredAskFileRunners: ["unknown:model-1"],
      },
    ],
    [
      "unknown extra key",
      { ...VALID_BASE, unexpectedField: true },
    ],
  ];

  for (const [label, payload] of invalidCases) {
    const parsed = parseCapabilities(payload);
    assert.equal(parsed.ok, false, `expected rejection for ${label}`);
  }
});

test("UT-SID-01 parses MAISTER_STRUCTURED_ASK_FILE_RUNNERS env fail-closed without throwing", () => {
  const parseEnv = (
    cap as unknown as {
      parseStructuredAskFileRunnersEnv: (
        raw: string | undefined,
      ) =>
        | { ok: true; runners: string[] | undefined }
        | { ok: false; reason: string };
    }
  ).parseStructuredAskFileRunnersEnv;

  assert.equal(typeof parseEnv, "function");
  assert.deepEqual(parseEnv(undefined), { ok: true, runners: undefined });
  assert.deepEqual(parseEnv("   "), { ok: true, runners: undefined });
  assert.deepEqual(parseEnv(" claude:claude-sonnet-4-6 , codex:gpt-5 "), {
    ok: true,
    runners: ["claude:claude-sonnet-4-6", "codex:gpt-5"],
  });

  for (const malformed of [
    "not-a-runner",
    "claude:model-1,claude:model-1",
    "claude:model-1,",
    Array.from({ length: 21 }, (_, i) => `codex:m-${i}`).join(","),
  ]) {
    const res = parseEnv(malformed);
    assert.equal(res.ok, false, `expected fail-closed refusal for ${malformed}`);
  }
});
