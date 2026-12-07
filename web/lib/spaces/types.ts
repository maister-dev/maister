import type { DialogueAttachmentSummary } from "@/lib/attachments/dialogue-attachments";
import type { InjectedMemoryBlock } from "@/lib/brain/injected-memory-read";
import type { KnowledgeAccessRestriction } from "@/lib/company/types";

export const SPACE_ROLES = ["owner", "contributor", "reader"] as const;
export type SpaceRole = (typeof SPACE_ROLES)[number];

export const SPACE_STATUSES = ["active", "retired"] as const;
export type SpaceStatus = (typeof SPACE_STATUSES)[number];

export const SPACE_PROJECT_STATUSES = ["active", "withdrawn"] as const;
export type SpaceProjectStatus = (typeof SPACE_PROJECT_STATUSES)[number];

export const SPACE_REFERENCE_KINDS = [
  "knowledge",
  "artifact",
  "discussion",
  "task",
  "external",
] as const;
export type SpaceReferenceKind = (typeof SPACE_REFERENCE_KINDS)[number];

export const SPACE_IDEMPOTENCY_SCOPES = [
  "space",
  "discussion",
  "proposal",
  "initiative",
  "review",
  "release_set",
  "release_step",
  "relation",
] as const;
export type SpaceIdempotencyScope = (typeof SPACE_IDEMPOTENCY_SCOPES)[number];

export const SPACE_OVERVIEW_GROUP_BY = ["initiative", "project"] as const;
export type SpaceOverviewGroupBy = (typeof SPACE_OVERVIEW_GROUP_BY)[number];

export const SPACE_MAX_ACTIVE_PROJECTS = 50;
export const SPACE_MAX_MEMBERS_DTO = 200;
export const SPACE_MAX_REFERENCES_DTO = 100;

export const SPACE_REFUSAL_REASONS = [
  "space_retired",
  "space_owner_frozen",
  "last_owner_required",
  "space_slug_taken",
  "space_project_limit_exceeded",
  "space_project_already_member",
  "space_project_not_member",
  "project_withdrawn",
  "stale_revision",
  "scope_generation_mismatch",
  "audience_changed",
  "idempotency_payload_mismatch",
  "turn_active",
  "turn_in_progress",
  "stale_scope",
  "source_access_revoked",
  "space_librarian_disabled",
  "space_librarian_daily_cap",
  "proposal_revision_stale",
  "task_publication_required",
  "gating_cycle_detected",
  "dependency_graph_too_large",
  "relation_already_owned",
  "evidence_missing_or_stale",
  "review_basis_stale",
  "incomplete_qualification",
  "no_safe_release_order",
  "target_cell_failed",
  "overlapping_release_in_flight",
  "missing_target_observer",
  "effect_outcome_unknown",
  "lease_fenced",
  "release_ref_mismatch",
  "release_target_disabled",
  "invalid_cursor",
] as const;

export type SpaceRefusalReason = (typeof SPACE_REFUSAL_REASONS)[number];

export interface SpaceProjectSummary {
  projectId: string;
  slug: string;
  name: string;
  status: SpaceProjectStatus;
  roleLabel: string | null;
  addedInGeneration: number;
}

export interface SpaceMemberSummary {
  userId: string;
  displayName: string;
  role: SpaceRole;
  active: boolean;
}

export interface SpaceReferenceSummary {
  referenceId: string;
  refKind: SpaceReferenceKind;
  projectId: string | null;
  targetId: string;
  targetRevision: number | null;
  available: boolean;
  createdAt: string;
}

export interface SpaceDetail {
  id: string;
  slug: string;
  name: string;
  description: string;
  ambientCompanyKnowledgeEnabled: boolean;
  status: SpaceStatus;
  scopeGeneration: number;
  revision: number;
  ownerFrozen: boolean;
  retiredAt: string | null;
  projects: SpaceProjectSummary[];
  members: SpaceMemberSummary[];
  references: SpaceReferenceSummary[];
  canEdit: boolean;
  canManageMembers: boolean;
}

export interface SpaceListPage {
  items: SpaceDetail[];
  nextCursor: string | null;
}

export const SPACE_INITIATIVE_STATUSES = [
  "active",
  "held",
  "ready_for_review",
  "returned",
  "accepted",
  "retired",
] as const;

