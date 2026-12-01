import { describe, expect, it } from "vitest";

import {
  AgentLaunchError,
  agentWorktreeBranchName,
  buildAgentPrompt,
  hidesAgentExistenceForLaunch,
  publicAgentLaunchMessage,
} from "@/lib/agents/launch";
import { evidenceFindingsV1Schema } from "@/lib/run-results/findings-types";
import { extractSentinelBlock } from "@/lib/flows/graph/node-output";
import { operationalEvidenceV2Schema } from "@/lib/run-results/operational-schema";

type PromptTaskRow = {
  number: number;
  title: string;
  prompt: string;
  taskKey: string;
};

type PromptClarificationRow = {
  id: string;
  seq: number;
  question: string;
  answer: unknown;
  answeredAt: Date | null;
  supersededAt: Date | null;
};

type PromptClarificationRequestRow = {
  activationState: "pending_termination" | "active" | "failed" | null;
  respondedAt: Date | null;
  supersededAt: Date | null;
};

type PromptCommentRow = {
  id: string;
  body: string;
  actorType: "user" | "agent" | "system";
  actorId: string | null;
  createdAt: Date;
};

function promptDb(input: {
  taskRows: PromptTaskRow[];
  triggerCommentRows: PromptCommentRow[];
  recentCommentRows: PromptCommentRow[];
  clarificationRows?: PromptClarificationRow[];
  clarificationRequestRows?: PromptClarificationRequestRow[];
}) {
  let commentSelectCount = 0;

  return {
    select(fields: Record<string, unknown>) {
      if ("number" in fields) {
        return {
          from: () => ({
            innerJoin: () => ({
              where: async () => input.taskRows,
            }),
          }),
        };
      }

      if ("seq" in fields) {
        return {
          from: () => ({
            leftJoin: () => ({
              where: () => ({
                orderBy: async () => input.clarificationRows ?? [],
              }),
            }),
          }),
        };
      }

      if ("activationState" in fields) {
        return {
          from: () => ({
            where: async () => input.clarificationRequestRows ?? [],
          }),
        };
      }

      commentSelectCount += 1;

      const rows =
        commentSelectCount === 1
          ? input.triggerCommentRows
          : input.recentCommentRows;

      return {
        from: () => ({
          where: () => ({
            limit: async () => rows,
            orderBy: () => ({
              limit: async () => rows,
            }),
          }),
        }),
      };
    },
  };
}

describe("agentWorktreeBranchName", () => {
  it("sanitizes package-qualified agent ids for git branch names", () => {
    const branch = agentWorktreeBranchName({
      prefix: "maister/",
      agentId: "test-pkg:platform-helper",
      runId: "12345678-1234-4234-9234-123456789abc",
    });

    expect(branch).toBe("maister/agent-test-pkg-platform-helper-12345678");
    expect(branch).toMatch(/^[A-Za-z0-9_./-]+$/);
  });
});

describe("agent launch error classification", () => {
  it("hides missing and unattached agents from token-scoped callers", () => {
    expect(
      hidesAgentExistenceForLaunch(
        new AgentLaunchError(
          "not_registered",
          "PRECONDITION",
          "agent is not registered",
        ),
      ),
    ).toBe(true);
    expect(
      hidesAgentExistenceForLaunch(
        new AgentLaunchError(
          "not_attached",
          "PRECONDITION",
          "agent is not attached",
        ),
      ),
    ).toBe(true);
    expect(
      hidesAgentExistenceForLaunch(
        new AgentLaunchError("disabled", "PRECONDITION", "agent is disabled"),
      ),
    ).toBe(false);
  });

  it("redacts quarantine internals for public launch responses", () => {
    const err = new AgentLaunchError(
      "quarantined",
      "PRECONDITION",
      "agent is quarantined: /private/repo leaked detail",
    );

    expect(publicAgentLaunchMessage(err)).toBe(
      "agent is quarantined; admin review required",
    );
  });
});

