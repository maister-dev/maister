import type { ToolSpec } from "./types";

import { LEGACY_RUN_LAUNCH_TOOL_SPEC } from "../task-launch-tools";

export const RUNS_TOOL_SPECS: Record<string, ToolSpec> = {
  run_launch: LEGACY_RUN_LAUNCH_TOOL_SPEC,
  run_get: {
    description:
      "Get a run by ID. A Failed, Crashed or Abandoned run carries terminalCause {code, reason?, source} — why it ended; null otherwise.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
      },
      required: ["runId"],
    },
  },
  activity_pulse: {
    description:
      "Get the assistant pulse for the token-bound project: persisted happened facts, the current active-run snapshot, and pending needs-you items. Requires a project-bound token with runs:read.",
    inputSchema: {
      type: "object",
      properties: {
        since: { type: "string" },
        salience: {
          type: "string",
          enum: ["high", "normal", "low"],
        },
      },
    },
  },
  run_diff: {
    description:
      "Read the bounded text patch for a run. Filter with an exact changed path. Requires exact personal runs:changes:read.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string", minLength: 1, maxLength: 192 },
        workspaceId: { type: "string", minLength: 1, maxLength: 192 },
        sourceWitness: { type: "string", pattern: "^[a-f0-9]{64}$" },
        path: { type: "string", minLength: 1, maxLength: 4096 },
      },
      required: ["runId"],
      additionalProperties: false,
    },
  },
  run_changes: {
    description:
      "List authorized changed paths and obtain the source witness for run_changed_file. Request includeIndexWitness for staged content. Requires exact personal runs:changes:read.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string", minLength: 1, maxLength: 192 },
        workspaceId: { type: "string", minLength: 1, maxLength: 192 },
        sourceWitness: { type: "string", pattern: "^[a-f0-9]{64}$" },
        cursor: { type: "string", minLength: 1, maxLength: 2048 },
        limit: { type: "integer", minimum: 1, maximum: 50 },
        includeIndexWitness: { type: "boolean" },
      },
      required: ["runId"],
      additionalProperties: false,
    },
  },
  run_changed_file: {
    description:
      "Read bounded UTF-8 from an exact changed file in the witnessed run workspace. Requires exact personal runs:changes:read.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string", minLength: 1, maxLength: 192 },
        workspaceId: { type: "string", minLength: 1, maxLength: 192 },
        sourceWitness: { type: "string", pattern: "^[a-f0-9]{64}$" },
        path: { type: "string", minLength: 1, maxLength: 4096 },
      },
      required: ["runId", "sourceWitness", "path"],
      additionalProperties: false,
    },
  },
  run_artifacts: {
    description:
      "List shared run artifacts and their validity and available representations. Requires exact personal runs:artifacts:read.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string", minLength: 1, maxLength: 192 },
        cursor: { type: "string", minLength: 1, maxLength: 2048 },
        limit: { type: "integer", minimum: 1, maximum: 50 },
      },
      required: ["runId"],
      additionalProperties: false,
    },
  },
  run_artifact_text: {
    description:
      "Read the supported bounded text representation of one shared run artifact. Requires exact personal runs:artifacts:read.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string", minLength: 1, maxLength: 192 },
        artifactId: { type: "string", minLength: 1, maxLength: 192 },
      },
      required: ["runId", "artifactId"],
      additionalProperties: false,
    },
  },
  run_media_list: {
    description:
      "List authorized sealed visual attachments for a Run. Requires exact global personal runs:media:read. Follow nextCursor with after.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string", minLength: 1 },
        after: { type: "string", minLength: 1 },
      },
      required: ["runId"],
      additionalProperties: false,
    },
  },
  run_media_get: {
    description:
      "Inspect one sealed attachment and its authorized HTTP representation paths. Requires exact global personal runs:media:read.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string", minLength: 1 },
        attachmentId: { type: "string", minLength: 1 },
      },
      required: ["runId", "attachmentId"],
      additionalProperties: false,
    },
  },
};

