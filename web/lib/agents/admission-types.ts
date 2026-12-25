import "server-only";

import type { SQL } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { RunnerResolution } from "@/lib/acp-runners/resolve";
import type { compileOperationalPlacementDemand } from "@/lib/agents/operational-remote-launch";
import type { assertAgentRetryClaim } from "@/lib/agents/retry-ownership";
import type { loadCronLaunchEvidence } from "@/lib/agents/scheduled-request-store";
import type { StoredIsolationCapture } from "@/lib/db/isolation-storage-types";
import type { ExecutionHost, runs } from "@/lib/db/schema";
import type { ExecutionHostTransport } from "@/lib/execution-host";
import type { DraftSource } from "@/lib/execution-host/consensus-draft-workspace";
import type { executionDataPlaneModeForHost } from "@/lib/execution-host/data-plane-capabilities";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { prepareInteractiveProjectPlacement } from "@/lib/execution-host/project-placement";
import type { captureAddressedAgentPackages } from "@/lib/execution-host/workspace-input-capture";
import type { readAddressedSharedRoot } from "@/lib/execution-host/workspace-preparation";
import type {
  StandaloneAgentIsolationOwner,
  preflightStandaloneAgentIsolation,
} from "@/lib/execution-isolation/standalone-agent-admission";
import type { ConsensusDraftAdmission } from "@/lib/flows/graph/consensus/admission";
import type { NativeDelegationInput } from "@/lib/orchestrator/native-input-types";
import type { ExecutionPolicy } from "@/lib/runs/execution-policy";
import type { AcceptedTaskAgentLaunchExecution } from "@/lib/tasks/launch-agent-execution";
import type { TaskLaunchPlacementPolicy } from "@/lib/tasks/launch-schema";
import type { TaskQualificationLaunchSnapshot } from "@/lib/tasks/qualification-types";
import type { AgentEventClaim } from "./event-claims";
import type { LaunchAgentRunInput, LoadedAgentContext } from "./launch-types";
import type { preflightOperationalIsolation } from "./operational-isolation";
import type { consensusDraftPayload } from "./prompt-builder";
import type { ScheduledAgentRequestSnapshot } from "./scheduled-request";

export type AdmissionLaunchInput = LaunchAgentRunInput &
  Readonly<{
    acceptedExecution?: AcceptedTaskAgentLaunchExecution;
    consensusAdmission?: ConsensusDraftAdmission;
    consensusDispatchDb?: ExecutionDb | NodePgDatabase;
  }>;

export type AdmissionTaskAdmission = Readonly<{
  snapshot: unknown;
  apply: (tx: ExecutionDb) => Promise<unknown>;
}>;

export type AdmissionSpecialistAssignment = NonNullable<
  LaunchAgentRunInput["specialistAssignment"]
>;

export type AgentRetryIntent = Awaited<
  ReturnType<typeof assertAgentRetryClaim>
>;

export type AdmissionReplacement = Extract<
  AgentRetryIntent["recipe"],
  { version: 2 }
>["replacement"];

export type AdmissionReplacementEvent =
  | NonNullable<AdmissionReplacement>["event"]
  | NonNullable<AdmissionReplacement>["comment"];

export type AgentAdmissionIsolation = Readonly<{
  acceptedIsolation: StoredIsolationCapture | null | undefined;
  operationalIsolation: Awaited<ReturnType<typeof preflightOperationalIsolation>>;
  standaloneOwner: StandaloneAgentIsolationOwner | null;
  standaloneSettings: Awaited<ReturnType<typeof preflightStandaloneAgentIsolation>> | null;
  standaloneCronAdmission: Parameters<typeof loadCronLaunchEvidence>[1] | null;
  protectedLaunch: boolean;
  hostObservation: Readonly<{ refreshDirectRunners?: false }>;
}>;

export type AdmissionPreflightContext = Readonly<{
  input: AdmissionLaunchInput;
  launchInput: AdmissionLaunchInput;
  acceptedExecution?: AcceptedTaskAgentLaunchExecution;
  ctx: LoadedAgentContext;
  nativeInput: NativeDelegationInput | null;
  retryIntent: AgentRetryIntent | null;
  replacement: AdmissionReplacement | undefined;
  replacementEvent: AdmissionReplacementEvent | undefined;
  specialistAssignment: AdmissionSpecialistAssignment | undefined;
  eventClaim: AgentEventClaim | null;
  scheduledRequestSnapshot: ScheduledAgentRequestSnapshot | null;
  cronEvidence: Awaited<ReturnType<typeof loadCronLaunchEvidence>> | null;
  participant: ReturnType<typeof consensusDraftPayload> | null;
  draftIdentity: {
    projectId: string;
    parentRunId: string;
    rootRunId: string;
    taskId: string | null;
    nodeId: string;
    participantId: string;
    nodeAttemptId: string;
  } | null;
  draftSource: DraftSource | null;
  isShared: boolean;
  sharedRoot: Awaited<ReturnType<typeof readAddressedSharedRoot>> | null;
  placementPolicy: TaskLaunchPlacementPolicy | null;
  resolution: RunnerResolution;
  taskAdmission: AdmissionTaskAdmission | null;
  runId: string;
  workspace: "none" | "repo_read" | "worktree";
  isolation: AgentAdmissionIsolation;
  runnerIds: string[];
  previewConfig: Record<string, unknown>;
  workspaceDemand:
    | ReturnType<typeof compileOperationalPlacementDemand>
    | { agentId: string; readOnlyCheckout: boolean };
  inheritedPlacement: boolean;
  interactivePlacement: Awaited<
    ReturnType<typeof prepareInteractiveProjectPlacement>
  > | null;
  hostPreparesWorkspace: boolean;
  chainDepth: number;
  placementHost: ExecutionHost;
  executionDataPlaneMode: ReturnType<typeof executionDataPlaneModeForHost>;
  placementTransport: ExecutionHostTransport;
  taskQualificationSnapshot: TaskQualificationLaunchSnapshot | null;
  verifyQualificationSourceInTx?: (tx: ExecutionDb) => Promise<void>;
}>;

export type WorkspaceInputFiles = Awaited<
  ReturnType<typeof captureAddressedAgentPackages>
>["files"];

export type AddressedSkills = Awaited<
  ReturnType<typeof captureAddressedAgentPackages>
>["skills"];

export type WorktreeAllocationResult = Readonly<{
  worktreePath: string | null;
  branch: string | null;
  baseCommit: string | null;
  resolvedBranchBase: string | null;
  reuseSharedTree: boolean;
  allocatedWorktree: boolean;
  workspaceInputs: WorkspaceInputFiles;
  addressedInputs?: {
    files: WorkspaceInputFiles;
    skills: AddressedSkills;
  };
}>;

export type BuiltAdmittedRun = Readonly<{
  executionPolicy: ExecutionPolicy;
  agentConfig: Record<string, unknown> | null;
  runRow: Omit<
    typeof runs.$inferInsert,
    | "projectAgentProfile"
    | "agentScheduleId"
    | "knowledgeAccess"
    | "launchedAt"
    | "activitySortAt"
    | "agentActivitySnapshot"
    | "flowRevision"
  > & {
    launchedAt: SQL;
    activitySortAt: SQL;
    agentActivitySnapshot: NonNullable<
      (typeof runs.$inferInsert)["agentActivitySnapshot"]
    >;
    flowRevision: string;
  };
}>;
