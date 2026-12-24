import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { TrustedSetupTarget } from "./types";
import type { DependencyClaim } from "./claims";

import { and, eq } from "drizzle-orm";

import { liveDependencyClaim, requireCurrentDependency } from "./claims";
import { reconcileDependencyCatalog } from "./catalog";
import { requireParentPackageTrust } from "./member-trust";
import { withSetupAuthority } from "./setup";

import {
  capabilityImports,
  flows,
  flowRevisions,
  packageInstalls,
  projectDependencyAttempts,
  projectHostOperations,
  projects,
  projectPackageAttachments,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { readProjectFlowSetupOwner } from "@/lib/execution-host/project-setup-owner";
import { runRevisionSetup } from "@/lib/flows";
import { runCapabilityRevisionSetup } from "@/lib/capabilities/import";
import { settleTrustedPackageSetup } from "@/lib/packages/attach";
import { readRunnerIsolationSettings } from "@/lib/acp-runners/isolation-settings";
import { reserveProtectedDependencySetup } from "@/lib/execution-host/project-setup-authority";
import {
  mayReplaceUnstartedSetup,
  protectedSetupUnavailable,
  readOwnedSetupRecord,
} from "@/lib/execution-host/project-setup-isolation";

function changed(): never {
  throw new MaisterError(
    "CONFLICT",
    "The trusted dependency revision changed.",
    { details: { reason: "stale_generation" } },
  );
}

async function protectedCapabilitySetupPending(
  tx: Db,
  claim: DependencyClaim,
  memberId: string,
): Promise<boolean> {
  const operationId = claim.checkpoint.hostSetupOperationId;
  if (operationId) {
    const [operation] = await tx.select().from(projectHostOperations)
      .where(eq(projectHostOperations.id, operationId));
    if (
      !operation ||
      operation.projectId !== claim.projectId ||
      readOwnedSetupRecord(operation).setup.memberId !== memberId ||
      operation.isolationCaptureVersion !== 1
    )
      protectedSetupUnavailable();
    if (operation.state !== "failed" && operation.state !== "cancelled")
      return operation.state !== "succeeded";
    if (!claim.retryOfAttemptId || claim.checkpoint.hostSetupAttemptId === claim.id ||
        !(await mayReplaceUnstartedSetup(tx, operation)))
      protectedSetupUnavailable();
  }
  const settings = await readRunnerIsolationSettings({ projectId: claim.projectId, runnerIds: [] }, tx);
  if (settings.admissionState === "prepare" && !operationId) return false;

  const [member] = await tx.select({ setup: capabilityImports.setupStatus })
    .from(capabilityImports).where(eq(capabilityImports.id, memberId));
  if (member?.setup === "not_required") return false;

  const [project] = await tx.select({ hostId: projects.defaultExecutionHostId })
    .from(projects).where(eq(projects.id, claim.projectId));
  if (!project?.hostId) protectedSetupUnavailable();
  const hostSetupOperationId = await reserveProtectedDependencySetup(
    tx, claim.projectId, project.hostId, memberId, claim.actorUserId,
  );
  const [retained] = await tx.update(projectDependencyAttempts)
    .set({ checkpoint: { ...claim.checkpoint, hostSetupOperationId, hostSetupAttemptId: claim.id } })
    .where(liveDependencyClaim(claim))
    .returning({ id: projectDependencyAttempts.id });
  if (!retained) changed();
  const [operation] = await tx.select({ state: projectHostOperations.state })
    .from(projectHostOperations).where(eq(projectHostOperations.id, hostSetupOperationId));
  if (!operation) protectedSetupUnavailable();
  return operation.state !== "succeeded";
}

export async function executeTrustedSetup(
  db: Db,
  claim: DependencyClaim,
  target: TrustedSetupTarget,
  signal: AbortSignal,
): Promise<void> {
  const authorize = async (tx: Db) => {
    const { declaration } = await requireCurrentDependency(tx, claim);

    if (
      declaration.effectiveGeneration !== claim.generation ||
      !claim.resolvedRevision ||
      declaration.effectiveRevision !== claim.resolvedRevision
    )
      changed();
    const [attachment] = declaration.effectiveAttachmentId
      ? await tx
          .select()
          .from(projectPackageAttachments)
          .where(
            and(
              eq(
                projectPackageAttachments.id,
                declaration.effectiveAttachmentId,
              ),
              eq(projectPackageAttachments.projectId, claim.projectId),
            ),
          )
      : [];

    if (attachment)
      await requireParentPackageTrust(tx, attachment.packageInstallId);
    if (target.kind === "package") {
      if (!attachment || attachment.packageInstallId !== target.id) changed();

      return;
    }
    if (target.kind === "capability") {
      const [cap] = await tx
        .select()
        .from(capabilityImports)
        .where(
          and(
            eq(capabilityImports.id, target.id),
            eq(capabilityImports.projectId, claim.projectId),
            eq(capabilityImports.resolvedRevision, claim.resolvedRevision),
          ),
        );

      if (
        !cap ||
        cap.trustStatus === "untrusted" ||
        (attachment
          ? cap.packageInstallId !== attachment.packageInstallId
          : declaration.kind !== "capability_import" ||
            cap.capabilityRefId !== declaration.logicalId ||
            cap.packageInstallId)
      )
        changed();

      return;
    }
    const [member] = await tx
      .select({ flow: flows, revision: flowRevisions })
      .from(flows)
      .innerJoin(flowRevisions, eq(flowRevisions.id, flows.enabledRevisionId))
      .where(
        and(
          eq(flows.projectId, claim.projectId),
          eq(flowRevisions.id, target.id),
          eq(flowRevisions.resolvedRevision, claim.resolvedRevision),
        ),
      );

    if (
      !member ||
      member.revision.execTrust !== "trusted" ||
      (attachment
        ? member.flow.packageInstallId !== attachment.packageInstallId
        : declaration.kind !== "flow" ||
          member.flow.flowRefId !== declaration.logicalId ||
          member.flow.packageInstallId)
    )
      changed();
  };

  await db.transaction(authorize);
  await withSetupAuthority(db, authorize, async () => {
    if (target.kind === "package") {
      const [install] = await db
        .select()
        .from(packageInstalls)
        .where(eq(packageInstalls.id, target.id));

      if (
        !install ||
        install.trustStatus === "untrusted" ||
        install.resolvedRevision !== claim.resolvedRevision
      )
        changed();
      await settleTrustedPackageSetup(db, install, signal, claim.projectId);

      return;
    }
    let status: Awaited<ReturnType<typeof runRevisionSetup>>;

    const selectedHost = (await readProjectFlowSetupOwner(db, claim.projectId)) === "selectedHost";
    if (selectedHost || claim.checkpoint.hostSetupOperationId) {
      const pending = await db.transaction(async (tx) => {
        await authorize(tx);
        if (target.kind === "capability" && await protectedCapabilitySetupPending(tx, claim, target.id))
          return true;
        await reconcileDependencyCatalog(tx, claim.projectId);
        return false;
      });
      if (pending)
        throw new MaisterError("PRECONDITION", "Protected dependency setup awaits its host receipt", {
          details: { reason: "setup_host_pending" },
        });
      return;
    }
    if (target.kind === "capability") {
      const settings = await readRunnerIsolationSettings(
        { projectId: claim.projectId, runnerIds: [] }, db,
      );
      if (settings.platform.policy?.required || settings.project?.policy?.required)
        protectedSetupUnavailable();
    }
    if (target.kind === "flow") {
      const [flow] = await db
        .select()
        .from(flowRevisions)
        .where(eq(flowRevisions.id, target.id));

      if (!flow) changed();
      status = await runRevisionSetup({
        db,
        projectId: claim.projectId,
        revisionId: flow.id,
        installedPath: flow.installedPath,
        signal,
      });
    } else {
      const capability = await runCapabilityRevisionSetup({
        db,
        importRowId: target.id,
        signal,
      });

      if (capability.setupStatus === "pending") changed();
      status = capability.setupStatus;
    }

    if (status === "failed")
      throw new MaisterError(
        "FLOW_INSTALL",
        "Trusted dependency setup failed.",
        { details: { reason: "setup_failed" } },
      );
    await db.transaction(async (tx) => {
      await authorize(tx);
      await reconcileDependencyCatalog(tx, claim.projectId);
    });
  });
}
