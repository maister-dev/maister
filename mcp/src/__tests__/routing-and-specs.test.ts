import { describe, expect, it } from "vitest";

import { coerceNumericArgs } from "@/routing/types";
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
});
