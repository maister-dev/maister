import type { ToolSpec } from "./types";

import { z } from "zod";

import taskQualificationSchema from "../../../runtime/task-qualification.schema.json";

import {
  recipientGuidance,
  TASK_SOURCE_PROPERTIES,
  taskStatement,
} from "./types";

const taskExecutionTarget = {
  description:
    "Mutually exclusive execution target selector (ADR-255). Provide either executionTarget or legacy flowId, never both. Explicit target writes require a user-backed personal/user token with exact tasks:create/tasks:update scope.",
  oneOf: [
    {
      type: "object",
      additionalProperties: false,
      required: ["kind"],
      properties: {
        kind: { type: "string", enum: ["unassigned"] },
      },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["kind", "flowId"],
      properties: {
        kind: { type: "string", enum: ["flow"] },
        flowId: { type: "string", minLength: 1, maxLength: 128 },
      },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["kind", "attachmentId"],
      properties: {
        kind: { type: "string", enum: ["agent"] },
        attachmentId: { type: "string", minLength: 1, maxLength: 128 },
      },
    },
  ],
};

const taskQualificationRouting = {
  description:
    "Structured routing proposal (ADR-255) used alongside qualification. Mutually exclusive with legacy flowId/runnerId/enqueue fields. Agent proposals must not include runnerId or model.",
  oneOf: [
    {
      type: "object",
      additionalProperties: false,
      required: ["targetKind", "flowId"],
      properties: {
        targetKind: { type: "string", enum: ["flow"] },
        flowId: { type: "string", minLength: 1, maxLength: 256 },
        runnerId: {
          type: "string",
          minLength: 1,
          maxLength: 256,
          description:
            "Omit to keep the task runner for the same resolved Flow. A different Flow uses its normal runner selection when this field is omitted. A runner-only change advances the task revision and preserves the target revision.",
        },
        enqueue: { type: "boolean" },
      },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["targetKind", "attachmentId", "expectedLinkRevision"],
      properties: {
        targetKind: { type: "string", enum: ["agent"] },
        attachmentId: { type: "string", format: "uuid" },
        expectedLinkRevision: {
          type: "integer",
          minimum: 1,
          maximum: 2147483647,
        },
        enqueue: { type: "boolean" },
      },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["targetKind"],
      properties: {
        targetKind: { type: "string", enum: ["none"] },
      },
    },
  ],
};

// Match the external ExtTriageBody variants even when MCP adds path and operation fields.
const triageVerdict = {
  anyOf: [
    ...["flowId", "runnerId", "baseBranch", "targetBranch", "promotionMode"].map(
      (field) => ({ required: [field] }),
    ),
    { required: ["enqueue"], properties: { enqueue: { type: "boolean", enum: [true] } } },
  ],
};
const triageHold = {
  required: ["flag"],
  properties: { flag: { type: "boolean", enum: [true] } },
};
const triageVariants = [
  {
    anyOf: [triageVerdict, triageHold, { required: ["priority"] }, { required: ["confidence"] }],
    not: {
      anyOf: [
        ...["qualification", "routing", "expectedInputRevision", "expectedQualificationRevision",
          "expectedTargetRevision", "requestKey"].map((field) => ({ required: [field] })),
        { allOf: [triageHold, triageVerdict] },
      ],
    },
  },
  {
    required: ["qualification", "expectedInputRevision", "expectedQualificationRevision", "requestKey"],
    properties: {
      flowId: { type: "string", maxLength: 256 },
      runnerId: { type: "string", maxLength: 256 },
    },
    not: {
      anyOf: [
        { required: ["flag"] },
        { required: ["targetBranch"] },
        { required: ["promotionMode"] },
        { required: ["routing", "flowId"] },
        { required: ["routing", "runnerId"] },
        { required: ["routing", "enqueue"] },
        {
          required: ["routing"],
          properties: {
            routing: { type: "object", properties: { targetKind: { type: "string", enum: ["flow", "agent"] } } },
            qualification: { type: "object", properties: { decision: { type: "string", not: { enum: ["ready"] } } } },
          },
        },
      ],
    },
  },
];