export interface SpaceInitiativeSummary {
  initiativeId: string;
  spaceId: string;
  keySeq: number;
  title: string;
  coverageKind: "deliverable_only" | "release_coupled";
  status: (typeof SPACE_INITIATIVE_STATUSES)[number];
  currentAgreementRevision: number;
  currentReviewGeneration: number;
}

export interface SpaceOverviewResponse {
  spaceId: string;
  groupBy: SpaceOverviewGroupBy;
  scopeGeneration: number;
  pendingDecisionCount: number;
  initiatives: SpaceInitiativeSummary[];
  standaloneProjects: SpaceProjectSummary[];
  nextCursor: string | null;
}

export interface SpaceOkResult {
  ok: true;
}

export const SPACE_DISCUSSION_SCOPE_KINDS = [
  "unbound",
  "project",
  "space",
] as const;
export type SpaceDiscussionScopeKind =
  (typeof SPACE_DISCUSSION_SCOPE_KINDS)[number];

export const SPACE_DISCUSSION_TARGET_SCOPE_KINDS = [
  "project",
  "space",
] as const;
export type SpaceDiscussionTargetScopeKind =
  (typeof SPACE_DISCUSSION_TARGET_SCOPE_KINDS)[number];

export const SPACE_DISCUSSION_STATUSES = ["open", "closed"] as const;
export type SpaceDiscussionStatus = (typeof SPACE_DISCUSSION_STATUSES)[number];

export const SPACE_DISCUSSION_MESSAGE_ROLES = [
  "user",
  "assistant",
  "system",
] as const;
export type SpaceDiscussionMessageRole =
  (typeof SPACE_DISCUSSION_MESSAGE_ROLES)[number];

export const SPACE_DISCUSSION_TURN_STATUSES = [
  "queued",
  "running",
  "completed",
  "failed",
  "cancelled",
  "timed_out",
  "stale_scope",
] as const;
export type SpaceDiscussionTurnStatus =
  (typeof SPACE_DISCUSSION_TURN_STATUSES)[number];

export const SPACE_DISCUSSION_SOURCE_KINDS = [
  "board",
  "repo_file",
  "brain",
  "company_knowledge",
  "artifact",
  "discussion",
  "reference",
] as const;
export type SpaceDiscussionSourceKind =
  (typeof SPACE_DISCUSSION_SOURCE_KINDS)[number];

export const SPACE_DISCUSSION_EVENT_TYPES = [
  "discussion.changed",
  "discussion.reset",
] as const;
export type SpaceDiscussionEventType =
  (typeof SPACE_DISCUSSION_EVENT_TYPES)[number];

export const SPACE_DISCUSSION_CHANGE_KINDS = [
  "message_created",
  "turn_started",
  "turn_settled",
  "proposal_updated",
  "initiative_confirmed",
  "scope_updated",
  "access_revoked",
] as const;
export type SpaceDiscussionChangeKind =
  (typeof SPACE_DISCUSSION_CHANGE_KINDS)[number];

export const SPACE_DISCUSSION_RESET_REASONS = [
  "resume_unavailable",
  "access_changed",
  "cursor_expired",
  "scope_resync",
  "context_reset",
] as const;
export type SpaceDiscussionResetReason =
  (typeof SPACE_DISCUSSION_RESET_REASONS)[number];

export const SPACE_DISCUSSION_TURN_ACTIONS = ["retry", "cancel"] as const;
export type SpaceDiscussionTurnAction =
  (typeof SPACE_DISCUSSION_TURN_ACTIONS)[number];

export const SPACE_MAX_ACTIVE_DISCUSSIONS = 50;
export const SPACE_DISCUSSION_USER_BODY_MAX = 20_000;
export const SPACE_DISCUSSION_ASSISTANT_BODY_MAX = 60_000;
export const SPACE_DISCUSSION_MAX_REFS = 20;
export const SPACE_DISCUSSION_MAX_CITATIONS = 40;
export const SPACE_LIBRARIAN_MAX_CONCURRENT_TURNS_PER_USER = 3;
export const SPACE_LIBRARIAN_TURN_MAX_MINUTES = 10;
export const SPACE_LIBRARIAN_CONTEXT_MAX_CHARS = 60_000;
export const SPACE_LIBRARIAN_DAILY_TURNS_PER_USER = 200;
export const SPACE_LIBRARIAN_EVENT_RETENTION_DAYS = 90;

export interface SpaceDiscussionVisibilityRef {
  sourceKind: SpaceDiscussionSourceKind;
  projectId: string | null;
  sourceId: string;
  sourceRevision: string | null;
  restrictionClass?: string;
  knowledgeRestrictions?: readonly KnowledgeAccessRestriction[] | null;
}

