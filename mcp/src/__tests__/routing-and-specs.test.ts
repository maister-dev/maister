import { describe, expect, it } from "vitest";

import { agentRoute, agentToolSpecs, validAgentArguments } from "@/agent-tools";
import { resolveHitlRoute } from "@/routing/hitl-routing";
import { coerceNumericArgs } from "@/routing/types";
import { HITL_TOOL_SPECS } from "@/specs/hitl-specs";
import { toolSpecForToolset } from "@/specs/index";
import { composeToolSpecs, type ToolSpec } from "@/specs/types";
import { dispatchTool } from "@/tools";

const minimalSpec: ToolSpec = {
  description: "Minimal test spec",
  inputSchema: { type: "object", properties: {} },
};

describe("MCP tool spec composition and argument normalization", () => {
  it("throws eagerly when duplicate tool names are registered across spec groups", () => {
    expect(() =>
      composeToolSpecs(
        { alpha_tool: minimalSpec, shared_tool: minimalSpec },
        { beta_tool: minimalSpec, shared_tool: minimalSpec },
      ),
    ).toThrow(/Duplicate MCP tool spec registration: shared_tool/);

    expect(
      Object.keys(
        composeToolSpecs(
          { alpha_tool: minimalSpec },
          { beta_tool: minimalSpec },
        ),
      ),
    ).toEqual(["alpha_tool", "beta_tool"]);
  });

  it("coerces finite numeric strings while preserving non-finite, blank, and non-numeric inputs", () => {
    const schema: ToolSpec["inputSchema"] = {
      type: "object",
      properties: {
        limit: { type: "integer" },
        confidence: { type: ["number", "null"] },
        title: { type: "string" },
      },
    };

    expect(
      coerceNumericArgs(schema, {
        limit: " 25 ",
        confidence: "0.75",
        title: "42",
      }),
    ).toEqual({ limit: 25, confidence: 0.75, title: "42" });

    expect(
      coerceNumericArgs(schema, {
        limit: "   ",
        confidence: "Infinity",
        title: "NaN",
      }),
    ).toEqual({ limit: "   ", confidence: "Infinity", title: "NaN" });

    expect(
      coerceNumericArgs(schema, { limit: "not-a-number", confidence: null }),
    ).toEqual({ limit: "not-a-number", confidence: null });

    expect(coerceNumericArgs(undefined, { limit: "10" })).toEqual({
      limit: "10",
    });
  });

  it("rejects path traversal segments cleanly before upstream dispatch", async () => {
    const result = await dispatchTool({
      name: "task_get",
      args: { slug: "../etc", taskId: "task-1" },
      ctx: { transport: "http", inboundAuthorization: "Bearer mai_test" },
      baseUrl: "http://127.0.0.1:1",
    });

    expect(result).toEqual({
      isError: true,
      status: 422,
      code: "CONFIG",
      message: "Invalid tool arguments",
    });
  });

  it("F14: exposes chosenDisposition in hitl_respond spec and forwards it to the respond endpoint", () => {
    const props = HITL_TOOL_SPECS.hitl_respond.inputSchema.properties as Record<
      string,
      { type?: string; enum?: string[] }
    >;

    expect(props.chosenDisposition).toMatchObject({
      type: "string",
      enum: ["resume", "record_only"],
    });

    for (const chosenDisposition of ["resume", "record_only"] as const) {
      const routed = resolveHitlRoute("hitl_respond", {
        runId: "run-1",
        hitlRequestId: "hitl-1",
        response: { answer: "proceed" },
        chosenDisposition,
      });

      expect(routed).toEqual({
        method: "POST",
        path: "/api/v1/ext/runs/run-1/hitl/hitl-1/respond",
        body: {
          response: { answer: "proceed" },
          chosenDisposition,
        },
      });
    }
  });

  it("F19: exposes selectedSkillPins, toolAuthorityOverride, nativeSubagentPolicy, and deliveryPolicyOverride in agent binding tools", () => {
    const sample = {
      slug: "demo",
      agentId: "team:dev",
      action: "update",
      installRevision: "inst-1",
      linkId: "link-1",
      expectedRevision: 2,
      schedulesRevision: 1,
      selectedSkillPins: null,
      toolAuthorityOverride: { allowedTools: ["Read"], strictEnforcement: true },
      nativeSubagentPolicy: "forbidden",
      deliveryPolicyOverride: { strategy: "pull_request", trigger: "manual" },
    };

    expect(validAgentArguments("agent_binding_preview", sample)).toBe(true);
    expect(
      Object.keys(
        agentToolSpecs.agent_update.inputSchema.properties as Record<
          string,
          unknown
        >,
      ),
    ).toEqual(
      expect.arrayContaining([
        "selectedSkillPins",
        "toolAuthorityOverride",
        "nativeSubagentPolicy",
        "deliveryPolicyOverride",
      ]),
    );
    expect(agentRoute("agent_binding_preview", sample)).toMatchObject({
      method: "POST",
      path: "/api/v1/ext/projects/demo/agents/team%3Adev/binding/preview",
      body: expect.objectContaining({
        nativeSubagentPolicy: "forbidden",
        toolAuthorityOverride: { allowedTools: ["Read"], strictEnforcement: true },
        deliveryPolicyOverride: { strategy: "pull_request", trigger: "manual" },
      }),
    });
  });

  it("documents assigned-task continuation fields in v2 task ask_human description", () => {
    const spec = toolSpecForToolset("ask_human", "agent", "task", "2", "task");

    for (const token of [
      "requestKey",
      "continuationVersion",
      "continuationDisposition",
      "continuationInstruction",
    ]) {
      expect(spec.description).toContain(token);
    }
  });
});