const taskListSelector = { slug: { type: "string" } } as const;
const activityFilters = {
  projectId: { type: "string" },
  kind: { type: "string" },
  limit: { type: "integer", minimum: 1, maximum: 200 },
} as const;

type InternalList = Readonly<{ spec: ToolSpec; validator: z.ZodType }>;

function internalList(
  description: string,
  inputSchema: ToolSpec["inputSchema"],
): InternalList {
  const spec = { description, inputSchema };
  const validator = z.fromJSONSchema(
    inputSchema as z.core.JSONSchema.JSONSchema,
  );

  return { spec, validator };
}

const internalTasks = internalList(
  "List project tasks. Supply only the project slug.",
  {
    type: "object",
    properties: taskListSelector,
    required: ["slug"],
    additionalProperties: false,
  },
);
const librarianFeed = internalList(
  "Read recent activity using optional projectId, kind and limit.",
  {
    type: "object",
    properties: activityFilters,
    additionalProperties: false,
  },
);

// Internal credentials cannot start public snapshots. Installation reads
// have a separate cursor protocol.
export function internalListForToolset(
  name: string,
  toolset: string | undefined,
): InternalList | undefined {
  if (
    name === "task_list" &&
    (toolset === "project-run" ||
      toolset === "product-flow" ||
      toolset === "librarian")
  )
    return internalTasks;
  if (name === "activity_feed" && toolset === "librarian") return librarianFeed;

  return undefined;
}

const taskCreationProperties = {
  slug: { type: "string" },
  title: { type: "string", minLength: 1 },
  prompt: { type: "string", minLength: 1 },
  statement: taskStatement,
  flowId: { type: "string", minLength: 1 },
  executionTarget: taskExecutionTarget,
  operationKey: {
    type: "string",
    minLength: 1,
    maxLength: 128,
    description:
      "Idempotency key for this effect (sent as the Idempotency-Key header). Required when acting as the librarian: reuse the SAME key when retrying the same effect, and a new key for a new effect.",
  },
  source: {
    type: "object",
    description:
      "Structured external source identity (ADR-206). Identity is kind+instance+externalId within the project; a bound identity is refused 409 source_already_bound naming the existing task.",
    properties: TASK_SOURCE_PROPERTIES,
    required: ["kind", "instance", "scope", "externalId"],
  },
};

const { operationKey: _createKey, ...previewFields } = taskCreationProperties;

const taskCreation: ToolSpec = {
  description:
    "Create a task with a title and prompt. Choose an executionTarget or legacy flowId, or omit both to leave routing open. `flowId` accepts either the flow's UUID or its ref from `flow_list` (`id` or `ref`). Use a qualified ref such as `team-api:review` for a packaged Flow or its UUID for an ambiguous name.",
  inputSchema: {
    type: "object",
    properties: taskCreationProperties,
    additionalProperties: false,
    required: ["slug", "title", "prompt"],
    not: { required: ["flowId", "executionTarget"] },
  },
};