export interface SpaceDiscussionSummary {
  id: string;
  scopeKind: SpaceDiscussionScopeKind;
  spaceId: string | null;
  projectId: string | null;
  title: string;
  status: SpaceDiscussionStatus;
  scopeGeneration: number;
  contextEpoch: number;
  lastEventSeq: string;
  archived: boolean;
  readThroughSeq: string;
}

export interface SpaceDiscussionPage {
  items: SpaceDiscussionSummary[];
  nextCursor: string | null;
}

export interface SpaceDiscussionTurnDTO {
  turnId: string;
  discussionId: string;
  attemptSeq: number;
  retriedFromTurnId: string | null;
  status: SpaceDiscussionTurnStatus;
  scopeGeneration: number;
  contextEpoch: number;
  errorReason: string | null;
  createdAt: string;
}

export interface SpaceDiscussionCitation {
  sourceKind: SpaceDiscussionSourceKind;
  projectId: string | null;
  sourceId: string;
  sourceRevision: string | null;
  available: boolean;
}

export interface SpaceDiscussionMessageDTO {
  id: string;
  discussionId: string;
  seq: string;
  role: SpaceDiscussionMessageRole;
  authorUserId: string | null;
  turnId: string | null;
  scopeGeneration: number;
  contextEpoch: number;
  body: string;
  restricted: boolean;
  citations: SpaceDiscussionCitation[];
  attachments?: DialogueAttachmentSummary[];
  injectedMemory?: InjectedMemoryBlock | null;
  createdAt: string;
  structuredAsk?: import("./structured-ask-contract").SpaceQuestion & {
    canAnswer: boolean;
    answer: (import("./structured-ask-contract").SpaceQuestionAnswer & {
      lookupLabels?: Record<string, Record<string, string>>;
    }) | null;
  };
  askResponseToId?: string;
}

export interface SpaceDiscussionMessagePage {
  items: SpaceDiscussionMessageDTO[];
  streamWatermarkSeq: string;
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
}

export interface SpaceDiscussionDetail {
  discussion: SpaceDiscussionSummary;
  activeTurn: SpaceDiscussionTurnDTO | null;
  currentProposalId: string | null;
  currentProposalRevision: number | null;
  canSend: boolean;
  canBind: boolean;
}

export interface SpaceDiscussionCreateResult extends SpaceDiscussionDetail {
  message: SpaceDiscussionMessageDTO | null;
  turn: SpaceDiscussionTurnDTO | null;
}

export interface SpaceDiscussionViewerStateDTO {
  discussionId: string;
  archived: boolean;
  readThroughSeq: string;
  revision: number;
}

export interface SpaceDiscussionBindPreviewDTO {
  previewToken: string;
  oldScopeGeneration: number;
  targetScopeKind: SpaceDiscussionTargetScopeKind;
  targetScopeId: string;
  targetAudienceGeneration: number;
  watermarkSeq: string;
  newlyAdmittedUserCount: number;
  restrictedMessageCount: number;
  expiresAt: string;
}

export interface SpaceDiscussionBindReceiptDTO {
  discussionId: string;
  newScopeKind: SpaceDiscussionTargetScopeKind;
  newScopeId: string;
  newScopeGeneration: number;
  restrictedMessageCount: number;
}

export interface SpaceDiscussionTurnResult {
  message: SpaceDiscussionMessageDTO;
  turn: SpaceDiscussionTurnDTO | null;
}

export interface SpaceDiscussionChangedFrame {
  type: "discussion.changed";
  id: string;
  discussionId: string;
  spaceId: string | null;
  changeKind: SpaceDiscussionChangeKind;
  entityId: string | null;
  scopeGeneration: number;
  contextEpoch: number;
  occurredAt: string;
}

export interface SpaceDiscussionResetFrame {
  type: "discussion.reset";
  id: string;
  discussionId: string;
  spaceId: string | null;
  reason: SpaceDiscussionResetReason;
  scopeGeneration: number;
  contextEpoch: number;
  occurredAt: string;
}

export interface SpaceDiscussionHeartbeatFrame {
  type: "discussion.heartbeat";
  occurredAt: string;
}

export type SpaceDiscussionStreamFrame =
  | SpaceDiscussionChangedFrame
  | SpaceDiscussionResetFrame
  | SpaceDiscussionHeartbeatFrame;
