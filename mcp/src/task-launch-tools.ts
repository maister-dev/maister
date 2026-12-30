import type { Tool } from "@modelcontextprotocol/sdk/types.js";

import { z } from "zod";

import { encodePathSegment } from "./path-segment";
import taskLaunchInputs from "../../runtime/task-launch-inputs.schema.json";
import versionedTaskLaunch from "../../runtime/task-launch-v2.schema.json";

export const TASK_LAUNCH_V2_MEDIA_TYPE = versionedTaskLaunch.receiptMediaType;

const operationKey = {
  type: "string",
  minLength: 1,
  maxLength: 256,
  description:
    "Required Idempotency-Key for this effect. Reuse the same key and payload after an uncertain response; use a new key for a new decision.",
};
const intentId = { type: "string", minLength: 1, maxLength: 256 };

export const LEGACY_RUN_LAUNCH_TOOL_SPEC = {
  description:
    "Deprecated compatibility adapter for automatic task launch. Prefer task_launch_options then task_launch. New effects require expectedTaskRevision, expectedSettingsToken and operationKey; only historical Librarian receipts may replay without optimistic fields. Requires current accepted qualification and armed automation. Returns an actual run receipt only after run binding; intent-only acceptance has code launch_pending and intentId. executorOverrideId is the deprecated runnerId alias; conflicting aliases are refused.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      taskId: taskLaunchInputs.launch.properties.taskId,
      expectedTaskRevision:
        taskLaunchInputs.launch.properties.expectedTaskRevision,
      expectedSettingsToken:
        taskLaunchInputs.launch.properties.expectedSettingsToken,
      runnerId: taskLaunchInputs.launch.properties.runnerId,
      executorOverrideId: taskLaunchInputs.launch.properties.runnerId,
      baseBranch: taskLaunchInputs.launch.properties.baseBranch,
      targetBranch: taskLaunchInputs.launch.properties.targetBranch,
      operationKey,
    },
    required: ["taskId"],
  },
} satisfies { description: string; inputSchema: Tool["inputSchema"] };

