import { randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";

import type { EvidenceAnchor, EvidenceItem } from "../source";

import { packWorkEvidence } from "../work-packet";
import { contextPacket, packEvidence, requireContextBudget } from "../packet";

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

  it("narrows optional material on a busy Run, replays the exact selection and refuses oversized required evidence", () => {
    const anchor: EvidenceAnchor = {
      taskId: "task",
      runId: "run",
      agentId: "agent",
      agentLinkId: "link",
      projectId: "project",
      userId: "owner",
    };
    const item = (kind: EvidenceItem["kind"], index: number): EvidenceItem => ({
      kind,
      sourceId: String(index),
      revision: "1",
      recordedAt: null,
      label: kind,
      provenance: kind,
      excerpt: "retained",
    });
    const kinds: EvidenceItem["kind"][] = [
      "execution_witness",
      "task",
      "configuration",
      "instructions",
      "delivery",
      "result",
      "check",
      "human_answer",
      "correction",
      "human_answer",
      "review",
      "correction",
      "review",
      "review",
      "review",
      "review",
      "transcript",
      "transcript",
      "tool_activity",
      "tool_activity",
      "artifact",
      "diff",
      "commit",
      "memory",
      "memory",
      "memory",
      "memory",
    ];
    const items = kinds.map(item);
    const { manifest } = packWorkEvidence(anchor, items, []);

    expect(manifest.sources).toHaveLength(24);
    expect(manifest.sources[0].evidenceSubset).toBe(true);
    const excluded = items.filter(
      (entry) => !manifest.sources.some((s) => s.sourceId === entry.sourceId),
    );
    expect(excluded.map((s) => s.kind)).toEqual([
      "transcript",
      "tool_activity",
      "tool_activity",
    ]);
    const later = [item("transcript", 100), ...items];
    expect(
      packWorkEvidence(anchor, later, [], manifest.sources).manifest,
    ).toEqual(manifest);

    expect(() =>
      packWorkEvidence(
        anchor,
        Array.from({ length: 25 }, (_, i) => item("review", i)),
        [],
      ),
    ).toThrow(
      expect.objectContaining({
        details: { reason: "selection_limit_exceeded" },
      }),
    );
    const dense = Array.from({ length: 7 }, (_, i) => ({
      ...item("review", i),
      excerpt: "💬".repeat(2000),
    }));

    expect(() => packWorkEvidence(anchor, dense, [])).toThrow(
      expect.objectContaining({
        details: { reason: "context_budget_exceeded" },
      }),
    );
  });
});
