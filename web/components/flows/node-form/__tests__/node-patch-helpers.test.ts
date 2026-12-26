import { describe, expect, it, vi } from "vitest";
import { stringify } from "yaml";

import {
  createNodeEmitter,
  patchNodeRecord,
  setNodeAction,
  setNodeActorSource,
  setNodeEnforcement,
  setNodeHooks,
  setNodeOutputRepair,
  setNodeOutputResult,
  setNodeRework,
  setNodeSession,
  setNodeSetting,
  setNodeTransitionRow,
  shouldShowOutputRepairControls,
} from "@/components/flows/node-form/node-patch-helpers";
import { type FlowYamlV1, nodeSchema } from "@/lib/config.schema";

type NodeDef = NonNullable<FlowYamlV1["nodes"]>[number];

function makeNodeWithUnknownFields(): NodeDef {
  const base: NodeDef = {
    id: "implement",
    type: "ai_coding",
    action: { prompt: "Write code", x_future_action_flag: true },
    settings: {
      runner_type: "acp",
      runner: "claude-sonnet",
      thinkingEffort: "medium",
    },
    rework: {
      allowedTargets: ["plan"],
      workspacePolicies: ["keep"],
      maxLoops: 2,
    },
    output: {
      result: { schema: "./out.json", required: true },
      repair: { enabled: true, max_turns: 3, on_exhaustion: "fail" },
    },
    transitions: { approve: "verify" },
    x_future_dsl_field: { version: 99, tags: ["alpha"] },
  };

  Object.assign(base.settings as Record<string, unknown>, {
    x_custom_setting: { nested: [1, 2, 3] },
  });
  Object.assign(base.rework as Record<string, unknown>, {
    x_custom_rework: "preserve-me",
  });
  Object.assign(base.output as Record<string, unknown>, {
    x_custom_output: 42,
  });

  return base;
}

describe("node-patch-helpers", () => {
  it("keeps the parsed node's YAML order when editing a prompt", () => {
    const node = nodeSchema.parse({
      id: "build",
      type: "ai_coding",
      transitions: { default: "done" },
      action: { prompt: "original", x_future_action_flag: true },
      x_future_dsl_field: { version: 99 },
    });

    expect(stringify(setNodeAction(node, "prompt", "updated"))).toBe(
      stringify(node).replace("prompt: original", "prompt: updated"),
    );
  });

  it("round-trips unknown/future Flow DSL keys byte-for-byte across all patchers", () => {
    const base = makeNodeWithUnknownFields();

    const afterSetting = setNodeSetting(base, "thinkingEffort", "high");
    const afterSession = setNodeSession(afterSetting, "shared_dev");
    const afterEnforcement = setNodeEnforcement(afterSession, "hooks", "strict");
    const afterHooks = setNodeHooks(afterEnforcement, {
      repetition: { max: 4 },
    });
    const afterRework = setNodeRework(afterHooks, { maxLoops: 3 });
    const afterTransition = setNodeTransitionRow(
      afterRework,
      0,
      "approved",
      "ship",
    );
    const afterGeneric = patchNodeRecord(afterTransition, (rec) => ({
      ...rec,
      session_policy: "resume",
    }));

    const rec = afterGeneric as Record<string, unknown>;
    const settings = rec.settings as Record<string, unknown>;
    const action = rec.action as Record<string, unknown>;
    const rework = rec.rework as Record<string, unknown>;
    const output = rec.output as Record<string, unknown>;

    expect(rec.x_future_dsl_field).toEqual({ version: 99, tags: ["alpha"] });
    expect(action.x_future_action_flag).toBe(true);
    expect(settings.x_custom_setting).toEqual({ nested: [1, 2, 3] });
    expect(rework.x_custom_rework).toBe("preserve-me");
    expect(output.x_custom_output).toBe(42);
    expect(output.repair).toEqual({
      enabled: true,
      max_turns: 3,
      on_exhaustion: "fail",
    });
    expect(rec.session).toBe("shared_dev");
    expect(rec.session_policy).toBe("resume");
    expect(rec.transitions).toEqual({ approved: "ship" });
  });

  it("enforces actor-vs-runner XOR without losing sibling settings", () => {
    const base = makeNodeWithUnknownFields();

    const withAgent = setNodeActorSource(base, "agent", "acme/reviewer");
    const agentSettings = (withAgent as Record<string, unknown>)
      .settings as Record<string, unknown>;

    expect(agentSettings.agent).toBe("acme/reviewer");
    expect("runner" in agentSettings).toBe(false);
    expect(agentSettings.thinkingEffort).toBe("medium");
    expect(agentSettings.x_custom_setting).toEqual({ nested: [1, 2, 3] });

    const backToRunner = setNodeActorSource(withAgent, "runner", "codex-high");
    const runnerSettings = (backToRunner as Record<string, unknown>)
      .settings as Record<string, unknown>;

    expect(runnerSettings.runner).toBe("codex-high");
    expect("agent" in runnerSettings).toBe(false);
    expect(runnerSettings.thinkingEffort).toBe("medium");

    const cleared = setNodeActorSource(backToRunner, "runner", "   ");
    const clearedSettings = (cleared as Record<string, unknown>)
      .settings as Record<string, unknown>;

    expect("runner" in clearedSettings).toBe(false);
    expect("agent" in clearedSettings).toBe(false);
    expect(clearedSettings.x_custom_setting).toEqual({ nested: [1, 2, 3] });
  });

  it("never emits mutations when readOnly is true", () => {
    const base = makeNodeWithUnknownFields();
    const onChange = vi.fn();
    const emit = createNodeEmitter(true, onChange);

    emit(setNodeSetting(base, "thinkingEffort", "low"));
    expect(onChange).not.toHaveBeenCalled();

    const editableEmit = createNodeEmitter(false, onChange);

    editableEmit(setNodeSetting(base, "thinkingEffort", "low"));
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("preserves existing AI output-repair block when engineMin < 3.18.0", () => {
    const base = makeNodeWithUnknownFields();

    expect(shouldShowOutputRepairControls(base, "3.17.0")).toBe(true);

    const withoutExistingRepair: NodeDef = {
      id: "plain",
      type: "ai_coding",
      action: { prompt: "p" },
      output: { result: { schema: "./s.json", required: true } },
    };

    expect(shouldShowOutputRepairControls(withoutExistingRepair, "3.17.0")).toBe(
      false,
    );
    expect(shouldShowOutputRepairControls(withoutExistingRepair, "3.18.0")).toBe(
      true,
    );

    const afterResultEdit = setNodeOutputResult(base, { required: false });
    const afterOutput = (afterResultEdit as Record<string, unknown>)
      .output as Record<string, unknown>;

    expect(afterOutput.repair).toEqual({
      enabled: true,
      max_turns: 3,
      on_exhaustion: "fail",
    });

    const disabledRepair = setNodeOutputRepair(base, { enabled: false });

    expect(
      ((disabledRepair as Record<string, unknown>).output as Record<string, unknown>)
        .repair,
    ).toEqual({ enabled: false });
  });
});
