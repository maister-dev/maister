import "server-only";

import type { Db } from "./db";
import { and, eq, ne } from "drizzle-orm";
import { capabilityImports } from "@/lib/db/schema";
import {
  connectorCapabilities,
  workloadVariants,
} from "../../../runtime/execution-host-profile";

export const dependencySetupOperations = [
  "runProjectSetup",
  workloadVariants.runProjectSetup.token,
  connectorCapabilities.slots,
  "getProjectOperationReceipt",
  "settleProjectOperation",
  "retireProjectOperation",
  "transferProjectWindow",
  workloadVariants.transferProjectWindow.token,
] as const;

export async function projectNeedsDependencySetup(
  db: Pick<Db, "select">,
  projectId: string,
): Promise<boolean> {
  const [setup] = await db
    .select({ id: capabilityImports.id })
    .from(capabilityImports)
    .where(
      and(
        eq(capabilityImports.projectId, projectId),
        requiresDependencySetup(),
      ),
    )
    .limit(1);
  return Boolean(setup);
}

/** A previous setup on another store cannot qualify this supervisor. */
export function requiresDependencySetup() {
  return and(
    ne(capabilityImports.trustStatus, "untrusted"),
    eq(capabilityImports.packageStatus, "Installed"),
    ne(capabilityImports.setupStatus, "not_required"),
  );
}
