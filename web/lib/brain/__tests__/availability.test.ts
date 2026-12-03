import { beforeEach, describe, expect, it, vi } from "vitest";

let mockSchemaApplied = true;

vi.mock("@/lib/db/client", () => ({
  getDb: () => ({
    execute: async () => ({
      rows: [{ t: mockSchemaApplied ? "brain_items" : null }],
    }),
  }),
}));

import {
  canShowProjectBrainTab,
  isProjectBrainIndexingAvailable,
} from "@/lib/brain/availability";
import { resetBrainSchemaProbe } from "@/lib/brain/guard";

beforeEach(() => {
  mockSchemaApplied = true;
  resetBrainSchemaProbe();
});

describe("canShowProjectBrainTab", () => {
  it("shows the Project Brain tab whenever the Brain schema is applied regardless of brainEnabled or embedding config", () => {
    expect(
      canShowProjectBrainTab({
        brainEnabled: true,
        brainSchemaApplied: true,
        embeddingConfigured: true,
      }),
    ).toBe(true);
    expect(
      canShowProjectBrainTab({
        brainEnabled: false,
        brainSchemaApplied: true,
        embeddingConfigured: false,
      }),
    ).toBe(true);
    expect(
      canShowProjectBrainTab({
        brainEnabled: true,
        brainSchemaApplied: true,
        embeddingConfigured: false,
      }),
    ).toBe(true);
    expect(
      canShowProjectBrainTab({
        brainEnabled: true,
        brainSchemaApplied: false,
        embeddingConfigured: true,
      }),
    ).toBe(false);
    expect(
      canShowProjectBrainTab({
        brainEnabled: false,
        brainSchemaApplied: false,
        embeddingConfigured: false,
      }),
    ).toBe(false);
  });
});

describe("isProjectBrainIndexingAvailable", () => {
  it("requires brainEnabled and brainSchemaApplied without requiring embeddings", async () => {
    await expect(
      isProjectBrainIndexingAvailable({ brainEnabled: true }),
    ).resolves.toBe(true);
    await expect(
      isProjectBrainIndexingAvailable({ brainEnabled: false }),
    ).resolves.toBe(false);

    resetBrainSchemaProbe();
    mockSchemaApplied = false;

    await expect(
      isProjectBrainIndexingAvailable({ brainEnabled: true }),
    ).resolves.toBe(false);
  });
});