export const TASK_LAUNCH_TOOL_SPECS = {
  task_launch_options: {
    description:
      "Read the exact current taskRevision and settingsToken before an automatic launch. Pass them as expectedTaskRevision and expectedSettingsToken to task_launch with the same Flow/agent/workspace/package selection. Includes qualification and any active launch; this read does not launch or grant human authority.",
    inputSchema: { ...taskLaunchInputs.options, type: "object" },
  },
  task_launch: {
    description:
      "Accept an automatic task launch for the exact task revision and resolved settings token. Select an attached code-delivery agent with agentId and optional workspace, or a Flow with flowId; never combine the targets. Requires current accepted qualification and armed automation. Token callers cannot create a human manual decision. The returned intent may wait for capacity; acceptance does not prove model dispatch or delivery.",
    inputSchema: {
      ...taskLaunchInputs.launch,
      type: "object",
      properties: { ...taskLaunchInputs.launch.properties, operationKey },
      required: [...taskLaunchInputs.launch.required, "operationKey"],
    },
  },
  task_launch_status: {
    description:
      "Read an accepted task launch intent, its admission basis, state, linked run and actionable hold reason. Requires current scoped read access; does not launch or retry anything.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { intentId },
      required: ["intentId"],
    },
  },
  task_launch_cancel: {
    description:
      "Cancel a task launch before dispatch using its current state version. This records a token cancellation decision and retains the original admission audit. An executing launch cannot be cancelled through this operation.",
    inputSchema: {
      ...taskLaunchInputs.cancel,
      type: "object",
      properties: {
        ...taskLaunchInputs.cancel.properties,
        intentId,
        operationKey,
      },
      required: [
        ...taskLaunchInputs.cancel.required,
        "intentId",
        "operationKey",
      ],
    },
  },
  task_launch_replace: {
    description:
      "Atomically replace an undispatched launch with a newly qualified automatic request for the exact current task revision and settings token. Requires the old intent's current state version. A refusal leaves the predecessor unchanged; a token cannot inherit a human grant for the new request.",
    inputSchema: {
      ...taskLaunchInputs.replace,
      type: "object",
      properties: {
        ...taskLaunchInputs.replace.properties,
        intentId,
        operationKey,
      },
      required: [
        ...taskLaunchInputs.replace.required,
        "intentId",
        "operationKey",
      ],
    },
  },
  task_launch_options_v2: {
    description: "Preview an automatic task launch with an eligible-supervisor policy or an explicit host pin.",
    inputSchema: { ...versionedTaskLaunch.options, type: "object" },
  },
  task_launch_v2: {
    description: "Submit a versioned project launch. The receipt can be pending repository verification before placement. Qualification and automation authority are checked before accepting the intent.",
    inputSchema: {
      ...versionedTaskLaunch.launch, type: "object",
      properties: { ...versionedTaskLaunch.launch.properties, operationKey },
      required: [...versionedTaskLaunch.launch.required, "operationKey"],
    },
  },
  task_launch_status_v2: {
    description: "Read the current source, placement, or terminal state of a versioned project launch request.",
    inputSchema: { type: "object", additionalProperties: false, properties: { intentId }, required: ["intentId"] },
  },
  task_launch_cancel_v2: {
    description: "Cancel an undispatched versioned project launch at its current public receipt revision.",
    inputSchema: {
      ...versionedTaskLaunch.cancel, type: "object",
      properties: { ...versionedTaskLaunch.cancel.properties, intentId, operationKey },
      required: [...versionedTaskLaunch.cancel.required, "intentId", "operationKey"],
    },
  },
  task_launch_replace_v2: {
    description: "Replace a versioned project launch that needs source verification or renewed approval.",
    inputSchema: {
      ...versionedTaskLaunch.replace, type: "object",
      properties: { ...versionedTaskLaunch.replace.properties, intentId, operationKey },
      required: [...versionedTaskLaunch.replace.required, "intentId", "operationKey"],
    },
  },
} satisfies Record<
  string,
  { description: string; inputSchema: Tool["inputSchema"] }
>;

export type TaskLaunchToolName = keyof typeof TASK_LAUNCH_TOOL_SPECS;
type LaunchAdmissionToolName = TaskLaunchToolName | "run_launch";

export function isTaskLaunchTool(name: string): name is TaskLaunchToolName {
  return Object.hasOwn(TASK_LAUNCH_TOOL_SPECS, name);
}

const launchReceipt = z.object({
  schemaVersion: z.literal(1),
  intentId: z.string().min(1).max(256),
  taskId: z.string().min(1).max(256),
  state: z.enum(["queued", "preparing", "run_bound", "held", "cancelled", "failed", "settled"]),
  stateVersion: z.int().positive(),
  basis: z.enum(["manual", "automatic", "execution_child"]),
  acceptedAt: z.iso.datetime({ offset: true }),
  taskRevision: z.int().nonnegative(),
  inputRevision: z.int().positive(),
  settingsDigest: z.string().regex(/^[a-f0-9]{64}$/),
  runId: z.string().min(1).nullable(),
  reason: z.string().nullable(),
  snapshot: z.object({
    kind: z.enum(["flow", "agent"]),
    workspace: z.enum(["none", "repo_read", "worktree"]),
    agentId: z.string().nullable(),
    flowId: z.string().nullable(),
    flowRevisionId: z.string().nullable(),
    runnerIds: z.array(z.string().min(1)).min(1),
    baseCommit: z.string().nullable(),
    targetBranch: z.string().nullable(),
    promotionMode: z.enum(["local_merge", "rebase_merge", "pull_request"]),
    autoPromote: z.boolean(),
  }),
});
// JSON imports infer mutually exclusive keys as optional undefined properties.
const launchReceiptV2 = z.fromJSONSchema(
  versionedTaskLaunch.receipt as unknown as z.core.JSONSchema.JSONSchema,
);

