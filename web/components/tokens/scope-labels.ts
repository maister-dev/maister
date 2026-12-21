import {
  LIBRARIAN_ONLY_TOKEN_SCOPES,
  TOKEN_SCOPE_ALL,
  TOKEN_SCOPE_VALUES,
  type LibrarianOnlyTokenScope,
  type TokenScope,
} from "@/types/token-scopes";

// ADR-145 D10/D12: the four attempt-bound evaluator judge scopes are minted
// ONLY on a judge attempt's ephemeral agent token (EVALUATION_JUDGE_TOKEN_SCOPES
// in the server-only lib/agents/tokens.ts — mirrored here because that module
// cannot be imported from a client component). They are machine-only and are
// excluded from the user token picker.
const JUDGE_TOKEN_SCOPES = [
  "evaluations:context:read",
  "evaluations:evidence:read",
  "evaluations:objective:read",
  "evaluations:result:submit",
] as const satisfies readonly TokenScope[];

type JudgeTokenScope = (typeof JUDGE_TOKEN_SCOPES)[number];

export type UserTokenScope = Exclude<
  TokenScope,
  | JudgeTokenScope
  | LibrarianOnlyTokenScope
  | "agent_memory:read"
  | "decisions:review"
  | "agent_memory:propose"
>;

// ADR-186: the librarian's personal surfaces admit only a librarian turn token,
// so a person granting them to a personal token would grant nothing.
const MACHINE_ONLY_TOKEN_SCOPES: readonly TokenScope[] = [
  ...JUDGE_TOKEN_SCOPES,
  ...LIBRARIAN_ONLY_TOKEN_SCOPES,
  "agent_memory:read",
  "decisions:review",
  "agent_memory:propose",
];

export const USER_TOKEN_SCOPE_VALUES: readonly UserTokenScope[] =
  TOKEN_SCOPE_VALUES.filter(
    (scope): scope is UserTokenScope =>
      !MACHINE_ONLY_TOKEN_SCOPES.includes(scope),
  );

export interface TokenScopeLabels {
  scopeAll: string;
  scopeTasksCreate: string;
  scopeTasksRead: string;
  scopeTasksUpdate: string;
  scopeTasksComplete: string;
  scopeRunsLaunch: string;
  scopeRunsRead: string;
  scopeRunsChangesRead: string;
  scopeRunsArtifactsRead: string;
  scopeRunsMediaRead: string;
  scopeReadinessRead: string;
  scopeGatesReport: string;
  scopeHitlRead: string;
  scopeHitlLookupRepo: string;
  scopeHitlRequest: string;
  scopeHitlRespond: string;
  scopeHitlInboxRead: string;
  scopeDecisionsRead: string;
  scopeNotificationsSubscriptions: string;
  scopeHitlRespondHuman: string;
  scopeHitlAttachmentsUpload: string;
  scopeCommentsRead: string;
  scopeCommentsCreate: string;
  scopeTasksTriage: string;
  scopeRelationsRead: string;
  scopeRelationsCreate: string;
  scopeRelationsDelete: string;
  scopeFlowsRead: string;
  scopeRunnersRead: string;
  scopeAgentsTrigger: string;
  scopeRunsDelegate: string;
  scopeRunsCollect: string;
  scopeRunsCancel: string;
  scopeRunsPromote: string;
  scopeRunsSync: string;
  scopeRunsRecover: string;
  scopeWaitsSignal: string;
  scopeKnowledgeRead: string;
  scopeKnowledgePropose: string;
  scopeKnowledgeReview: string;
  scopeKnowledgeConfirm: string;
  scopeKnowledgeManage: string;
  scopeAssignmentsRead: string;
  scopeAssignmentsSubmit: string;
  scopeAssignmentsUpdate: string;
  scopeAssignmentsAccept: string;
  scopeAssignmentsAnswer: string;
  scopeAssignmentsRecover: string;
  scopeAssignmentsCancel: string;
  scopeSpecialistsRead: string;
  scopeTargetsRead: string;
  scopeTargetsLogs: string;
  scopeTargetsRestart: string;
  scopeTargetsRecover: string;
  scopeAgentsRead: string;
  scopeAgentsConfigure: string;
  scopeAgentsLaunch: string;
  scopeSchedulesManage: string;
  scopeSchedulesTrigger: string;
  scopeNotificationsEvents: string;
  scopeScratchRead: string;
  scopeScratchStart: string;
  scopeScratchMessage: string;
  scopeScratchControl: string;
  scopeScratchShare: string;
  scopeSpacesRead: string;
  scopeSpacesManage: string;
  scopeSpacesMembers: string;
  scopeSpacesProjects: string;
  scopeSpacesRelations: string;
  scopeSpacesDiscuss: string;
  scopeInitiativesRead: string;
  scopeInitiativesPropose: string;
  scopeInitiativesConfirm: string;
  scopeInitiativesEvidence: string;
  scopeInitiativesReview: string;
  scopeSchedulesRead: string;
  scopeSpacesReleaseObserve: string;
  scopeMemoryRead: string;
  scopeMemoryWrite: string;
  scopeAgentMemoryWrite: string;
  scopeProjectsRead: string;
  scopeWorkRead: string;
  scopeActivityRead: string;
  scopeRunsMessage: string;
}

