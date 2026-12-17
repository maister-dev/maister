import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { PreparedMembers } from "@/lib/packages/attach";
import type { InstalledRevision } from "@/lib/flows";
import type { PreparedCapability } from "@/lib/capabilities/import";

import { runMaterialSetup, withSetupAuthority } from "./setup";

import { readProjectFlowSetupOwner } from "@/lib/execution-host/project-setup-owner";
import { requiresExplicitNativeFindingsEnablement } from "@/lib/flows/enablement-states";
import { MaisterError } from "@/lib/errors";

type SetupMaterial = Parameters<typeof runMaterialSetup>[0];

async function settle(input: SetupMaterial, memberRef: string): Promise<void> {
  if ((await runMaterialSetup(input)) === "failed")
    throw new MaisterError("FLOW_INSTALL", "Trusted dependency setup failed", {
      details: { reason: "setup_failed", memberRef },
    });
}

export async function stageFlowSetup(
  db: Db,
  projectId: string,
  revision: InstalledRevision,
  memberRef: string,
  signal?: AbortSignal,
): Promise<void> {
  if (
    (await readProjectFlowSetupOwner(db, projectId)) === "selectedHost" ||
    revision.setupStatus !== "pending" ||
    requiresExplicitNativeFindingsEnablement(revision.manifest)
  )
    return;
  await settle(
    {
      kind: "flow",
      projectId,
      target: revision.installedPath,
      revision: revision.revisionId,
      db,
      signal,
    },
    memberRef,
  );
}

export async function stageCapabilitySetup(
  db: Db,
  projectId: string,
  material: PreparedCapability,
  memberRef: string,
  signal?: AbortSignal,
): Promise<void> {
  if (
    !material.hasSetup ||
    (await readProjectFlowSetupOwner(db, projectId)) === "selectedHost"
  )
    return;
  await settle(
    {
      kind: "capability",
      projectId,
      target: material.installedPath,
      revision: material.resolvedRevision,
      contentWitness: material.contentWitness,
      db,
      signal,
    },
    memberRef,
  );
}

export function settlePreparedPackageSetups(
  db: Db,
  projectId: string,
  members: PreparedMembers,
  authorize: (tx: Db) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  return withSetupAuthority(db, authorize, async () => {
    for (const [ref, flow] of members.flows)
      await stageFlowSetup(db, projectId, flow, ref, signal);
    for (const [ref, cap] of members.capabilities)
      await stageCapabilitySetup(db, projectId, cap, ref, signal);
  });
}