export function hasLaunchReceipt(name: string, value: Record<string, unknown>): boolean {
  if (!isTaskLaunchTool(name) || name.startsWith("task_launch_options")) return true;
  const schema = isVersionedTaskLaunchTool(name) ? launchReceiptV2 : launchReceipt;
  return schema.safeParse(value).success;
}

export function isVersionedTaskLaunchTool(name: string): boolean {
  return isTaskLaunchTool(name) && name.endsWith("_v2");
}

export function isLaunchAdmissionTool(
  name: string,
): name is LaunchAdmissionToolName {
  return name === "run_launch" || isTaskLaunchTool(name);
}

const taskLaunchSchemas = {
  ...TASK_LAUNCH_TOOL_SPECS,
  run_launch: LEGACY_RUN_LAUNCH_TOOL_SPEC,
};
const taskLaunchValidators = Object.fromEntries(
  Object.entries(taskLaunchSchemas).map(([name, spec]) => {
    const schema = spec.inputSchema as z.core.JSONSchema.JSONSchema;
    if (!isVersionedTaskLaunchTool(name) || !("allOf" in schema)) return [name, z.fromJSONSchema(schema)];
    // Zod only imports `not: {}`. The versioned placement exclusion stays in the published schema.
    const { allOf: _exclusion, ...native } = schema;
    return [name, z.fromJSONSchema(native).refine((value) =>
      value === null || typeof value !== "object" || !("placement" in value && "executionHostId" in value),
    { path: ["placement"], message: "Specify one host placement policy" })];
  }),
);

export function taskLaunchArgumentIssues(
  name: LaunchAdmissionToolName,
  args: Record<string, unknown>,
): Array<{ path: PropertyKey[]; code: string }> | null {
  // Zod JSON-schema composition can widen unknown-key handling. Check the
  // canonical declared keys independently before its nested/target validator.
  const properties = taskLaunchSchemas[name].inputSchema.properties;
  const unknownKeys = Object.keys(args).filter(
    (key) => !Object.hasOwn(properties, key),
  );

  if (unknownKeys.length)
    return unknownKeys.map((key) => ({
      path: [key],
      code: "unrecognized_keys",
    }));
  const result = taskLaunchValidators[name].safeParse(args);

  return result.success
    ? null
    : result.error.issues.map(({ path, code }) => ({ path, code }));
}

export function taskLaunchRouting(
  name: TaskLaunchToolName,
  args: Record<string, unknown>,
): {
  method: "GET" | "POST";
  path: string;
  body?: Record<string, unknown>;
} {
  const root = "/api/v1/ext/task-launch-intents";

  if (name === "task_launch_options" || name === "task_launch_options_v2") {
    const { placement, ...selection } = args;
    const query = new URLSearchParams(
      Object.entries(selection).map(([key, value]): [string, string] => [
        key,
        key === "packageVersions" || key === "deliveryPolicy" ? JSON.stringify(value) : String(value),
      ]),
    );
    if (placement && typeof placement === "object" && "kind" in placement) {
      query.set("placement", String(placement.kind));
      if (placement.kind === "pinned" && "executionHostId" in placement)
        query.set("executionHostId", String(placement.executionHostId));
    }

    return { method: "GET", path: `${root}/options?${query.toString()}` };
  }

  if (name === "task_launch" || name === "task_launch_v2") {
    return { method: "POST", path: root, body: args };
  }
  const { intentId: selectedIntentId, ...body } = args;
  const path = `${root}/${encodePathSegment(selectedIntentId, "intentId", { allowSlash: true })}`;

  if (name === "task_launch_status" || name === "task_launch_status_v2") return { method: "GET", path };

  return {
    method: "POST",
    path: `${path}/${name === "task_launch_cancel" || name === "task_launch_cancel_v2" ? "cancel" : "replace"}`,
    body,
  };
}