export const TASKS_TOOL_SPECS: Record<string, ToolSpec> = {
  task_create: taskCreation,
  task_creation_preview: {
    description:
      "Preview visible task.created rules for this project and prompt. Hidden rules and concurrent changes can still start work.",
    annotations: { readOnlyHint: true },
    inputSchema: { ...taskCreation.inputSchema, properties: previewFields },
  },
  task_statement_accept: {
    description:
      "Accept a typed task statement at the current task revision. The task must still be in Backlog.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        taskId: { type: "string" },
        statement: taskStatement,
        expectedRevision: { type: "integer", minimum: 0 },
        operationKey: { type: "string", minLength: 1, maxLength: 128 },
      },
      required: [
        "slug",
        "taskId",
        "statement",
        "expectedRevision",
        "operationKey",
      ],
    },
  },
  task_send_to_triage: {
    description:
      "Send a task to triage and choose whether a later triage verdict may auto-launch it.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        taskId: { type: "string" },
        launchIntent: {
          type: "string",
          enum: ["triage_only", "triage_then_launch"],
        },
        operationKey: { type: "string", minLength: 1, maxLength: 128 },
      },
      required: ["slug", "taskId", "launchIntent", "operationKey"],
    },
  },
  task_publish_excerpt: {
    description:
      "Explicitly publish a quoted excerpt from this conversation as a task comment visible to project members. The private transcript stays private.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        taskId: { type: "string" },
        excerpt: { type: "string", minLength: 1, maxLength: 5000 },
        operationKey: { type: "string", minLength: 1, maxLength: 128 },
      },
      required: ["slug", "taskId", "excerpt", "operationKey"],
    },
  },
  clarification_request: {
    description:
      "Ask a specific project member to clarify a task before execution. A blocking request holds launch until answered or cancelled.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        taskId: { type: "string" },
        recipientUserId: {
          type: "string",
          format: "uuid",
          description: recipientGuidance,
        },
        question: { type: "string", minLength: 1, maxLength: 2000 },
        reason: { type: "string", minLength: 1, maxLength: 2000 },
        answerFormat: { type: "string", enum: ["text", "choice", "yes_no"] },
        blocking: { type: "boolean" },
        operationKey: { type: "string", minLength: 1, maxLength: 128 },
      },
      required: [
        "slug",
        "taskId",
        "recipientUserId",
        "question",
        "reason",
        "answerFormat",
        "blocking",
        "operationKey",
      ],
    },
  },
  clarification_cancel: {
    description: "Cancel an open task clarification you requested.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        taskId: { type: "string" },
        clarificationId: { type: "string" },
        operationKey: { type: "string", minLength: 1, maxLength: 128 },
      },
      required: ["slug", "taskId", "clarificationId", "operationKey"],
    },
  },
  clarification_answer: {
    description:
      "Answer a clarification addressed to you with hitl:respond:human. Use the taskId and clarificationId from decisions_list. Retry with the same credential, answer, note and operationKey after an uncertain response.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        slug: { type: "string", pattern: "^[a-zA-Z0-9_-]+$" },
        taskId: { type: "string", pattern: "^[a-zA-Z0-9_-]+$" },
        clarificationId: { type: "string", pattern: "^[a-zA-Z0-9_-]+$" },
        answer: {
          anyOf: [
            { type: "string", minLength: 1, maxLength: 4000 },
            { type: "boolean" },
          ],
        },
        additionalNote: { type: "string", maxLength: 2000 },
        operationKey: { type: "string", pattern: "^[A-Za-z0-9._:-]{8,128}$" },
      },
      required: ["slug", "taskId", "clarificationId", "answer"],
    },
  },
  clarification_list: {
    description: "List task clarifications and their current states.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        taskId: { type: "string" },
      },
      required: ["slug", "taskId"],
    },
  },
  project_members_list: {
    description:
      "List active project members eligible to receive an addressed clarification.",
    inputSchema: {
      type: "object",
      properties: { slug: { type: "string" } },
      required: ["slug"],
    },
  },
  task_list: {
    description:
      "List project tasks. With public credentials select pagination=snapshot, optionally status and limit. Follow nextCursor with identical filters. Start over on external_resync_required.",
    inputSchema: {
      type: "object",
      properties: {
        ...taskListSelector,
        pagination: { type: "string", enum: ["snapshot"] },
        cursor: { type: "string", minLength: 1, maxLength: 2048 },
        status: {
          type: "string",
          enum: ["Backlog", "InFlight", "Done", "Abandoned"],
        },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
      required: ["slug"],
    },
  },
  task_find_by_source: {
    description:
      "Find the task bound to an external source identity (kind + instance + externalId) in a project, across every task status. Returns {task: null} when the identity is unbound — look up before creating an imported task.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string", minLength: 1 },
        kind: TASK_SOURCE_PROPERTIES.kind,
        instance: TASK_SOURCE_PROPERTIES.instance,
        externalId: TASK_SOURCE_PROPERTIES.externalId,
      },
      required: ["slug", "kind", "instance", "externalId"],
    },
  },
  task_source_bind: {
    description:
      "Bind an external source identity to an unbound task (ADR-206). Same identity → no-op; a task bound to another identity → 409 source_conflict; an identity bound to another task → 409 source_already_bound. There is no tool to detach.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string", minLength: 1 },
        taskId: { type: "string", format: "uuid" },
        ...TASK_SOURCE_PROPERTIES,
        expectedRevision: { type: "integer", minimum: 0 },
      },
      required: ["slug", "taskId", "kind", "instance", "scope", "externalId"],
    },
  },
  task_get: {
    description:
      "Get a single task by ID, including optimistic task/target revisions (`revision`, `targetRevision`, `targetSource`, `executionTarget`) and qualification summary (`proposedRouting`, `routingStatus`).",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        taskId: { type: "string" },
      },
      required: ["slug", "taskId"],
    },
  },
};

