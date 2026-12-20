import type { ScopeGroupId } from "@/components/tokens/scope-picker";
import type { TokenScopeLabels } from "@/components/tokens/scope-labels";
import type { TokenAuditEntry } from "@/lib/tokens/audit-list";
import type { TokenListItem } from "@/lib/tokens/list";
import type { ReactElement, ReactNode } from "react";

import { PlusIcon } from "@heroicons/react/24/outline";
import { getTranslations } from "next-intl/server";

import { Button } from "@/components/ui/button";
import { LocalTime } from "@/components/ui/local-time";
import { StatusChip } from "@/components/ui/status-chip";
import { formatTokenScopeLabel } from "@/components/tokens/scope-labels";
import {
  TokenAuditTable,
  type TokenAuditLabels,
} from "@/components/board/panels/token-audit-table";
import {
  CreateTokenModal,
  EditTokenModal,
  RevokeTokenButton,
} from "@/components/board/token-actions";
import { isManagedTokenRow } from "@/lib/tokens/managed-row";

export {
  TokenSecretReveal,
  type TokenSecretRevealProps,
} from "@/components/board/token-actions";

export type TokenStatus = "active" | "revoked" | "expired";

export function tokenDisplayStatus(item: TokenListItem): TokenStatus {
  if (item.revokedAt != null) return "revoked";

  if (item.expiresAt != null && item.expiresAt.getTime() < Date.now()) {
    return "expired";
  }

  return "active";
}

export interface TokenLabels extends TokenScopeLabels {
  title: string;
  empty: string;
  adminOnly: string;
  create: string;
  createTitle: string;
  nameLabel: string;
  namePlaceholder: string;
  expiresLabel: string;
  kindLabel: string;
  kindProject: string;
  kindUser: string;
  scopesLabel: string;
  cancel: string;
  done?: string;
  confirm: string;
  secretTitle: string;
  secretWarning: string;
  copy: string;
  copied: string;
  copyError?: string;
  revoke: string;
  revokeTitle?: string;
  revokeConfirm: string;
  revokeBody?: string;
  edit: string;
  editTitle: string;
  editSaved: string;
  save: string;
  scopesRequired: string;
  scopeSearchPlaceholder?: string;
  scopeNoMatches?: string;
  scopeExactOnly?: string;
  scopeHighPrivilege?: string;
  scopeGroups?: Readonly<Record<ScopeGroupId, string>>;
  colName: string;
  colKind: string;
  colScopes: string;
  colPrefix: string;
  colStatus: string;
  colCreated: string;
  colLastUsed: string;
  colExpires: string;
  statusActive: string;
  statusRevoked: string;
  statusExpired: string;
  errorGeneric: string;
}

function statusLabel(labels: TokenLabels, status: TokenStatus): string {
  if (status === "revoked") return labels.statusRevoked;
  if (status === "expired") return labels.statusExpired;

  return labels.statusActive;
}

function statusChipTone(status: TokenStatus): "good" | "danger" | "muted" {
  if (status === "active") return "good";
  if (status === "revoked") return "danger";

  return "muted";
}

function tokenKindLabel(labels: TokenLabels, token: TokenListItem): string {
  return token.kind === "user" ? labels.kindUser : labels.kindProject;
}

function scopesLabel(labels: TokenLabels, scopes: string[]): string {
  return scopes.map((scope) => formatTokenScopeLabel(labels, scope)).join(", ");
}

export interface TokensTableProps {
  labels: TokenLabels;
  tokens: TokenListItem[];
  isAdmin: boolean;
  createSlot?: ReactNode;
  renderRevoke?: (token: TokenListItem) => ReactNode;
}