export const RUN_ORCHESTRATION_TOOL_SPECS: Record<string, ToolSpec> = {
  run_activity: {
    description:
      "Get semantic assistant activity for one run, with mutation-horizon replay via sinceId. Requires a project-bound token with runs:read.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        sinceId: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 200 },
        salience: {
          type: "string",
          enum: ["high", "normal", "low"],
        },
      },
      required: ["runId"],
    },
  },
  run_delegate: {
    description:
      "Delegate work to a governed child run. Task-backed delivery effects require operationKey; accepted queued responses return intentId with null runId/childRunId until real binding. Reuse the same key and body after an uncertain response. Supply EXACTLY ONE target: target.agentId = a single-purpose catalog agent (one session, one turn-loop, package-qualified <packageName>:<stem>); target.flowId = a governed multi-node process from the project's enabled+trusted flows (its own graph, gates, review). For target.flowId, use the UUID or package:local ref from flow_list. An agent target whose definition names a Flow requires mode:task. Flow targets and these agent facades accept only title and runnerOverride — workspace, workspaceMode, persistent, addressableKey, resultProfile are standalone-agent-only and are refused, not ignored; a flow child always gets a linked board task (childTaskId is always returned) and run_rework/run_message do not apply to it. For an agent target, mode:'task' also creates a child board task linked parent_of under the orchestrator's task and mode:'run' spawns a board-less child; for a flow target mode is only recorded (the carrier task always exists). The parent orchestrator run is derived from the calling token — never accepted in the body. An untrusted/disabled/incompatible target, or one with no Ready platform runner, is refused and no child run is created.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      // Claude omits tools with a root union. Dispatch enforces the conditional key.
      properties: {
        operationKey: {
          type: "string",
          minLength: 1,
          maxLength: 256,
          description:
            "Required stable key for every task-backed effect; replay the same key/body after an uncertain response.",
        },
        target: {
          oneOf: [
            {
              type: "object",
              title: "AgentTarget",
              properties: {
                agentId: { type: "string", minLength: 1 },
              },
              required: ["agentId"],
              additionalProperties: false,
            },
            {
              type: "object",
              title: "FlowTarget",
              properties: {
                flowId: {
                  type: "string",
                  minLength: 1,
                  description:
                    "Use a Flow UUID or package:local ref from flow_list. A bare ID prefers this package and otherwise must be unique.",
                },
              },
              required: ["flowId"],
              additionalProperties: false,
            },
          ],
        },
        mode: { type: "string", enum: ["task", "run"] },
        prompt: { type: "string", minLength: 1 },
        title: { type: "string", minLength: 1 },
        workspace: {
          type: "string",
          enum: ["none", "repo_read", "worktree"],
        },
        workspaceMode: {
          type: "string",
          enum: ["own", "shared"],
        },
        persistent: {
          type: "boolean",
          description:
            "Spawn a PERSISTENT addressable swarm member that parks between turns instead of running to terminal (re-message it later with run_message by its addressableKey). Requires addressableKey.",
        },
        addressableKey: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          pattern: "^[A-Za-z0-9._-]+$",
          description:
            "Stable key, unique within this orchestrator tree, used to address a persistent child via run_message. Required when persistent is true.",
        },
        runnerOverride: { type: "string", minLength: 1 },
        assignmentWork: {
          type: "object",
          additionalProperties: false,
          description:
            "Exact native assignment work. Use a workspace-none agent with a required result contract or a reviewed company result-only Flow. The server resolves ownership and installed bindings.",
          required: ["selector", "expectedOutcome"],
          properties: {
            expectedOutcome: { type: "string", minLength: 1, maxLength: 4000 },
            selector: {
              type: "object",
              additionalProperties: false,
              required: [
                "schemaVersion",
                "assignmentId",
                "expectedRevision",
                "inputRevision",
                "contextRevision",
                "logicalWorkId",
                "workRevision",
              ],
              properties: {
                schemaVersion: { type: "integer", const: 1 },
                assignmentId: { type: "string", minLength: 1, maxLength: 128 },
                expectedRevision: {
                  type: "integer",
                  minimum: 1,
                  maximum: 2147483647,
                },
                inputRevision: {
                  type: "integer",
                  minimum: 1,
                  maximum: 2147483647,
                },
                contextRevision: {
                  type: "integer",
                  minimum: 0,
                  maximum: 2147483647,
                },
                logicalWorkId: {
                  type: "string",
                  minLength: 1,
                  maxLength: 128,
                  pattern: "^[A-Za-z0-9._:-]+$",
                },
                workRevision: {
                  type: "integer",
                  minimum: 1,
                  maximum: 2147483647,
                },
              },
            },
          },
        },
        resultProfile: {
          type: "string",
          minLength: 1,
          maxLength: 64,
          pattern: "^[A-Za-z0-9._-]+$",
          description:
            "AGENT targets only. Name of a result_profiles entry declared by the package that owns THIS orchestrator's pinned flow revision. The child must end its final turn with a ```json maister:output block matching that profile's schema; MAIster validates and stores it before the child becomes collectable, and run_collect returns it as result.value. Refused on a flow target (a flow declares its own result.export), with persistent:true, for an unknown name, or below engine 3.7.0. A missing or malformed required result FAILS the child.",
        },
      },
      required: ["target", "mode", "prompt"],
    },
  },
  run_plan: {
    description:
      "Emit a task-DAG of as-plan child tasks under the calling orchestrator. Requires operationKey; replay the exact whole plan/key after an uncertain response. Accepted source entries may have intentId, accepted:true and null runId/childRunId before actual binding. Each entry supplies EXACTLY ONE target — target.agentId (a catalog agent) or target.flowId (a governed multi-node process from the project's enabled+trusted flows) — plus a unique `key` and a `dependsOn` list of in-batch keys; a batch may mix both kinds and the DAG must be acyclic. For target.flowId, use the UUID or package:local ref from flow_list. `workspace` is agent-only and is refused on a flow entry, not ignored. Every task is created launch_mode='auto' and linked parent_of under the orchestrator's task; dependencies become success-gated `requires` relations. Source tasks (empty dependsOn) are launched right after the DAG commits: a refused source is reported on its result row as `launchError` (and as a system comment on the task) and is retried when a sibling child next settles; when EVERY source is refused the committed DAG is abandoned and the call fails with the refusal's code — re-plan. Downstream tasks auto-launch once their requires-dependencies all complete successfully. The orchestrator run is derived from the calling token — never accepted in the body. Returns { tasks: [{ key, taskId, childRunId?, launchError? }] } (childRunId only for launched sources, launchError only for refused ones).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        operationKey: {
          type: "string",
          minLength: 1,
          maxLength: 256,
          description:
            "Required stable operation key; reuse it with the same entire plan after an uncertain response.",
        },
        tasks: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              key: { type: "string", minLength: 1 },
              target: {
                oneOf: [
                  {
                    type: "object",
                    title: "AgentTarget",
                    properties: {
                      agentId: { type: "string", minLength: 1 },
                    },
                    required: ["agentId"],
                    additionalProperties: false,
                  },
                  {
                    type: "object",
                    title: "FlowTarget",
                    properties: {
                      flowId: {
                        type: "string",
                        minLength: 1,
                        description:
                          "Use a Flow UUID or package:local ref from flow_list. A bare ID prefers this package and otherwise must be unique.",
                      },
                    },
                    required: ["flowId"],
                    additionalProperties: false,
                  },
                ],
              },
              prompt: { type: "string", minLength: 1 },
              title: { type: "string", minLength: 1 },
              workspace: {
                type: "string",
                enum: ["none", "repo_read", "worktree"],
              },
              runnerOverride: { type: "string", minLength: 1 },
              resultProfile: {
                type: "string",
                minLength: 1,
                maxLength: 64,
                pattern: "^[A-Za-z0-9._-]+$",
                description:
                  "AGENT entries only. Same as run_delegate.resultProfile — the child publishes a validated public result under this named contract. Refused on a flow entry; a violating entry creates NO tasks.",
              },
              dependsOn: { type: "array", items: { type: "string" } },
            },
            required: ["key", "target", "prompt", "dependsOn"],
          },
        },
      },
      required: ["tasks", "operationKey"],
    },
  },
  product_artifact_publish: {
    description:
      "Publish a self-contained static HTML result for this Run. Use a stable intent key. To revise a result, supply both its result ID and the expected current revision. The server binds the active attempt. If sealed, use the exact reference.href in a descriptive Markdown link in your reply. If pending, repeat with identical input and intentKey.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["runId", "intentKey", "title", "html"],
      properties: {
        runId: { type: "string", format: "uuid" },
        intentKey: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          pattern: "^[A-Za-z0-9._-]+$",
        },
        title: { type: "string", minLength: 1, maxLength: 120 },
        html: { type: "string", minLength: 1, maxLength: 65536 },
        resultId: { type: "string", format: "uuid" },
        expectedRevisionId: { type: "string", format: "uuid" },
      },
    },
  },
  run_attachment_publish: {
    description:
      "Publish a declared Flow output from the current node or capture a file from the current Run workspace. Use run_attachment_sources for Git witnesses and run_attachment_status for the seal. Reuse the intent key after an uncertain response. Use the sealed attachmentId in Structured Ask.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["runId", "intentKey", "name", "source"],
      properties: {
        runId: { type: "string" },
        intentKey: { type: "string", minLength: 1, maxLength: 256 },
        name: { type: "string", minLength: 1, maxLength: 256 },
        source: {
          oneOf: [
            {
              type: "object",
              additionalProperties: false,
              required: ["kind", "name"],
              properties: {
                kind: { const: "named_output" },
                name: { type: "string", minLength: 1, maxLength: 256 },
              },
            },
            {
              type: "object",
              additionalProperties: false,
              required: ["kind", "workspaceId", "witness", "path", "side"],
              properties: {
                kind: { const: "workspace_capture" },
                workspaceId: { type: "string" },
                witness: { type: "string", pattern: "^[a-f0-9]{64}$" },
                path: { type: "string", minLength: 1, maxLength: 4096 },
                side: { enum: ["base", "index", "worktree"] },
              },
            },
          ],
        },
      },
    },
  },
  run_attachment_sources: {
    description:
      "Read the current publisher-owned workspace witnesses. Use sourceWitness for base and worktree bytes, and indexWitness for staged bytes.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["runId"],
      properties: { runId: { type: "string", minLength: 1, maxLength: 192 } },
    },
  },
  run_attachment_status: {
    description:
      "Read the pending or sealed attachment receipt for this turn's publication intent.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["runId", "intentKey"],
      properties: {
        runId: { type: "string", minLength: 1, maxLength: 192 },
        intentKey: {
          type: "string",
          minLength: 1,
          maxLength: 256,
          pattern: "^[A-Za-z0-9][A-Za-z0-9_.:-]*$",
        },
      },
    },
  },
  run_collect: {
    description:
      "Collect results, status, and produced artifacts from the orchestrator's delegated child runs. Pass exactly one of childRunId (one child) or all:true (every child). result.value is the validated public result — use it, not outputText (deprecated); resultStatus says why it is absent (pending|valid|absent|missing|stale|invalid|unavailable) and resultFailure carries the reason. Collect is idempotent and shows only your DIRECT children. Research flow children finish by themselves when they publish a result and change nothing; collect BEFORE run_cancel — a failure-terminal child reports unavailable. Operational agents (engine >=3.9.0) return operationalOutcome with reported/effective outcomes, counts, references, diagnostics, integrity and cleanup evidence. Partial/blocked/failed operations remain failure-terminal with resultStatus unavailable; operationalOutcome is diagnostic evidence, never a success substitute. Operational delegation cannot use persistent, shared writable workspace, or resultProfile. Native children also return assignmentWork with exact work, input and business revisions for rework. A project caller with only assignment scope must name the exact childRunId. Returns an array of { childRunId, status, settled, resultStatus, result, resultRevision, assignmentWork?, resultFailure, operationalOutcome, artifacts, diffRef?, outputText? }.",
    inputSchema: {
      type: "object",
      properties: {
        childRunId: { type: "string" },
        all: { type: "boolean" },
      },
    },
  },
  run_cancel: {
    description:
      "Cancel a delegated child run of the calling orchestrator: the child ends Abandoned (agent and flow children alike; a flow child's worktree is retained until GC), which frees its fan-out slot. The child must be a direct child of the bound orchestrator run. Returns { childRunId, status }.",
    inputSchema: {
      type: "object",
      properties: {
        childRunId: { type: "string" },
      },
      required: ["childRunId"],
    },
  },
  run_stop: {
    description:
      "Stop a run through the operator stop path. Returns the run's resulting status.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string", minLength: 1 },
        operationKey: { type: "string", minLength: 1, maxLength: 128 },
      },
      required: ["runId", "operationKey"],
    },
  },
  run_operator_message: {
    description:
      "Send an owner message to a scratch or persistent agent run. A Flow run returns the rework controls needed instead.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string", minLength: 1 },
        message: { type: "string", minLength: 1, maxLength: 60_000 },
        operationKey: { type: "string", minLength: 1, maxLength: 128 },
      },
      required: ["runId", "message", "operationKey"],
    },
  },
};

