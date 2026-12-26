import "server-only";

import type { Db as ExecutionDb } from "@/lib/execution-host/db";

import { eq } from "drizzle-orm";

import { asExecutionDb, type ScratchDb } from "./service-types";

import { localPackages } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { assertHoldsLock } from "@/lib/local-packages/lock";
import {
  applyJournalledFlowAssistantTurnAction,
  postProcessFlowAssistantTurn,
} from "@/lib/studio/flow-assistant/turn";

export type PackageTurn = Readonly<{
  localPackageId: string;
  postprocessActionId: string;
  lockGeneration: string;
}>;

export async function loadActiveLocalPackage(
  db: ExecutionDb,
  localPackageId: string,
) {
  const rows = await db
    .select()
    .from(localPackages)
    .where(eq(localPackages.id, localPackageId));
  const pkg = rows[0];

  if (!pkg || pkg.status !== "active") {
    throw new MaisterError(
      "PRECONDITION",
      `local package not found or not active: ${localPackageId}`,
    );
  }

  return pkg;
}

export async function postProcessRecoveredPackageTurn(
  dbInput: ScratchDb,
  runId: string,
  owner: PackageTurn,
): Promise<void> {
  const db = asExecutionDb(dbInput);
  const pkg = await loadActiveLocalPackage(db, owner.localPackageId);

  await postProcessFlowAssistantTurn({
    db,
    runId,
    localPackage: pkg,
    actionId: owner.postprocessActionId,
    lockGeneration: owner.lockGeneration,
    assertCanApply: () => assertHoldsLock(pkg.id, owner.lockGeneration, db),
  });
}

export async function applyRecordedPackageTurn(
  dbInput: ScratchDb,
  runId: string,
  owner: PackageTurn,
): Promise<void> {
  const db = asExecutionDb(dbInput);
  const pkg = await loadActiveLocalPackage(db, owner.localPackageId);

  await applyJournalledFlowAssistantTurnAction({
    db,
    runId,
    localPackage: pkg,
    actionId: owner.postprocessActionId,
    lockGeneration: owner.lockGeneration,
    assertCanApply: () => assertHoldsLock(pkg.id, owner.lockGeneration, db),
  });
}