export function TokensTable({
  labels,
  tokens,
  isAdmin,
  createSlot,
  renderRevoke,
}: TokensTableProps): ReactElement {
  const create =
    createSlot ??
    (isAdmin ? (
      <Button size="sm" type="button" variant="primary">
        <PlusIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
        {labels.create}
      </Button>
    ) : null);

  return (
    <section>
      <div className="mb-4 flex flex-wrap items-baseline justify-between gap-4">
        <h2 className="m-0 font-sans text-base font-bold tracking-[-0.01em] text-ink">
          {labels.title}
        </h2>
        {isAdmin ? create : null}
      </div>

      {!isAdmin ? (
        <p className="rounded-xl border border-dashed border-line bg-paper px-4 py-6 text-center font-mono text-[12px] text-mute">
          {labels.adminOnly}
        </p>
      ) : tokens.length === 0 ? (
        <p className="rounded-xl border border-dashed border-line bg-paper px-4 py-6 text-center font-mono text-[12px] text-mute">
          {labels.empty}
        </p>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-line bg-paper">
          <table className="w-full min-w-[920px] border-collapse">
            <thead>
              <tr className="border-b border-line text-left font-mono text-[9.5px] font-semibold uppercase tracking-[0.12em] text-mute">
                <th className="px-4 py-3">{labels.colName}</th>
                <th className="px-4 py-3">{labels.colKind}</th>
                <th className="px-4 py-3">{labels.colScopes}</th>
                <th className="px-4 py-3">{labels.colPrefix}</th>
                <th className="px-4 py-3">{labels.colStatus}</th>
                <th className="px-4 py-3">{labels.colCreated}</th>
                <th className="px-4 py-3">{labels.colLastUsed}</th>
                <th className="px-4 py-3">{labels.colExpires}</th>
                <th className="px-4 py-3" />
              </tr>
            </thead>
            <tbody>
              {tokens.map((token) => {
                const status = tokenDisplayStatus(token);

                return (
                  <tr
                    key={token.id}
                    className="border-b border-line-soft last:border-b-0 font-mono text-[11px] text-ink-2"
                  >
                    <td className="px-4 py-3 font-semibold text-ink">
                      {token.name}
                    </td>
                    <td className="px-4 py-3">
                      <span className="font-semibold text-ink-2">
                        {tokenKindLabel(labels, token)}
                      </span>
                      {token.kind === "user" && token.ownerLabel ? (
                        <span className="mt-1 block max-w-[180px] truncate text-[10px] text-mute">
                          {token.ownerLabel}
                        </span>
                      ) : null}
                    </td>
                    <td className="max-w-[260px] px-4 py-3 text-mute">
                      {scopesLabel(labels, token.scopes)}
                    </td>
                    <td className="px-4 py-3 text-mute">{token.prefix}</td>
                    <td className="px-4 py-3">
                      <StatusChip tone={statusChipTone(status)}>
                        {statusLabel(labels, status)}
                      </StatusChip>
                    </td>
                    <td className="px-4 py-3 tabular-nums text-mute">
                      <LocalTime iso={token.createdAt} />
                    </td>
                    <td className="px-4 py-3 tabular-nums text-mute">
                      <LocalTime iso={token.lastUsedAt} />
                    </td>
                    <td className="px-4 py-3 tabular-nums text-mute">
                      <LocalTime iso={token.expiresAt} />
                    </td>
                    <td className="px-4 py-3 text-right">
                      {isAdmin && status === "active"
                        ? (renderRevoke?.(token) ?? (
                            <Button
                              aria-label={labels.revoke}
                              size="sm"
                              type="button"
                              variant="secondary"
                            >
                              {labels.revoke}
                            </Button>
                          ))
                        : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export interface IntegrationsPanelProps {
  tokens: TokenListItem[];
  slug: string;
  isAdmin: boolean;
  audit?: {
    rows: TokenAuditEntry[];
    total: number;
    page: number;
    pageSize: number;
    filters: { tokenId?: string; result?: "ok" | "error" };
    tokenOptions: Array<{ id: string; name: string }>;
  } | null;
}

export async function IntegrationsPanel({
  tokens,
  slug,
  isAdmin,
  audit,
}: IntegrationsPanelProps): Promise<ReactElement> {
  const t = await getTranslations("tokens");

  const labels: TokenLabels = {
    title: t("title"),
    empty: t("empty"),
    adminOnly: t("adminOnly"),
    create: t("create"),
    createTitle: t("createTitle"),
    nameLabel: t("nameLabel"),
    namePlaceholder: t("namePlaceholder"),
    expiresLabel: t("expiresLabel"),
    kindLabel: t("kindLabel"),
    kindProject: t("kindProject"),
    kindUser: t("kindUser"),
    scopesLabel: t("scopesLabel"),
    cancel: t("cancel"),
    done: t("done"),
    confirm: t("confirm"),
    secretTitle: t("secretTitle"),
    secretWarning: t("secretWarning"),
    copy: t("copy"),
    copied: t("copied"),
    copyError: t("copyError"),
    revoke: t("revoke"),
    revokeTitle: t("revokeTitle"),
    revokeConfirm: t("revokeConfirm"),
    // RAW: `RevokeTokenButton` interpolates `{name}` per token row.
    revokeBody: t.raw("revokeBody"),
    edit: t("edit"),
    editTitle: t("editTitle"),
    editSaved: t("editSaved"),
    save: t("save"),
    scopesRequired: t("scopesRequired"),
    scopeSearchPlaceholder: t("scopePicker.searchPlaceholder"),
    scopeNoMatches: t("scopePicker.noMatches"),
    scopeExactOnly: t("scopePicker.exactOnly"),
    scopeHighPrivilege: t("scopePicker.highPrivilege"),
    scopeGroups: {
      broad: t("scopeGroups.broad"),
      tasks: t("scopeGroups.tasks"),
      runs: t("scopeGroups.runs"),
      decisions: t("scopeGroups.decisions"),
      agents: t("scopeGroups.agents"),
      scratch: t("scopeGroups.scratch"),
      spaces: t("scopeGroups.spaces"),
      knowledge: t("scopeGroups.knowledge"),
    },
    colName: t("colName"),
    colKind: t("colKind"),
    colScopes: t("colScopes"),
    colPrefix: t("colPrefix"),
    colStatus: t("colStatus"),
    colCreated: t("colCreated"),
    colLastUsed: t("colLastUsed"),
    colExpires: t("colExpires"),
    statusActive: t("statusActive"),
    statusRevoked: t("statusRevoked"),
    statusExpired: t("statusExpired"),
    scopeAll: t("scopeAll"),
    scopeTasksCreate: t("scopeTasksCreate"),
    scopeTasksRead: t("scopeTasksRead"),
    scopeTasksUpdate: t("scopeTasksUpdate"),
    scopeTasksComplete: t("scopeTasksComplete"),
    scopeRunsLaunch: t("scopeRunsLaunch"),
    scopeRunsRead: t("scopeRunsRead"),
    scopeRunsChangesRead: t("scopeRunsChangesRead"),
    scopeRunsArtifactsRead: t("scopeRunsArtifactsRead"),
    scopeRunsMediaRead: t("scopeRunsMediaRead"),
    scopeReadinessRead: t("scopeReadinessRead"),
    scopeGatesReport: t("scopeGatesReport"),
    scopeHitlRead: t("scopeHitlRead"),
    scopeHitlLookupRepo: t("scopeHitlLookupRepo"),
    scopeHitlRequest: t("scopeHitlRequest"),
    scopeHitlRespond: t("scopeHitlRespond"),
    scopeHitlInboxRead: t("scopeHitlInboxRead"),
    scopeDecisionsRead: t("scopeDecisionsRead"),
    scopeNotificationsSubscriptions: t("scopeNotificationsSubscriptions"),
    scopeHitlRespondHuman: t("scopeHitlRespondHuman"),
    scopeHitlAttachmentsUpload: t("scopeHitlAttachmentsUpload"),
    scopeCommentsRead: t("scopeCommentsRead"),
    scopeCommentsCreate: t("scopeCommentsCreate"),
    scopeTasksTriage: t("scopeTasksTriage"),
    scopeRelationsRead: t("scopeRelationsRead"),
    scopeRelationsCreate: t("scopeRelationsCreate"),
    scopeRelationsDelete: t("scopeRelationsDelete"),
    scopeFlowsRead: t("scopeFlowsRead"),
    scopeRunnersRead: t("scopeRunnersRead"),
    scopeAgentsTrigger: t("scopeAgentsTrigger"),
    scopeRunsDelegate: t("scopeRunsDelegate"),
    scopeRunsCollect: t("scopeRunsCollect"),
    scopeRunsCancel: t("scopeRunsCancel"),
    scopeRunsPromote: t("scopeRunsPromote"),
    scopeRunsSync: t("scopeRunsSync"),
    scopeRunsRecover: t("scopeRunsRecover"),
    scopeWaitsSignal: t("scopeWaitsSignal"),
    scopeKnowledgeRead: t("scopeKnowledgeRead"),
    scopeKnowledgePropose: t("scopeKnowledgePropose"),
    scopeKnowledgeReview: t("scopeKnowledgeReview"),
    scopeKnowledgeConfirm: t("scopeKnowledgeConfirm"),
    scopeKnowledgeManage: t("scopeKnowledgeManage"),
    scopeAssignmentsRead: t("scopeAssignmentsRead"),
    scopeAssignmentsSubmit: t("scopeAssignmentsSubmit"),
    scopeAssignmentsUpdate: t("scopeAssignmentsUpdate"),
    scopeAssignmentsAccept: t("scopeAssignmentsAccept"),
    scopeAssignmentsAnswer: t("scopeAssignmentsAnswer"),
    scopeAssignmentsRecover: t("scopeAssignmentsRecover"),
    scopeTargetsRead: t("scopeTargetsRead"),
    scopeTargetsLogs: t("scopeTargetsLogs"),
    scopeTargetsRestart: t("scopeTargetsRestart"),
    scopeTargetsRecover: t("scopeTargetsRecover"),
    scopeAgentsRead: t("scopeAgentsRead"),
    scopeAgentsConfigure: t("scopeAgentsConfigure"),
    scopeAgentsLaunch: t("scopeAgentsLaunch"),
    scopeSchedulesManage: t("scopeSchedulesManage"),
    scopeSchedulesTrigger: t("scopeSchedulesTrigger"),
    scopeNotificationsEvents: t("scopeNotificationsEvents"),
    scopeScratchRead: t("scopeScratchRead"),
    scopeScratchStart: t("scopeScratchStart"),
    scopeScratchMessage: t("scopeScratchMessage"),
    scopeScratchControl: t("scopeScratchControl"),
    scopeScratchShare: t("scopeScratchShare"),
    scopeSpacesRead: t("scopeSpacesRead"),
    scopeSpacesManage: t("scopeSpacesManage"),
    scopeSpacesMembers: t("scopeSpacesMembers"),
    scopeSpacesProjects: t("scopeSpacesProjects"),
    scopeSpacesRelations: t("scopeSpacesRelations"),
    scopeSpacesDiscuss: t("scopeSpacesDiscuss"),
    scopeInitiativesRead: t("scopeInitiativesRead"),
    scopeInitiativesPropose: t("scopeInitiativesPropose"),
    scopeInitiativesConfirm: t("scopeInitiativesConfirm"),
    scopeInitiativesEvidence: t("scopeInitiativesEvidence"),
    scopeInitiativesReview: t("scopeInitiativesReview"),
    scopeSchedulesRead: t("scopeSchedulesRead"),
    scopeSpacesReleaseObserve: t("scopeSpacesReleaseObserve"),
    scopeAssignmentsCancel: t("scopeAssignmentsCancel"),
    scopeSpecialistsRead: t("scopeSpecialistsRead"),
    scopeMemoryRead: t("scopeMemoryRead"),
    scopeMemoryWrite: t("scopeMemoryWrite"),
    scopeAgentMemoryWrite: t("scopeAgentMemoryWrite"),
    scopeProjectsRead: t("scopeProjectsRead"),
    scopeWorkRead: t("scopeWorkRead"),
    scopeActivityRead: t("scopeActivityRead"),
    scopeRunsMessage: t("scopeRunsMessage"),
    errorGeneric: t("errorGeneric"),
  };

  const auditLabels: TokenAuditLabels = {
    title: t("audit.title"),
    description: t("audit.description"),
    empty: t("audit.empty"),
    colWhen: t("audit.colWhen"),
    colToken: t("audit.colToken"),
    colMethod: t("audit.colMethod"),
    colEndpoint: t("audit.colEndpoint"),
    colScope: t("audit.colScope"),
    colResult: t("audit.colResult"),
    colStatus: t("audit.colStatus"),
    filterToken: t("audit.filterToken"),
    filterResult: t("audit.filterResult"),
    filterAny: t("audit.filterAny"),
    resultOk: t("audit.resultOk"),
    resultError: t("audit.resultError"),
    unavailableToken: t("audit.unavailableToken"),
    pagePrev: t("audit.pagePrev"),
    pageNext: t("audit.pageNext"),
    // RAW: `NumberedPagination` interpolates `{page}` itself.
    pageLabel: t.raw("audit.pageLabel"),
    paginationLabel: t("audit.paginationLabel"),
  };

  return (
    <>
      <TokensTable
        createSlot={
          isAdmin ? <CreateTokenModal labels={labels} slug={slug} /> : null
        }
        isAdmin={isAdmin}
        labels={labels}
        renderRevoke={(token) => (
          <span className="inline-flex items-center justify-end gap-1.5">
            {isManagedTokenRow(token) ? (
              <EditTokenModal labels={labels} slug={slug} token={token} />
            ) : null}
            <RevokeTokenButton
              labels={labels}
              slug={slug}
              tokenId={token.id}
              tokenName={token.name}
            />
          </span>
        )}
        tokens={tokens}
      />
      {isAdmin && audit ? (
        <TokenAuditTable
          filters={audit.filters}
          labels={auditLabels}
          page={audit.page}
          pageSize={audit.pageSize}
          rows={audit.rows}
          slug={slug}
          tokenOptions={audit.tokenOptions}
          total={audit.total}
        />
      ) : null}
    </>
  );
}