export const RUN_MANAGEMENT_TOOL_SPECS: Record<string, ToolSpec> = {
  run_message: {
    description:
      "Send a follow-up to a child agent. For native assignment work, the exact originating professional must specify childRunId, mode 'steer', and requestKey. The finite child needs an active turn on a steering-capable session. It never queues a successor on refusal. Reuse the same key and prompt to inspect an uncertain outcome. For a persistent child in the caller's tree, use exactly one of addressableKey or childRunId. The default 'queue' mode waits for its next turn, and 'steer' queues if the running turn cannot accept it. Input is saved before dispatch. Different input under the same key is refused. Flow children require their own continuation. Returns { childRunId, messageId, status, messageState, delivery }.",
    inputSchema: {
      type: "object",
      properties: {
        addressableKey: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          pattern: "^[A-Za-z0-9._-]+$",
        },
        childRunId: { type: "string" },
        prompt: { type: "string", minLength: 1, maxLength: 1000000 },
        requestKey: { type: "string", minLength: 1, maxLength: 128 },
        mode: { type: "string", enum: ["steer", "queue"] },
      },
      required: ["prompt"],
    },
  },
  run_promote: {
    description:
      "Promote (merge) a reviewed delegated child of the calling orchestrator — its branch is merged into its target and the child becomes Done. The child must be a direct child of the bound orchestrator run and currently in Review. A merge conflict returns CONFLICT and leaves the child in Review for a human to resolve (never auto-resolved). Returns { childRunId, status, commit? }.",
    inputSchema: {
      type: "object",
      properties: {
        childRunId: { type: "string" },
      },
      required: ["childRunId"],
    },
  },
  run_rework: {
    description:
      "Request rework from an exact direct child. Native result-only work uses the work and result revisions from run_collect. For an interrupted first read-only company attempt, set assignmentWork.mode to recover_interrupted and supply the original objective as prompt. Recovery requires the platform's causal crash receipt and physical retirement, keeps the original input and consumes the remaining budget. Retry the same requestKey with identical input to read the same continuation. Legacy project rework resumes a direct agent child in Review. Returns { childRunId, status }.",
    inputSchema: {
      type: "object",
      properties: {
        childRunId: { type: "string" },
        prompt: { type: "string", minLength: 1, maxLength: 1_000_000 },
        assignmentWork: {
          type: "object",
          additionalProperties: false,
          properties: {
            schemaVersion: { type: "integer", const: 1 },
            expectedRevision: { type: "integer", minimum: 1 },
            workRevision: { type: "integer", minimum: 1 },
            inputRevision: { type: "integer", minimum: 1 },
            resultRevision: { type: "integer", minimum: 1 },
            mode: { type: "string", const: "recover_interrupted" },
            requestKey: { type: "string", pattern: "^[A-Za-z0-9._:-]{8,128}$" },
          },
          required: [
            "schemaVersion",
            "expectedRevision",
            "workRevision",
            "inputRevision",
            "resultRevision",
            "requestKey",
          ],
        },
      },
      required: ["childRunId", "prompt"],
    },
  },
  specialist_assignment_work_decide: {
    description:
      "Accept or reject a collected direct child result using its exact assignment, work, input and result revisions. Requires current acceptance authority. The decision is retained and the assignment stays open for separate review.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        assignmentId: { type: "string", minLength: 1, maxLength: 128 },
        workId: { type: "string", minLength: 1, maxLength: 128 },
        decision: { type: "string", enum: ["accept", "reject"] },
        expectedRevision: { type: "integer", minimum: 1, maximum: 2147483647 },
        workRevision: { type: "integer", minimum: 1, maximum: 2147483647 },
        inputRevision: { type: "integer", minimum: 1, maximum: 2147483647 },
        resultRevision: { type: "integer", minimum: 1, maximum: 2147483647 },
        reason: { type: "string", minLength: 1, maxLength: 2000 },
        idempotencyKey: { type: "string", pattern: "^[A-Za-z0-9._:-]{8,128}$" },
      },
      required: [
        "assignmentId",
        "workId",
        "decision",
        "expectedRevision",
        "workRevision",
        "inputRevision",
        "resultRevision",
        "reason",
        "idempotencyKey",
      ],
    },
  },
  run_sync: {
    description:
      "Sync a Review run's branch onto its promotion target (rebase by default, or merge), force-with-lease pushing when the branch is published. On conflict with agent=true (the default) an AI resolver session is launched; with agent=false the conflicted state is aborted. Returns { runId, attemptId, outcome, behind, pushed } where outcome is noop | synced | conflict | agent_launched | already_in_target. The already_in_target outcome skips the push.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string", minLength: 1 },
        strategy: { type: "string", enum: ["rebase", "merge"] },
        agent: { type: "boolean" },
        push: { type: "boolean" },
        runnerId: { type: "string" },
        operationKey: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description:
            "Idempotency key for this effect (sent as the Idempotency-Key header). Required when acting as the librarian: reuse the SAME key when retrying the same effect, and a new key for a new effect.",
        },
      },
      required: ["runId"],
    },
  },
  run_reopen: {
    description:
      "Reopen a Done run whose PR is still open or has conflicts — flips it back to Review, re-arming review and auto-promotion exclusion and reviving a garbage-collected worktree if needed. Re-promotion in pull_request mode reuses the same provider PR. Returns { runId, status }.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string", minLength: 1 },
        operationKey: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description:
            "Idempotency key for this effect (sent as the Idempotency-Key header). Required when acting as the librarian: reuse the SAME key when retrying the same effect, and a new key for a new effect.",
        },
      },
      required: ["runId"],
    },
  },
  run_recover: {
    description:
      "Recover a Crashed run. An agent node (ai_coding, judge or orchestrator) re-enters the flow graph at the crashed node and continues that node's own prior ACP session; a session-less node (cli, check, guard, human, form) is re-dispatched only when the flow declares it retry_safe. Terminal evidence the crashed turn already produced is applied before any new prompt, so recovering never pays for a turn that already finished. Returns { ok, state, runStatus } — state 'resumed'|'redispatched' means the run continues (runStatus is the committed status: usually Running, or WaitingOnChildren when a coordinator was handed back to its child-wait gate), 'queued' means the concurrency cap was full and the scheduler will resume it. Refusals are terminal, not retryable: 'discard-only' and 'unresumable' mean this run cannot continue, so call run_discard instead; 'conflict' means the run was not Crashed or another recover won the race. The three 409 refusals are distinguishable on details.reason (discard_only, recover_cas_lost, workspace_removed). Only 'transient' (503) is worth retrying.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string", minLength: 1 },
        operationKey: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description:
            "Idempotency key for this effect (sent as the Idempotency-Key header). Required when acting as the librarian: reuse the SAME key when retrying the same effect, and a new key for a new effect.",
        },
      },
      required: ["runId"],
    },
  },
  run_discard: {
    description:
      "Discard a finished or unrecoverable run — ends it Abandoned and frees its worktree, archiving the branch first so no work is lost. Use after run_recover refuses with 'discard-only' or 'unresumable', to close the attempt out instead of leaving a Crashed run holding a worktree. You do NOT need this to launch the task again — a Crashed run is already launchable. Refused while the run is live or claimed by a human. Returns { ok, runId, operation, runStatus, workspaceRemoved, idempotent, preservationOutcome, archivedBranch }.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string", minLength: 1 },
      },
      required: ["runId"],
    },
  },
  readiness_get: {
    description: "Get the readiness status of a run",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
      },
      required: ["runId"],
    },
  },
  gate_report: {
    description:
      "Report an external gate result. For a project service token repeat the same operationKey and body to recover the original artifact, even after Run settlement.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        gateId: { type: "string" },
        operationKey: { type: "string", pattern: "^[A-Za-z0-9._:-]{8,128}$" },
        status: { type: "string", enum: ["passed", "failed"] },
        externalRunUrl: { type: "string" },
        commitSha: { type: "string" },
        summary: { type: "string" },
        payload: { type: "object" },
      },
      required: ["runId", "gateId", "status"],
    },
  },
};
