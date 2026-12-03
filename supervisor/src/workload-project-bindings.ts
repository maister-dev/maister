import type { FastifyInstance } from "fastify";
import type { ProjectBindingUpdate } from "../../runtime/execution-host-project-binding";

import type { HostState } from "./host-state";
import type { WorkspaceSources } from "./workspace-source";

import {
  EXECUTION_HOST_KEY_HEADER,
  WORKLOAD_WEB_ORIGIN_HEADER,
} from "../../runtime/execution-host-address";
import { readProjectBindingUpdate } from "../../runtime/execution-host-project-binding";
import { probeMcpServer } from "./mcp-probe";
import { WorkspaceRepositoryId } from "./workspace-source";
import {
  resolveInstalledWorkspaceFacade,
  trustedWebOrigin,
} from "./workspace-session-inputs";

export function registerWorkloadProjectBindings(
  app: FastifyInstance,
  state: HostState,
): WorkspaceSources {
  app.get<{ Params: { repositoryId: string } }>(
    "/_workload/project-facade/:repositoryId",
    async (request, reply) => {
      const repositoryId = WorkspaceRepositoryId.safeParse(request.params.repositoryId);
      if (
        request.headers[EXECUTION_HOST_KEY_HEADER] !== state.hostKey ||
        !repositoryId.success ||
        !state.getProjectRepository(repositoryId.data)
      )
        return reply.code(403).send({ code: "UNAUTHORIZED", message: "An applied repository binding is required" });
      const header = request.headers[WORKLOAD_WEB_ORIGIN_HEADER];
      const origin = trustedWebOrigin(typeof header === "string" ? header : undefined);
      if (!origin?.startsWith("https://"))
        return reply.send({ state: "unready", reason: "workload_origin_unavailable" });
      const launch = resolveInstalledWorkspaceFacade();
      if (!launch) return reply.send({ state: "unready", reason: "facade_not_installed" });
      const result = await probeMcpServer({
        ...launch,
        transport: "stdio",
        env: { MAISTER_API_BASE_URL: origin, MAISTER_MCP_TOOLSET: "project-run" },
      }, { requiredTools: ["flow_list", "runner_list", "ask_human"] });
      if (!result.ok || result.serverInfo?.name !== "maister-mcp")
        return reply.send({ state: "unready", reason: "facade_toolset_unavailable" });
      return reply.send({ state: "ready", toolset: "project-run" });
    },
  );
  app.post("/_workload/project-bindings", { bodyLimit: 8192 }, async (request, reply) => {
    if (request.headers[EXECUTION_HOST_KEY_HEADER] !== state.hostKey)
      return reply.code(403).send({
        code: "UNAUTHORIZED",
        message: "The current workload host identity is required",
      });
    let update: ProjectBindingUpdate;
    try {
      update = readProjectBindingUpdate(request.body);
    } catch {
      return reply.code(400).send({
        code: "PRECONDITION",
        message: "The project source or revision is invalid",
      });
    }
    const outcome = state.applyProjectBinding(update);
    const { projectId, repositoryId, revision, digest } = update;
    return reply
      .code(outcome === "conflict" || outcome === "stale" ? 409 : 200)
      .send({ action: update.kind, outcome, projectId, repositoryId, revision, digest });
  });
  return {
    get size() {
      return state.countProjectRepositories();
    },
    get: (repositoryId) => state.getProjectRepository(repositoryId),
    revision: (repositoryId) => state.getProjectRepositoryRevision(repositoryId),
  };
}
