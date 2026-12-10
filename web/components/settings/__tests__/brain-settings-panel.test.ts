import type { MemoryAuthoringSettings } from "@/lib/memory-authoring/settings";
import type { BrainSettings } from "@/lib/brain/settings";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useTranslations: (ns: string) => (key: string) => `${ns}.${key}`,
}));

import { BrainSettingsPanel } from "@/components/settings/brain-settings-panel";

const EMPTY: BrainSettings = {
  embeddingBaseUrl: null,
  embeddingModel: null,
  embeddingDimensions: null,
  embeddingApiKeyRef: null,
  distillBaseUrl: null,
  distillModel: null,
  distillApiKeyRef: null,
};

function render(
  settings: BrainSettings,
  authoring?: MemoryAuthoringSettings,
): string {
  return renderToStaticMarkup(
    createElement(BrainSettingsPanel, { settings, authoring }),
  );
}

describe("BrainSettingsPanel (admin platform)", () => {
  it("renders the section title and all provider config fields", () => {
    const html = render(EMPTY);

    expect(html).toContain("settings.brainTitle");
    expect(html).toContain("settings.brainEmbeddingSection");
    expect(html).toContain("settings.brainBaseUrl");
    expect(html).toContain("settings.brainModel");
    expect(html).toContain("settings.brainDimensions");
    expect(html).toContain("settings.brainApiKeyRef");
    expect(html).toContain("settings.brainDistillSection");
    expect(html).toContain("settings.brainDistillBaseUrl");
    expect(html).toContain("settings.brainDistillModel");
    expect(html).toContain("settings.brainDistillApiKeyRef");
    // A save affordance, and no success glyph before any save.
    expect(html).toContain("settings.save");
    expect(html).not.toContain("settings.brainSaved");
  });

  it("hydrates the inputs from the stored settings (model + dimensions)", () => {
    const html = render({
      ...EMPTY,
      embeddingModel: "text-embedding-3-small",
      embeddingDimensions: 1536,
      embeddingApiKeyRef: "env:EMBEDDING_API_KEY",
      distillBaseUrl: "https://api.glm.test/v1",
      distillModel: "glm-distill",
      distillApiKeyRef: "env:GLM_API_KEY",
    });

    expect(html).toContain('value="text-embedding-3-small"');
    expect(html).toContain('value="1536"');
    // The API key REFERENCE (env:NAME) is shown — it is not a secret.
    expect(html).toContain('value="env:EMBEDDING_API_KEY"');
    expect(html).toContain('value="https://api.glm.test/v1"');
    expect(html).toContain('value="glm-distill"');
    expect(html).toContain('value="env:GLM_API_KEY"');
  });
  it("KW-07 shows the revision and exposes replacement and restore actions", () => {
    const builtin = {
      text: "Original glossary rule.",
      revision: "builtin:1",
      source: "builtin" as const,
      digest: "a".repeat(64),
    };
    const html = render(EMPTY, {
      builtinAuthoringGuide: builtin,
      authoringGuide: {
        ...builtin,
        text: "Replacement guide.",
        revision: "override:1",
        source: "override",
      },
      installationRevision: 2,
      knowledgeLanguage: "ru",
    });

    expect(html).toContain("Replacement guide.");
    expect(html).toContain("override:1");
    expect(html).toContain("settings.memoryAuthoringCompare");
    expect(html).toContain("settings.memoryAuthoringPublish");
    expect(html).toContain("settings.memoryAuthoringRestore");
  });
});
