import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  AgentView,
  type AgentViewLabels,
  type AgentViewModel,
} from "@/components/studio/agent-view";

const LABELS: AgentViewLabels = {
  metadataTitle: "Metadata",
  promptTitle: "Prompt",
  description: "Description",
  whenToCall: "When to call",
  riskTier: "Risk tier",
  workspace: "Workspace",
  workspaceRef: "Workspace ref",
  mode: "Mode",
  capabilityProfile: "Capability profile",
  recommendedCron: "Recommended cron",
  recommendedEvents: "Recommended events",
  recommendedMention: "Recommended mention",
  none: "None",
};

describe("AgentView", () => {
  it("renders human cron summary, localized event labels, and recommended eventFilters", () => {
    const agent: AgentViewModel = {
      name: "Triage Guard",
      description: "Watches failed runs",
      triggers: ["Domain event"],
      riskTier: "Low",
      workspace: "None",
      workspaceRef: null,
      mode: "Single shot",
      capabilityProfile: null,
      recommendedCron: "0 9 * * 1-5 (UTC)",
      recommendedCronSummary: "Weekdays (Mon–Fri) at 09:00",
      recommendedEvents: ["run.failed"],
      recommendedEventLabels: [{ kind: "run.failed", label: "Run failed" }],
      recommendedEventFilters: {
        actorTypes: ["system"],
        causes: ["budget_exceeded"],
      },
      recommendedEventFilterItems: [
        { axis: "actorTypes", axisLabel: "Actor type", values: ["System"] },
        {
          axis: "causes",
          axisLabel: "Cause / reason",
          values: ["budget_exceeded"],
        },
      ],
      recommendedMention: true,
      prompt: "Investigate failure",
    };

    const html = renderToStaticMarkup(
      createElement(AgentView, { agent, labels: LABELS }),
    );

    expect(html).toContain("Weekdays (Mon–Fri) at 09:00");
    expect(html).toContain("0 9 * * 1-5 (UTC)");
    expect(html).toContain("Run failed");
    expect(html).toContain("run.failed");
    expect(html).toContain('data-testid="agent-recommended-event-filters"');
    expect(html).toContain("Actor type");
    expect(html).toContain("System");
    expect(html).toContain("budget_exceeded");
    expect(html).not.toContain("{&quot;actorTypes");
    expect(html).toContain("✓");
  });

  it("falls back to raw event tokens and renders none when recommendations are absent", () => {
    const agent: AgentViewModel = {
      name: "Minimal Agent",
      description: "No schedule",
      triggers: ["Manual"],
      riskTier: "Low",
      workspace: "None",
      workspaceRef: null,
      mode: "Single shot",
      capabilityProfile: null,
      recommendedCron: null,
      recommendedEvents: ["task.created"],
      recommendedEventLabels: null,
      recommendedEventFilters: null,
      recommendedMention: false,
      prompt: "Prompt body",
    };

    const html = renderToStaticMarkup(
      createElement(AgentView, { agent, labels: LABELS }),
    );

    expect(html).toContain("task.created");
    expect(html).not.toContain('data-testid="agent-recommended-event-filters"');
    expect(html).toContain("None");
  });
});
