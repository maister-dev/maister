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
  "gating_cycle_detected",
  "dependency_graph_too_large",
  "evidence_missing_or_stale",
  "review_basis_stale",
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

export interface SpaceInitiativeSummary {
  initiativeId: string;
  spaceId: string;
  keySeq: number;
  title: string;
  coverageKind: "deliverable_only" | "release_coupled";
  status:
    | "active"
    | "held"
    | "ready_for_review"
    | "returned"
    | "accepted"
    | "retired";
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
