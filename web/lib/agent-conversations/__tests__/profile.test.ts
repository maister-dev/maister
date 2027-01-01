import type { ConversationPreviewBinding } from "../profile";

import { randomUUID } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  compareConversationProfile,
  signConversationPreview,
  verifyConversationPreview,
} from "../profile";

describe("project agent conversation profile preview proofs and comparison", () => {
  beforeEach(() => {
    vi.stubEnv("AUTH_SECRET", "unit-test-secret-" + randomUUID());
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function sampleBinding(): ConversationPreviewBinding {
    return {
      projectId: randomUUID(),
      userId: randomUUID(),
      agentId: "pkg:coder",
      agentLinkId: randomUUID(),
      profileDigest: "a".repeat(64),
      conversationId: null,
      expectedVersion: null,
      retryOfTurnId: null,
      selectionDigest: null,
      profileComparisons: [],
      requestEnvelope: {
        kind: "new",
        version: 1,
        question: "Why was this branch kept?",
        scope: { kind: "general" },
        references: [],
      },
      contextManifest: {
        version: 1,
        sources: [
          {
            handle: "E1",
            kind: "instructions",
            taskId: null,
            runId: null,
            sourceId: randomUUID(),
            revision: "v1",
            sha256: null,
          },
        ],
        restrictions: [],
      },
    };
  }

  it("enforces the exact 5-minute TTL and rejects any field or proof drift", () => {
    const binding = sampleBinding();
    const now = Date.now();
    const issued = signConversationPreview(binding, now);

    expect(Date.parse(issued.expiresAt) - now).toBe(300_000);
    expect(verifyConversationPreview(issued.proof, binding, now + 299_999)).toBe(
      issued.digest,
    );
    expect(() =>
      verifyConversationPreview(issued.proof, binding, now + 300_000),
    ).toThrow(
      expect.objectContaining({ details: { reason: "preview_expired" } }),
    );

    const mismatch = expect.objectContaining({
      details: { reason: "preview_mismatch" },
    });
    const assertMismatch = (change: Partial<ConversationPreviewBinding>) =>
      expect(() =>
        verifyConversationPreview(issued.proof, { ...binding, ...change }, now),
      ).toThrow(mismatch);

    expect(() =>
      verifyConversationPreview(issued.proof + "x", binding, now),
    ).toThrow(mismatch);
    assertMismatch({ userId: randomUUID() });
    assertMismatch({ agentLinkId: randomUUID() });
    assertMismatch({ profileDigest: "b".repeat(64) });
    assertMismatch({
      profileComparisons: [
        {
          taskId: randomUUID(),
          runId: randomUUID(),
          definition: "same",
          persona: "changed",
          runner: "unknown",
          model: "unknown",
        },
      ],
    });
    assertMismatch({ conversationId: randomUUID(), expectedVersion: "2" });
    assertMismatch({
      contextManifest: {
        ...binding.contextManifest,
        sources: [{ ...binding.contextManifest.sources[0], revision: "v2" }],
      },
    });
    assertMismatch({
      requestEnvelope: {
        ...binding.requestEnvelope,
        question: "Tampered question",
      },
    });
  });

  it("classifies definition, persona, runner, and model drift accurately including unknown historical models", () => {
    const current = {
      activity: { definitionSha256: "d".repeat(64) },
      profile: { promptSha256: "p".repeat(64) },
      summary: { runnerId: "runner-1", model: "claude-sonnet-4-6" },
    } as Parameters<typeof compareConversationProfile>[0];

    expect(
      compareConversationProfile(current, {
        definitionSha256: "d".repeat(64),
        promptSha256: "x".repeat(64),
        runnerId: "runner-1",
        configuredModel: null,
      }),
    ).toEqual({
      definition: "same",
      persona: "changed",
      runner: "same",
      model: "unknown",
    });

    expect(
      compareConversationProfile(
        { ...current, summary: { ...current.summary, model: null } },
        {
          definitionSha256: null,
          promptSha256: null,
          runnerId: null,
          configuredModel: "claude-sonnet-4-6",
        },
      ),
    ).toEqual({
      definition: "unknown",
      persona: "unknown",
      runner: "unknown",
      model: "unknown",
    });

    expect(
      compareConversationProfile(current, {
        definitionSha256: "d".repeat(64),
        promptSha256: "p".repeat(64),
        runnerId: "runner-2",
        configuredModel: "claude-sonnet-4-6",
      }),
    ).toEqual({
      definition: "same",
      persona: "same",
      runner: "changed",
      model: "same",
    });
  });
});
