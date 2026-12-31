import { randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  contextPacket,
  packEvidence,
  requireContextBudget,
} from "../packet";

describe("project agent conversation context packet budgeting and truncation", () => {
  it("clips excerpts on Unicode scalar boundaries and enforces aggregate packet size", () => {
    const anchor = { taskId: "task", runId: "run" };
    const item = {
      sourceId: "ref",
      kind: "review" as const,
      revision: "1",
      recordedAt: null,
      provenance: "review",
      label: "review",
      excerpt: "🧪".repeat(2001),
    };
    const packet = packEvidence(anchor, [item], []);

    expect(packet.sources[0]).toMatchObject({
      excerpt: "🧪".repeat(2000),
      truncated: true,
    });
    expect(() =>
      packEvidence(
        anchor,
        Array.from({ length: 7 }, (_, n) => ({
          ...item,
          sourceId: String(n),
        })),
        [],
      ),
    ).toThrow(
      expect.objectContaining({
        details: { reason: "context_budget_exceeded" },
      }),
    );
  });

  it("deduplicates source restrictions up to 128 and rejects overflow", () => {
    const refs = Array.from({ length: 128 }, () => ({
      kind: "project" as const,
      projectId: randomUUID(),
    }));

    expect(
      contextPacket([], refs.concat(refs)).manifest.restrictions,
    ).toHaveLength(128);
    expect(() =>
      contextPacket(
        [],
        [...refs, { kind: "project", projectId: randomUUID() }],
      ),
    ).toThrow();
  });

  it("checks exact UTF-8 byte boundaries for multibyte context payloads", () => {
    const text = "я".repeat(24_575);

    expect(() => requireContextBudget(text)).not.toThrow();
    expect(() => requireContextBudget(text + "!")).toThrow();
  });
});