// Exhaustive over the USER-facing scope vocabulary so adding a user scope
// without a label is a compile-time error.
export function userTokenScopeLabel(
  labels: TokenScopeLabels,
  scope: UserTokenScope,
): string {
  switch (scope) {
    case "*":
      return labels.scopeAll;
    case "tasks:create":
      return labels.scopeTasksCreate;
    case "tasks:read":
      return labels.scopeTasksRead;
    case "tasks:update":
      return labels.scopeTasksUpdate;
    case "tasks:complete":
      return labels.scopeTasksComplete;
    case "runs:launch":
      return labels.scopeRunsLaunch;
    case "runs:read":
      return labels.scopeRunsRead;
    case "runs:changes:read":
      return labels.scopeRunsChangesRead;
    case "runs:artifacts:read":
      return labels.scopeRunsArtifactsRead;
    case "runs:media:read":
      return labels.scopeRunsMediaRead;
    case "readiness:read":
      return labels.scopeReadinessRead;
    case "gates:report":
      return labels.scopeGatesReport;
    case "hitl:read":
      return labels.scopeHitlRead;
    case "hitl:lookup:repo":
      return labels.scopeHitlLookupRepo;
    case "hitl:request":
      return labels.scopeHitlRequest;
    case "hitl:respond":
      return labels.scopeHitlRespond;
    case "hitl:inbox:read":
      return labels.scopeHitlInboxRead;
    case "decisions:read":
      return labels.scopeDecisionsRead;
    case "notifications:subscriptions":
      return labels.scopeNotificationsSubscriptions;
    case "hitl:respond:human":
      return labels.scopeHitlRespondHuman;
    case "hitl:attachments:upload":
      return labels.scopeHitlAttachmentsUpload;
    case "comments:read":
      return labels.scopeCommentsRead;
    case "comments:create":
      return labels.scopeCommentsCreate;
    case "tasks:triage":
      return labels.scopeTasksTriage;
    case "relations:read":
      return labels.scopeRelationsRead;
    case "relations:create":
      return labels.scopeRelationsCreate;
    case "relations:delete":
      return labels.scopeRelationsDelete;
    case "flows:read":
      return labels.scopeFlowsRead;
    case "runners:read":
      return labels.scopeRunnersRead;
    case "agents:trigger":
      return labels.scopeAgentsTrigger;
    case "runs:delegate":
      return labels.scopeRunsDelegate;
    case "runs:collect":
      return labels.scopeRunsCollect;
    case "runs:cancel":
      return labels.scopeRunsCancel;
    case "runs:promote":
      return labels.scopeRunsPromote;
    case "runs:sync":
      return labels.scopeRunsSync;
    case "runs:recover":
      return labels.scopeRunsRecover;
    case "waits:signal":
      return labels.scopeWaitsSignal;
    case "assignments:read":
      return labels.scopeAssignmentsRead;
    case "assignments:submit":
      return labels.scopeAssignmentsSubmit;
    case "assignments:update":
      return labels.scopeAssignmentsUpdate;
    case "assignments:accept":
      return labels.scopeAssignmentsAccept;
    case "assignments:answer":
      return labels.scopeAssignmentsAnswer;
    case "assignments:recover":
      return labels.scopeAssignmentsRecover;
    case "assignments:cancel":
      return labels.scopeAssignmentsCancel;
    case "specialists:read":
      return labels.scopeSpecialistsRead;
    case "targets:read":
      return labels.scopeTargetsRead;
    case "targets:logs":
      return labels.scopeTargetsLogs;
    case "targets:restart":
      return labels.scopeTargetsRestart;
    case "targets:recover":
      return labels.scopeTargetsRecover;
    case "agents:read":
      return labels.scopeAgentsRead;
    case "agents:configure":
      return labels.scopeAgentsConfigure;
    case "agents:launch":
      return labels.scopeAgentsLaunch;
    case "schedules:manage":
      return labels.scopeSchedulesManage;
    case "schedules:trigger":
      return labels.scopeSchedulesTrigger;
    case "notifications:events":
      return labels.scopeNotificationsEvents;
    case "scratch:read":
      return labels.scopeScratchRead;
    case "scratch:start":
      return labels.scopeScratchStart;
    case "scratch:message":
      return labels.scopeScratchMessage;
    case "scratch:control":
      return labels.scopeScratchControl;
    case "scratch:share":
      return labels.scopeScratchShare;
    case "spaces:read":
      return labels.scopeSpacesRead;
    case "spaces:manage":
      return labels.scopeSpacesManage;
    case "spaces:members":
      return labels.scopeSpacesMembers;
    case "spaces:projects":
      return labels.scopeSpacesProjects;
    case "spaces:relations":
      return labels.scopeSpacesRelations;
    case "spaces:discuss":
      return labels.scopeSpacesDiscuss;
    case "initiatives:read":
      return labels.scopeInitiativesRead;
    case "initiatives:propose":
      return labels.scopeInitiativesPropose;
    case "initiatives:confirm":
      return labels.scopeInitiativesConfirm;
    case "initiatives:evidence":
      return labels.scopeInitiativesEvidence;
    case "initiatives:review":
      return labels.scopeInitiativesReview;
    case "schedules:read":
      return labels.scopeSchedulesRead;
    case "spaces:release:observe":
      return labels.scopeSpacesReleaseObserve;
    case "knowledge:read":
      return labels.scopeKnowledgeRead;
    case "knowledge:propose":
      return labels.scopeKnowledgePropose;
    case "knowledge:review":
      return labels.scopeKnowledgeReview;
    case "knowledge:confirm":
      return labels.scopeKnowledgeConfirm;
    case "knowledge:manage":
      return labels.scopeKnowledgeManage;
    case "memory:read":
      return labels.scopeMemoryRead;
    case "memory:write":
      return labels.scopeMemoryWrite;
    case "agent_memory:write":
      return labels.scopeAgentMemoryWrite;
    case "projects:read":
      return labels.scopeProjectsRead;
    case "work:read":
      return labels.scopeWorkRead;
    case "activity:read":
      return labels.scopeActivityRead;
    case "runs:message":
      return labels.scopeRunsMessage;
  }
}

const USER_TOKEN_SCOPE_SET: ReadonlySet<string> = new Set(
  USER_TOKEN_SCOPE_VALUES,
);

export function formatTokenScopeLabel(
  labels: TokenScopeLabels,
  scope: string,
): string {
  if (USER_TOKEN_SCOPE_SET.has(scope)) {
    return userTokenScopeLabel(labels, scope as UserTokenScope);
  }

  return scope;
}

// `tasks:read` -> `scopeLabels.tasksRead`, `agent_memory:write` ->
// `scopeLabels.agentMemoryWrite`.
export function scopeLabelKey(scope: string): string {
  if (scope === TOKEN_SCOPE_ALL) return "scopeLabels.all";

  const camel = scope
    .split(":")
    .flatMap((part) => part.split("_"))
    .map((part, i) =>
      i === 0 || !part ? part : part[0].toUpperCase() + part.slice(1),
    )
    .join("");

  return `scopeLabels.${camel}`;
}

export function toLocalInputValue(value: Date | string | null): string {
  if (value === null) return "";

  const date = typeof value === "string" ? new Date(value) : value;

  if (Number.isNaN(date.getTime())) return "";

  const pad = (n: number): string => String(n).padStart(2, "0");

  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}`
  );
}
