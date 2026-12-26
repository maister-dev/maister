import "server-only";

import type { CapabilityAgent } from "@/lib/config.schema";
import type { MaisterErrorCode } from "@/lib/errors";
import type { TaskClarificationContext } from "@/lib/tasks/clarifications";
import type { AssignmentObjectiveInput } from "@/lib/specialist-assignments/types";
import type { RawNodeOutputPayload } from "@/lib/flows/graph/cli-output-path";
import type { CheckpointStopReason } from "@/lib/execution-host/checkpoint-interruption";

export type TemplateValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | TemplateValue[]
  | { [k: string]: TemplateValue };

export type FlowContext = {
  task: {
    id: string;
    title: string;
    prompt: string;
    effectivePrompt: string;
    clarifications: TaskClarificationContext[];
    attemptNumber: number;
  };
  run: {
    id: string;
    attemptNumber: number;
    projectSlug: string;
  };
  executor: {
    id: string;
    agent: CapabilityAgent;
    model: string;
  };
  steps: Record<
    string,
    {
      output: string;
      vars: Record<string, unknown>;
      exitCode?: number;
    }
  >;
  env: Record<string, string>;
  // M12 (T3.4): artifact namespace keyed by artifactDefId. Current-wins
  // resolution: when multiple rows exist for the same id, the one with
  // validity='current' is preferred. Always present (default {}).
  artifacts: Record<
    string,
    {
      kind: string;
      uri?: string;
      validity: string;
      nodeId?: string;
      // ADR-120 (P2): the resolved + capped artifact BODY, set only for ids the
      // runner resolved for injection (via `{{ artifacts.<id>.content }}` or
      // `inline:true`). Absent otherwise — a bare `{{ artifacts.X.content }}` for
      // an unresolved id is a strict CONFIG (undefined template var). The value is
      // the FINAL injected text (json already pretty-printed, body already capped),
      // so renderStrict substitutes it literally — never re-rendered.
      content?: string;
      contentTruncated?: boolean;
    }
  >;
  // Reserved for the consensus runtime (web/lib/flows/graph/consensus/runtime.ts):
  // the verifier and synthesizer prompts are static templates whose dynamic
  // parts — draft excerpt, debate ledger, agreed material, the rendered node
  // prompt — arrive here as values, so agent-authored text is inserted by
  // renderStrict and never re-parsed as a template. Set only for those two
  // agent steps; author-facing prompts never see it.
  consensus?: Record<string, string>;
};

/** Company graph input is an assignment; it never impersonates a repository Task. */
export type CompanyFlowContext = Omit<FlowContext, "task" | "run"> & {
  assignment: AssignmentObjectiveInput & {
    id: string;
    inputRevision: number;
    inputSha256: string;
  };
  run: {
    id: string;
    owner: { kind: "company"; companyId: string };
  };
};

export type ExecutionFlowContext = FlowContext | CompanyFlowContext;

export type StepResult = {
  ok: boolean;
  stdout: string;
  stderr?: string;
  vars: Record<string, unknown>;
  originalOutput?: RawNodeOutputPayload;
  sealedArtifacts?: readonly Readonly<{
    id: string;
    objectId: string;
    sha256: string;
    sizeBytes: number;
  }>[];
  exitCode?: number;
  errorCode?: MaisterErrorCode;
  errorReason?: import("../../../runtime/acp-context-failure").AcpContextFailureReason;
  durationMs?: number;
  acpSessionId?: string;
  needsInput?: boolean;
  // ADR-166 E-EH-11: this driver's assignment was superseded (a command came
  // back `assignment_fenced`) — the caller MUST yield without writing run,
  // ledger, HITL, or scratch state.
  fenced?: boolean;
  // Positive host evidence of why the turn paused; never a timeout inference.
  reason?: "host_pressured" | CheckpointStopReason;
};

export type RunContext = {
  runtimeRoot: string;
  projectSlug: string;
  runId: string;
  worktreePath: string;
};
