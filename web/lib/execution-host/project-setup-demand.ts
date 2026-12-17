import "server-only";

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

/** A previous setup on another store cannot qualify this supervisor. */
export function requiresDependencySetup() {
  return and(
    ne(capabilityImports.trustStatus, "untrusted"),
    eq(capabilityImports.packageStatus, "Installed"),
    ne(capabilityImports.setupStatus, "not_required"),
  );
}
