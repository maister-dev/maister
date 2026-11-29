import "server-only";

import type { SpaceDb } from "../access";
import type { InstalledState, Observation } from "../release-step-contract";
import type { PackageInstallManifest } from "@/lib/packages/attach";

import { and, eq } from "drizzle-orm";

import { RESTORE_PENDING } from "../release-step-contract";

import {
  packageInstalls,
  projectDependencyDeclarations,
  projectPackageAttachments,
  projects,
  spaceReleaseClaims,
  spaceReleaseSteps,
} from "@/lib/db/schema";
import {
  captureLaunchPackageFence,
  changeLaunchPackage,
  verifyCachedPackage,
} from "@/lib/packages/attach";
import { MaisterError, isMaisterError } from "@/lib/errors";

type Install = typeof packageInstalls.$inferSelect;
type Target = { id: string; projectId: string; packageName: string | null };

function material(install: Install) {
  const manifest = install.manifest as PackageInstallManifest;

  return {
    digest: manifest.contentWitness ?? null,
    ref: install.sourceCommitSha ?? install.resolvedRevision,
  };
}

async function installedBytesVerified(install: Install): Promise<boolean> {
  try {
    return await verifyCachedPackage(install);
  } catch (error) {
    if (
      isMaisterError(error) &&
      ["CONFLICT", "PRECONDITION"].includes(error.code)
    )
      return false;
    throw error;
  }
}

export async function readNativeReleaseState(
  db: SpaceDb,
  target: Target,
): Promise<Observation | null> {
  if (!target.packageName) return null;
  const [row] = await db
    .select({
      install: packageInstalls,
      attachment: projectPackageAttachments,
      head: projectDependencyDeclarations,
    })
    .from(projectPackageAttachments)
    .innerJoin(
      packageInstalls,
      eq(packageInstalls.id, projectPackageAttachments.packageInstallId),
    )
    .innerJoin(
      projectDependencyDeclarations,
      eq(
        projectDependencyDeclarations.effectiveAttachmentId,
        projectPackageAttachments.id,
      ),
    )
    .where(
      and(
        eq(projectPackageAttachments.projectId, target.projectId),
        eq(projectPackageAttachments.packageName, target.packageName),
        eq(packageInstalls.packageStatus, "Installed"),
      ),
    );

  if (
    !row ||
    row.head.generation !== row.head.effectiveGeneration ||
    row.head.effectiveRevision !== row.install.resolvedRevision ||
    !(await installedBytesVerified(row.install))
  )
    return null;
  const state = {
    ...material(row.install),
    installId: row.install.id,
    attachmentId: row.attachment.id,
    effectiveGeneration: row.head.effectiveGeneration,
  };

  return {
    state,
    producer: row.head.id,
    observedAt: new Date(),
    sourceKind: "native_package_attachment",
  };
}

export async function adoptNativeRelease(
  db: SpaceDb,
  actorId: string,
  target: Target,
  prior: InstalledState,
  expectedRef: string,
  expectedDigest: string,
  explicitInstallId: string | undefined,
  lease: Pick<
    typeof spaceReleaseClaims.$inferSelect,
    "id" | "leaseEpoch" | "claimedByUserId" | "releaseStepId"
  >,
  intent: "deploy" | "restore",
) {
  if (
    !target.packageName ||
    !prior.attachmentId ||
    !prior.installId ||
    !prior.effectiveGeneration
  ) {
    throw new MaisterError(
      "CONFLICT",
      "The current package installation cannot be proven",
      { details: { reason: "release_ref_mismatch" } },
    );
  }
  const [project] = await db
    .select({ slug: projects.slug })
    .from(projects)
    .where(eq(projects.id, target.projectId));
  const rows = await db
    .select()
    .from(packageInstalls)
    .where(
      and(
        eq(packageInstalls.name, target.packageName),
        eq(packageInstalls.packageStatus, "Installed"),
        explicitInstallId
          ? eq(packageInstalls.id, explicitInstallId)
          : undefined,
      ),
    )
    .limit(100);
  const matches = rows.filter((row) => {
    const pinned = material(row);

    return (
      pinned.ref === expectedRef &&
      pinned.digest === expectedDigest &&
      (row.trustStatus === "trusted" || row.trustStatus === "trusted_by_policy")
    );
  });
  const candidate = matches.length === 1 ? matches[0] : undefined;

  if (!project || !candidate || !(await installedBytesVerified(candidate))) {
    throw new MaisterError(
      "CONFLICT",
      "A unique previously reviewed package installation with the pinned bytes is required",
      {
        details: { reason: "release_ref_mismatch" },
      },
    );
  }

  const authorityDb = db as unknown as Parameters<
    typeof captureLaunchPackageFence
  >[0];
  const fence = await captureLaunchPackageFence(
    authorityDb,
    target.projectId,
    prior.attachmentId,
    prior.installId,
  );

  if (fence.declaration.generation !== prior.effectiveGeneration)
    throw new MaisterError(
      "CONFLICT",
      "The effective package generation has changed",
      { details: { reason: "release_ref_mismatch" } },
    );
  await changeLaunchPackage(
    {
      projectId: target.projectId,
      projectSlug: project.slug,
      attachmentId: prior.attachmentId,
      packageInstallId: candidate.id,
      db,
      actorGrant: { userId: actorId, action: "managePackages" },
      authorizeAdoption: async (transaction) => {
        const tx = transaction as unknown as SpaceDb;
        const [step] = await tx
          .select({ failureReason: spaceReleaseSteps.failureReason })
          .from(spaceReleaseSteps)
          .where(eq(spaceReleaseSteps.id, lease.releaseStepId))
          .for("share");
        const [current] = await tx
          .select()
          .from(spaceReleaseClaims)
          .where(eq(spaceReleaseClaims.id, lease.id))
          .for("share");

        if (
          !step ||
          (step.failureReason === RESTORE_PENDING) !== (intent === "restore") ||
          !current ||
          current.claimState !== "active" ||
          current.leaseEpoch !== lease.leaseEpoch ||
          current.leaseExpiresAt <= new Date() ||
          current.claimedByUserId !== actorId
        ) {
          throw new MaisterError(
            "CONFLICT",
            "The release lease is no longer current",
            { details: { reason: "lease_fenced" } },
          );
        }
      },
    },
    fence,
  );
}
