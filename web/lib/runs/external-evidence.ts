import "server-only";

import type { NextResponse } from "next/server";
import type { Db } from "@/lib/execution-host/db";

import pino from "pino";

import {
  screenedTextPreview,
  type WorkspacePreviewReason,
} from "../../../runtime/workspace-change-preview";

import { sharedRunById } from "@/lib/agent-conversations/shared-run";
import { assertCompanyRunReadAccessInTransaction } from "@/lib/agents/company-run-read-access";
import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { authorizeRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { lockCurrentNativeKnowledgeToken } from "@/lib/brain/knowledge-token-lock";
import { getDb } from "@/lib/db/client";
import { runs } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { lockProjectRepositoryReadGrant } from "@/lib/project-action-authority";
import { admitCompanyHitlRun } from "./personal-hitl-reader";
import { handleExt } from "@/lib/tokens/ext-handler";
import { runProjectResolver } from "@/lib/tokens/run-project";

export type EvidenceScope = "runs:artifacts:read" | "runs:changes:read";

const log = pino({
  name: "external-run-evidence",
  level: process.env.LOG_LEVEL ?? "info",
});

const evidenceStatus: Record<string, number> = {
  source_access_revoked: 403,
  run_unavailable: 404,
  resource_unavailable: 404,
  runtime_object_missing: 404,
  runtime_object_deleted: 410,
  unsupported_representation: 415,
  runtime_object_integrity_mismatch: 422,
  workspace_released: 410,
  changed_file_deleted: 410,
  stale_source: 409,
  artifact_revision_unsealed: 409,
  stale_workspace_generation: 409,
  invalid_request: 400,
  change_inventory_too_large: 409,
};

export function evidenceUnavailable(
  reason:
    | WorkspacePreviewReason
    | "artifact_revision_unsealed"
    | "runtime_object_deleted"
    | "runtime_object_missing"
    | "runtime_object_integrity_mismatch",
): never {
  throw new MaisterError(
    reason === "stale_source" || reason === "artifact_revision_unsealed"
      ? "CONFLICT"
      : reason === "invalid_request"
        ? "CONFIG"
        : "PRECONDITION",
    "The selected run evidence is unavailable",
    { details: { reason } },
  );
}

export function evidenceBody(bytes: Uint8Array, sourceTruncated = false) {
  return screenedTextPreview(bytes, sourceTruncated, evidenceUnavailable);
}

type EvidenceReader = Readonly<{
  db: Db;
  run: typeof runs.$inferSelect;
  tokenId: string;
  authorizeWindow: () => Promise<void>;
}>;

/** Use the original credential and current source grants at both ends of a buffered read. */
export async function handleExternalEvidence(
  req: Request,
  input: { runId: string; scope: EvidenceScope; endpoint: string },
  work: (reader: EvidenceReader) => Promise<unknown>,
): Promise<NextResponse> {
  const { runId, scope, endpoint } = input;
  const db = getDb();
  const response = await handleExt(
    req,
    {
      db,
      scopeLabel: scope,
      requireScope: true,
      method: "GET",
      endpoint,
      resolveProjectId: runProjectResolver(runId),
      ...(scope === "runs:artifacts:read" ? {
        allowGlobalActorWithoutProject: true,
        admitProjectlessResource: admitCompanyHitlRun(runId),
      } : {}),
    },
    async ({ actor, projectId }) => {
      try {
        const { tokenId, ownerUserId } = actor;

        if (
          actor.tokenKind !== "user" ||
          actor.projectId !== null ||
          actor.companyId ||
          actor.boundRunId !== null ||
          ownerUserId === null
        )
          throw new MaisterError(
            "UNAUTHORIZED",
            "Run evidence requires an exact global personal grant",
          );

        const authorize = () =>
          db.transaction(async (tx) => {
            await authorizeRunKnowledgeDisclosure(
              tx,
              { kind: "token", tokenId },
              runId,
            );
            const [run] = await tx
              .select()
              .from(runs)
              .where(sharedRunById(runId))
              .for("share");

            if (
              !run ||
              run.projectId !== (projectId || null) ||
              run.runKind === "librarian" ||
              run.runKind === "space_librarian" ||
              (run.localPackageId !== null &&
                run.createdByUserId !== ownerUserId)
            )
              evidenceUnavailable("resource_unavailable");

            const credential = await lockCurrentNativeKnowledgeToken(
              tx,
              tokenId,
            );

            if (
              credential.token_kind !== "user" ||
              credential.company_id !== null ||
              credential.bound_run_id !== null ||
              credential.project_id !== null ||
              credential.owner_user_id !== ownerUserId ||
              !credential.scopes?.includes(scope)
            )
              throw new MaisterError(
                "UNAUTHORIZED",
                "Run evidence grant is no longer available",
              );

            if (projectId) {
              if (!(await lockProjectRepositoryReadGrant(tx, projectId, ownerUserId)))
                evidenceUnavailable("resource_unavailable");
            } else if (scope === "runs:artifacts:read" && run.companyId) {
              await assertCompanyRunReadAccessInTransaction(tx, ownerUserId, runId);
            } else {
              evidenceUnavailable("resource_unavailable");
            }
            return run;
          });
        const run = await authorize();
        const authorizeWindow = async (): Promise<void> => {
          const current = await authorize();
          if (current.runKind !== run.runKind || current.companyId !== run.companyId ||
              current.localPackageId !== run.localPackageId || current.createdByUserId !== run.createdByUserId)
            evidenceUnavailable("resource_unavailable");
        };
        const payload = await work({ db, run, tokenId, authorizeWindow });

        await authorizeWindow();
        log.debug({ runId, scope }, "External run evidence authorized");

        return privateJson(payload);
      } catch (error) {
        if (isMaisterError(error)) {
          const reason = error.details?.reason;

          if (
            typeof reason === "string" &&
            Object.hasOwn(evidenceStatus, reason)
          )
            return privateJson(
              {
                code: error.code,
                message: "The selected run evidence is unavailable",
                details: { reason },
              },
              evidenceStatus[reason],
            );
          if (error.code === "EXECUTOR_UNAVAILABLE")
            return privateJson(
              {
                code: error.code,
                message: "The execution host is unavailable",
                details: { reason: "host_unavailable" },
              },
              503,
            );
        }

        return privateErrorResponse(error, endpoint);
      }
    },
  );

  response.headers.set("Cache-Control", "private, no-store");
  response.headers.set("Vary", "Authorization");

  return response;
}