describe("buildAgentPrompt", () => {
  const parsed = {
    prompt: "Classify the task.",
  } as Parameters<typeof buildAgentPrompt>[1];

  function emptyPromptDb() {
    return promptDb({
      taskRows: [],
      triggerCommentRows: [],
      recentCommentRows: [],
    });
  }

  it("supplies closed native grammar and an executable leaf example with result-level selection", async () => {
    const prompt = await buildAgentPrompt(emptyPromptDb(), parsed, {
      id: "native-prompt",
      projectId: null,
      taskId: null,
      triggerType: "manual",
      triggerPayload: {},
      resultContract: {
        kind: "agent_profile",
        nativeContract: "evidence_findings_v1",
      },
    });
    const marker = "Native result JSON Schema:\n";
    const exampleMarker = "Native leaf result example (shape only):\n";

    expect(prompt).toContain(exampleMarker);
    const example = extractSentinelBlock(
      prompt.slice(
        prompt.indexOf(exampleMarker) + exampleMarker.length,
        prompt.indexOf(marker),
      ),
      1024 * 1024,
    );

    expect(example.kind).toBe("value");
    if (example.kind !== "value")
      throw new Error(
        "The delivered native example must use the actual output transport",
      );
    const leaf = evidenceFindingsV1Schema.parse(example.value);

    expect(leaf.findings.length).toBeGreaterThan(0);
    expect(leaf.selection).toEqual([]);
    expect(leaf.knowledgeProposals).toEqual([]);
    for (const finding of leaf.findings) {
      expect(finding.sourceFindings).toEqual([]);
      expect(finding.supporting).toEqual([]);
      expect(finding.contradicting).toEqual([]);
      expect(finding.missingEvidence).not.toHaveLength(0);
    }
    expect(prompt).toContain(marker);
    const grammar = JSON.parse(
      prompt.slice(prompt.indexOf(marker) + marker.length),
    ) as {
      properties: {
        findings: {
          items: {
            additionalProperties: boolean;
            properties: {
              supporting: {
                items: {
                  additionalProperties: boolean;
                  properties: Record<string, object>;
                };
              };
              sourceFindings: { items: { required: string[] } };
            };
          };
        };
        knowledgeProposals: {
          items: { oneOf: Array<{ additionalProperties: boolean }> };
        };
      };
    };
    const finding = grammar.properties.findings.items;

    expect(finding.additionalProperties).toBe(false);
    expect(finding.properties.supporting.items.additionalProperties).toBe(
      false,
    );
    expect(
      Object.keys(finding.properties.supporting.items.properties).sort(),
    ).toEqual(["id", "kind", "revision", "sha256", "version"]);
    expect(finding.properties.sourceFindings.items.required).toEqual([
      "childRunId",
      "resultRevision",
      "findingId",
    ]);
    expect(
      grammar.properties.knowledgeProposals.items.oneOf.every(
        (proposal: { additionalProperties: boolean }) =>
          proposal.additionalProperties === false,
      ),
    ).toBe(true);
  });

  it("supplies the actual nested operational grammar on a native result producer", async () => {
    const prompt = await buildAgentPrompt(emptyPromptDb(), parsed, {
      id: "operational-evidence-prompt",
      projectId: null,
      taskId: null,
      triggerType: "manual",
      triggerPayload: {},
      resultContract: {
        kind: "agent_operational",
        contractName: "operational_evidence_v2",
      },
    });
    const exampleMarker = "Native operational result example (shape only):\n";
    const grammarMarker = "Native operational result JSON Schema:\n";

    expect(prompt).toContain(exampleMarker);
    expect(prompt).toContain(grammarMarker);
    const example = extractSentinelBlock(
      prompt.slice(
        prompt.indexOf(exampleMarker) + exampleMarker.length,
        prompt.indexOf(grammarMarker),
      ),
      1024 * 1024,
    );

    expect(example.kind).toBe("value");
    if (example.kind !== "value")
      throw new Error("Operational result example is not a sentinel block");
    const parsedResult = operationalEvidenceV2Schema.parse(example.value);

    expect(parsedResult.findings.findings[0]?.missingEvidence).not.toHaveLength(
      0,
    );
    expect(parsedResult.references).toEqual([]);
    expect(
      JSON.parse(
        prompt.slice(prompt.indexOf(grammarMarker) + grammarMarker.length),
      ),
    ).toMatchObject({
      additionalProperties: false,
      properties: {
        coverage: {
          properties: {
            state: { enum: ["complete", "incomplete", "not_started"] },
          },
        },
        findings: {
          additionalProperties: false,
          properties: {
            findings: {
              items: {
                additionalProperties: false,
                required: expect.arrayContaining([
                  "sourceFindings",
                  "missingEvidence",
                  "basis",
                ]),
              },
            },
          },
        },
      },
    });
  });

  it("injects the Effective configuration block from the run snapshot (ADR-111)", async () => {
    const configParsed = {
      prompt: "Classify the task.",
      config: [
        { key: "detect_duplicates", type: "boolean", default: true },
        {
          key: "intake_mode",
          type: "enum",
          values: ["triage_only", "clarify"],
          default: "clarify",
          label: "Intake mode",
        },
      ],
    } as Parameters<typeof buildAgentPrompt>[1];

    const prompt = await buildAgentPrompt(emptyPromptDb(), configParsed, {
      id: "run-1",
      taskId: null,
      triggerSource: "manual",
      // The SNAPSHOT is authoritative for values — intake_mode was overridden.
      agentConfig: { detect_duplicates: true, intake_mode: "triage_only" },
    });

    expect(prompt).toContain("Effective configuration");
    expect(prompt).toContain("intake_mode");
    expect(prompt).toContain("triage_only");
    expect(prompt).toContain("detect_duplicates");
    // The config block precedes the trigger block.
    expect(prompt.indexOf("Effective configuration")).toBeLessThan(
      prompt.indexOf("## Trigger"),
    );
  });

  it("renders config VALUES from run.agentConfig, never re-resolving the declaration default", async () => {
    const configParsed = {
      prompt: "Classify the task.",
      config: [{ key: "intake_mode", type: "enum", default: "clarify" }],
    } as Parameters<typeof buildAgentPrompt>[1];

    const prompt = await buildAgentPrompt(emptyPromptDb(), configParsed, {
      id: "run-1",
      taskId: null,
      triggerSource: "manual",
      // Snapshot disagrees with the declaration default — snapshot wins.
      agentConfig: { intake_mode: "triage_only" },
    });

    expect(prompt).toContain("triage_only");
    expect(prompt).not.toContain("clarify");
  });

  it("omits the Effective configuration block when the snapshot is empty/absent", async () => {
    const noConfig = await buildAgentPrompt(emptyPromptDb(), parsed, {
      id: "run-1",
      taskId: null,
      triggerSource: "manual",
      agentConfig: null,
    });

    expect(noConfig).not.toContain("Effective configuration");

    const emptyConfig = await buildAgentPrompt(emptyPromptDb(), parsed, {
      id: "run-1",
      taskId: null,
      triggerSource: "manual",
      agentConfig: {},
    });

    expect(emptyConfig).not.toContain("Effective configuration");
  });

  it("passes the derived effective prompt to a fresh task-bound agent", async () => {
    const prompt = await buildAgentPrompt(
      promptDb({
        taskRows: [
          {
            number: 7,
            title: "Routing question",
            prompt: "Pick the right Flow.",
            taskKey: "APP",
          },
        ],
        clarificationRows: [
          {
            id: "clarification-1",
            seq: 1,
            question: "Which runner?",
            answer: { runner: "codex" },
            answeredAt: new Date("2026-07-13T10:00:00.000Z"),
            supersededAt: null,
          },
        ],
        clarificationRequestRows: [],
        triggerCommentRows: [],
        recentCommentRows: [],
      }),
      parsed,
      {
        id: "run-1",
        taskId: "task-1",
        triggerSource: "manual",
      },
    );

    expect(prompt).toContain("Pick the right Flow.");
    expect(prompt).toContain("## Human clarifications");
    expect(prompt).toContain("Question: Which runner?");
    expect(prompt).toContain('Answer: {"runner":"codex"}');
  });

  it("adds the triggering comment body and recent thread tail for task.comment_added", async () => {
    const prompt = await buildAgentPrompt(
      promptDb({
        taskRows: [
          {
            number: 7,
            title: "Routing question",
            prompt: "Pick the right Flow.",
            taskKey: "APP",
          },
        ],
        triggerCommentRows: [
          {
            id: "comment-2",
            body: "Please use the codex runner.",
            actorType: "user",
            actorId: "user-2",
            createdAt: new Date("2026-06-12T10:01:00.000Z"),
          },
        ],
        recentCommentRows: [
          {
            id: "comment-3",
            body: "One more detail.",
            actorType: "user",
            actorId: "user-3",
            createdAt: new Date("2026-06-12T10:02:00.000Z"),
          },
          {
            id: "comment-2",
            body: "Please use the codex runner.",
            actorType: "user",
            actorId: "user-2",
            createdAt: new Date("2026-06-12T10:01:00.000Z"),
          },
          {
            id: "comment-1",
            body: "What runner should I use?",
            actorType: "agent",
            actorId: "triager",
            createdAt: new Date("2026-06-12T10:00:00.000Z"),
          },
        ],
      }),
      parsed,
      {
        id: "run-1",
        taskId: "task-1",
        triggerSource: "domain_event",
        triggerEventId: 100,
        triggerPayload: {
          kind: "task.comment_added",
          payload: { taskKey: "APP-7", commentId: "comment-2" },
        },
      },
    );

    expect(prompt).toContain("## Triggering comment");
    expect(prompt).toContain("Please use the codex runner.");
    expect(prompt).toContain("## Recent task thread (last 6)");
    const recentThread = prompt.slice(
      prompt.indexOf("## Recent task thread (last 6)"),
    );

    expect(recentThread.indexOf("What runner should I use?")).toBeLessThan(
      recentThread.indexOf("Please use the codex runner."),
    );
    expect(recentThread.indexOf("Please use the codex runner.")).toBeLessThan(
      recentThread.indexOf("One more detail."),
    );
  });

  it("fails fast when task.comment_added references a missing comment row", async () => {
    await expect(
      buildAgentPrompt(
        promptDb({
          taskRows: [
            {
              number: 7,
              title: "Routing question",
              prompt: "Pick the right Flow.",
              taskKey: "APP",
            },
          ],
          triggerCommentRows: [],
          recentCommentRows: [],
        }),
        parsed,
        {
          id: "run-1",
          taskId: "task-1",
          triggerSource: "domain_event",
          triggerEventId: 100,
          triggerPayload: {
            kind: "task.comment_added",
            payload: { taskKey: "APP-7", commentId: "missing-comment" },
          },
        },
      ),
    ).rejects.toMatchObject({ code: "PRECONDITION" });
  });
});