export const TASK_UPDATE_TOOL_SPECS: Record<string, ToolSpec> = {
  task_update: {
    description:
      "Update a task's title, prompt, or mutually exclusive execution target. Pass the revision from task_get as expectedRevision (and expectedTargetRevision for target edits) to guard against concurrent edits.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        taskId: { type: "string" },
        title: { type: "string", minLength: 1 },
        prompt: { type: "string", minLength: 1 },
        executionTarget: taskExecutionTarget,
        expectedRevision: { type: "integer", minimum: 0 },
        expectedTargetRevision: { type: "integer", minimum: 0 },
        operationKey: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description:
            "Idempotency key for this effect (sent as the Idempotency-Key header). Required when acting as the librarian: reuse the SAME key when retrying the same effect, and a new key for a new effect.",
        },
      },
      required: ["slug", "taskId"],
      additionalProperties: false,
      anyOf: [{ required: ["title"] }, { required: ["prompt"] }, { required: ["executionTarget"] }],
    },
  },
  task_complete: {
    description:
      "Mark a task Done only after its newest primary run has completed delivery. This does not promote a run: the latest run must already be Done with a completed merge, or with an observed merged pull request. Non-code report tasks require session-authenticated human acceptance in the web UI (refused here with non_code_acceptance_requires_session and a reviewUrl). The operation is idempotent and requires a global personal token; project, agent, service, run-bound, and librarian tokens are refused.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        taskId: { type: "string" },
        expectedRevision: { type: "integer", minimum: 0 },
      },
      required: ["slug", "taskId"],
    },
  },
};

