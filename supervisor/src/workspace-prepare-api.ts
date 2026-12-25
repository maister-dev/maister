import type { WorkspacePrepareArgs } from "./workspace-prepare/admission-and-receipts";

import { createWorkspacePrepareContext } from "./workspace-prepare/admission-and-receipts";
import { registerWorkspaceLifecycleRoutes } from "./workspace-prepare/routes-lifecycle";
import { registerWorkspaceReadRoutes } from "./workspace-prepare/routes-reads";
import { registerWorkspaceWorkloadAndOutputRoutes } from "./workspace-prepare/routes-workloads-and-outputs";

export function registerWorkspacePreparation(args: WorkspacePrepareArgs): void {
  const ctx = createWorkspacePrepareContext(args);

  registerWorkspaceReadRoutes(ctx);
  registerWorkspaceWorkloadAndOutputRoutes(ctx);
  registerWorkspaceLifecycleRoutes(ctx);
}
