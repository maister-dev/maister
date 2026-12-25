import "server-only";

import type { SqlTransaction } from "@/lib/db/sql-types";
import type { InstallationAgentScope } from "./installation-access-types";

import {
  installationAuthorityDenied,
  installationProjectAccess,
  requireInstallationRunAuthority,
  retainInstallationRunAuthority,
  type InstallationRunAuthority,
} from "./installation-run-authority";
import {
  assertCurrentInstallationSources,
  installationRunSourceCapture,
} from "./installation-source-capture";

import { authorizeSourceRestrictions } from "@/lib/brain/knowledge-restrictions";
import { lockCurrentNativeKnowledgeToken } from "@/lib/brain/knowledge-token-lock";

export {
  installationProjectAccess,
  requireInstallationRunAuthority,
  retainInstallationRunAuthority,
  type InstallationRunAuthority,
};

export async function requireInstallationCredential(
  tx: SqlTransaction,
  tokenId: string,
  scope: InstallationAgentScope,
) {
  const token = await lockCurrentNativeKnowledgeToken(tx, tokenId);

  if (
    token.project_id !== null ||
    !token.company_id ||
    !token.company_run_id ||
    token.token_kind !== "agent" ||
    token.installation_run_id !== token.company_run_id ||
    token.knowledge_node_attempt_id !== null ||
    !Array.isArray(token.scopes) ||
    !token.scopes.includes(scope)
  )
    throw installationAuthorityDenied();
  const context = await requireInstallationRunAuthority(
    tx,
    token.company_run_id,
  );

  if (
    !context ||
    context.companyId !== token.company_id ||
    context.agentId !== token.agent_id ||
    !context.scopes.includes(scope)
  )
    throw installationAuthorityDenied();

  // The native credential lock already serializes disclosure on this Run.
  // Recheck its prior inputs before any adapter can read a new resource.
  await assertCurrentInstallationSources(tx, context);
  const capture = await installationRunSourceCapture(tx, context.runId);

  await authorizeSourceRestrictions(
    tx,
    { kind: "execution", runId: context.runId, nodeAttemptId: null },
    capture.restrictions,
  );

  return context;
}