export const PROJECT_WORK_TOOL_SPECS: Record<string, ToolSpec> = {
  comment_list: {
    description:
      'List comments on a task (markdown bodies with mentions already expanded). Two expanded forms appear: `[KEY-N](/projects/<slug>/tasks/<n>)` is a real task link, while `[@<agentId>](/agents/<agentId>)` marks an AGENT MENTION — that href is a marker, not a route, so read it as "this comment mentioned <agentId>" and never follow it.',
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        taskId: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 200 },
        offset: { type: "integer", minimum: 0 },
      },
      required: ["slug", "taskId"],
    },
  },
  comment_create: {
    description:
      "Add a markdown comment to a task; KEY-N mentions are expanded to task links at write time. An `@<agentId>` handle summons that platform agent to this task: use the canonical `@<package>:<stem>` form (a bare `@<stem>` resolves only when exactly one eligible agent in the project carries that stem). Handles inside fenced code blocks, inline code spans, or existing markdown links are inert, and an unresolved handle stays literal text. The response reports every handle that resolved, each with `summonable`. `summonable: false` means it rendered as a chip but nothing will launch until a project admin enables a mention trigger. `summonable: true` is NOT a receipt that a run started — it means the handle resolved and the grant existed when you posted; the trigger consumer decides afterwards and may still skip (you cannot summon yourself), suppress (that agent already has an active run on this task), or refuse the launch. Poll the task's runs if you need to know a run actually started.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        taskId: { type: "string" },
        body: { type: "string", minLength: 1, maxLength: 10000 },
        operationKey: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description:
            "Idempotency key for this effect (sent as the Idempotency-Key header). Required when acting as the librarian: reuse the SAME key when retrying the same effect, and a new key for a new effect.",
        },
      },
      required: ["slug", "taskId", "body"],
    },
  },
  triage_set: {
    description:
      "Submit a triage verdict for a task. Required requests need qualification, requestKey, expectedInputRevision and expectedQualificationRevision from task_get. Use optional expectedTargetRevision and structured routing for a Flow, an agent attachment from task_target_list with expectedLinkRevision and no runnerId or model, or none. Set routing.enqueue to request automatic launch for an eligible Flow or an automatic attachment in a project that enables agent auto-launch. A bound qualifier receives a 202 candidate receipt published only after clean validated completion. Legacy verdicts use flowId, runnerId, baseBranch, targetBranch or promotionMode. Top-level enqueue requires a resulting Flow. The flowId field accepts either the flow's UUID or its ref from flow_list. Use a qualified ref like team-api:review for packaged Flows. Set flag to true alone to hold the task for a human. Either shape accepts priority for queue order and advisory confidence from 0 to 1. Send null to restore normal priority or clear confidence.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        taskId: { type: "string" },
        operationKey: { type: "string", pattern: "^[A-Za-z0-9._:-]{8,128}$" },
        flowId: { type: "string", minLength: 1 },
        runnerId: { type: "string", minLength: 1 },
        baseBranch: { type: "string", minLength: 1, maxLength: 255 },
        targetBranch: { type: "string", minLength: 1, maxLength: 255 },
        promotionMode: {
          type: "string",
          enum: ["local_merge", "pull_request"],
        },
        flag: { type: "boolean" },
        enqueue: { type: "boolean" },
        priority: {
          type: ["string", "null"],
          enum: ["low", "normal", "high", "urgent", null],
        },
        confidence: { type: ["number", "null"], minimum: 0, maximum: 1 },
        requestKey: { type: "string", format: "uuid" },
        expectedInputRevision: {
          type: "integer",
          minimum: 1,
          maximum: 2147483647,
        },
        expectedQualificationRevision: {
          type: ["integer", "null"],
          minimum: 1,
          maximum: 2147483647,
        },
        expectedTargetRevision: {
          type: "integer",
          minimum: 0,
          maximum: 2147483647,
        },
        routing: taskQualificationRouting,
        qualification: taskQualificationSchema,
      },
      required: ["slug", "taskId"],
      additionalProperties: false,
      oneOf: triageVariants,
    },
  },
  relation_list: {
    description:
      "List a task's typed relations. A relation may point at a task in ANOTHER " +
      "project; when you are not authorized to read that project the row still " +
      "carries the counterpart's taskKey and number but returns title=null, " +
      "status=null and redacted=true. That is a permission boundary, not missing " +
      "data — do not retry it.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        taskId: { type: "string" },
      },
      required: ["slug", "taskId"],
    },
  },
  relation_add: {
    description:
      "Add a typed relation from this task to another task. Address the target with EXACTLY ONE of `toNumber` (per-project number, same project only) or `toTaskKey` (platform-unique `KEY-N` such as `API-42`, which may name a task in ANOTHER project). `duplicate_of` marks this task as a duplicate of the target — a non-blocking annotation used by triage dedup. `requires` is SUCCESS-gated: unlike `depends_on` it does NOT release when the counterpart reaches `Abandoned` or `Failed`, so a wrong `requires` edge blocks its dependent until a human removes it — reach for `depends_on` when you want the self-healing kind.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        taskId: { type: "string" },
        kind: {
          type: "string",
          enum: [
            "blocks",
            "depends_on",
            "parent_of",
            "requires",
            "duplicate_of",
          ],
        },
        toNumber: { type: "integer", minimum: 1 },
        toTaskKey: { type: "string" },
        operationKey: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description:
            "Idempotency key for this effect (sent as the Idempotency-Key header). Required when acting as the librarian: reuse the SAME key when retrying the same effect, and a new key for a new effect.",
        },
      },
      required: ["slug", "taskId", "kind"],
    },
  },
  relation_remove: {
    description:
      "Remove a typed relation from this task (idempotent — missing relation is a no-op). Address the target with EXACTLY ONE of `toNumber` or `toTaskKey` (platform-unique `KEY-N`, may name another project's task). All five kinds are removable here, including the `requires` edges the orchestrator mints — removing one is the only way to unblock a dependent wedged behind a failed dependency.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        taskId: { type: "string" },
        kind: {
          type: "string",
          enum: [
            "blocks",
            "depends_on",
            "parent_of",
            "requires",
            "duplicate_of",
          ],
        },
        toNumber: { type: "integer", minimum: 1 },
        toTaskKey: { type: "string" },
        operationKey: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description:
            "Idempotency key for this effect (sent as the Idempotency-Key header). Required when acting as the librarian: reuse the SAME key when retrying the same effect, and a new key for a new effect.",
        },
      },
      required: ["slug", "taskId", "kind"],
    },
  },
  project_list: {
    description:
      "List the projects the token's owner can see (id, slug, name). Nothing outside the owner's visibility is ever listed.",
    inputSchema: { type: "object", properties: {} },
  },
  project_get: {
    description:
      "A project's routing directory: purpose (first README paragraph, or null when the owner may not read repository files), launchable flows, default runner, whether a triager is configured, whether Project Brain is enabled, and `asOf`. A project the owner cannot see answers like a missing one (404).",
    inputSchema: {
      type: "object",
      properties: { slug: { type: "string" } },
      required: ["slug"],
    },
  },
  task_search: {
    description:
      "Search tasks by title, prompt or key (`KEY-12`) across the owner's visible projects, 25 per page, newest first. `truncated: true` means more matches exist — pass `nextCursor` as `cursor` or narrow `q`; never treat a truncated page as the complete answer.",
    inputSchema: {
      type: "object",
      properties: {
        q: { type: "string", minLength: 1, maxLength: 200 },
        cursor: { type: "string", maxLength: 512 },
      },
      required: ["q"],
    },
  },
  work_list: {
    description:
      "The owner's cross-project work table: every task in the owner's visible projects with its derived work stage, blocked flag, latest run, readiness and who it waits on.",
    inputSchema: { type: "object", properties: {} },
  },
  decisions_list: {
    description:
      "The owner's own decision queue (HITL questions, promotable, crashed and triage-flagged work). Read-only: a human-only decision is answered by the owner in the UI, never through this tool.",
    inputSchema: {
      type: "object",
      properties: {
        operationalGrouping: {
          type: "string",
          enum: ["agent"],
          default: "agent",
          description:
            "Group repeated operational failures by project and agent.",
        },
      },
    },
  },
  activity_feed: {
    description:
      "Read cross-project activity, newest first. Personal tokens can opt into pagination=snapshot and follow nextCursor. After the final page pass resumeCursor with waitMs for a bounded wait. Restart on external_resync_required.",
    inputSchema: {
      type: "object",
      properties: {
        ...activityFilters,
        pagination: { type: "string", enum: ["snapshot"] },
        cursor: { type: "string", minLength: 1, maxLength: 2048 },
        resumeCursor: { type: "string", minLength: 1, maxLength: 2048 },
        waitMs: { type: "integer", minimum: 1, maximum: 25000 },
      },
    },
  },
};
