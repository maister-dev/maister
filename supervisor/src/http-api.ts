import type { RegisterRoutesOptions } from "./http-api/types";

import { requirePriorEpochRetirementForFence } from "./http-api/command-runner";
import { currentIsolationCapability } from "./workload-profile";
import { registerLivePreviewApi } from "./live-preview-api";
import { registerWorkspacePreparation } from "./workspace-prepare-api";
import {
  createHttpApiContext,
  registerRootHooksAndErrorHandler,
  runtimeEventSupervisorError,
} from "./http-api/context";
import { registerCatalogAndMcpRoutes } from "./http-api/routes-catalog-mcp";
import { registerDiagnosticRoutes } from "./http-api/routes-diagnostics";
import { registerHealthCapabilitiesRoutes } from "./http-api/routes-health-capabilities";
import { registerRepositoryRoutes } from "./http-api/routes-repositories";
import { registerRuntimeEventRoutes } from "./http-api/routes-runtime-events";
import { registerRuntimeObjectRoutes } from "./http-api/routes-runtime-objects";
import { registerSessionRoutes } from "./http-api/routes-sessions";
import { registerStandOperationRoutes } from "./http-api/routes-stand-operations";
import { registerWorkspaceAndCommandRoutes } from "./http-api/routes-workspaces-commands";
import { EmptyPayloadSchema, type SpawnOverrides } from "./http-api/types";

export { EmptyPayloadSchema, runtimeEventSupervisorError };
export type { RegisterRoutesOptions, SpawnOverrides };

export function registerRoutes(opts: RegisterRoutesOptions): void {
  const ctx = createHttpApiContext(opts);

  registerRootHooksAndErrorHandler(ctx);

  // Exact original root route registration order on FastifyInstance:
  // 1. Health & capabilities
  registerHealthCapabilitiesRoutes(ctx);

  // 2. Live preview & workspace preparation sub-registrars
  registerLivePreviewApi(ctx.app, ctx.hostState, ctx.workspaces);
  registerWorkspacePreparation({
    app: ctx.app,
    state: ctx.hostState,
    registry: ctx.workspaces,
    sessions: ctx.registry,
    objects: ctx.runtimeObjects,
    events: ctx.runtimeEvents,
    runtimeRoot: ctx.runtimeRoot,
    sources: ctx.workspaceSources,
    offlineWorkspaceCommand: opts.offlineWorkspaceCommand,
    readCurrentIsolationCapability: () =>
      currentIsolationCapability(
        ctx.hostState,
        ctx.installedRelease,
        opts.verifiedIsolation,
      ),
    requirePriorEpochRetirement: (fence) =>
      requirePriorEpochRetirementForFence(ctx, fence),
    onWorkspaceReleased: ({ runId, workspaceId, generation }) =>
      ctx.turnWorkspaceViews.releaseWorkspaceViews(
        runId,
        workspaceId,
        generation,
      ),
    logger: ctx.logger,
  });

  // 3. Repository refs & revision resolution
  registerRepositoryRoutes(ctx);

  // 4. Runtime objects
  registerRuntimeObjectRoutes(ctx);

  // 5. Runtime events
  registerRuntimeEventRoutes(ctx);

  // 6. Diagnostics & env-refs
  registerDiagnosticRoutes(ctx);

  // 7. Stand operations
  registerStandOperationRoutes(ctx);

  // 8. Workspaces & commands
  registerWorkspaceAndCommandRoutes(ctx);

  // 9. Sessions
  registerSessionRoutes(ctx);

  // 10. Model catalog & MCP
  registerCatalogAndMcpRoutes(ctx);
}
