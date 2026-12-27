import type { ProtectedMcpProbeDriver } from "./protected-mcp-probe";
import type { ProtectedProjectSetupDriver } from "./protected-project-setup";
import type { FastifyInstance } from "fastify";
import type { ProjectBindingUpdate } from "../../runtime/execution-host-project-binding";

import type { ApprovedRunner } from "./runner-smoke-engine";
import type { HostState } from "./host-state";
import type { WorkspaceSources } from "./workspace-source";
import { z } from "zod";

import {
  EXECUTION_HOST_KEY_HEADER,
  WORKLOAD_WEB_ORIGIN_HEADER,
} from "../../runtime/execution-host-address";
import { readProjectBindingUpdate } from "../../runtime/execution-host-project-binding";
import { readFacadeProbeScope } from "../../runtime/execution-host-facade-probe";
import { registerProjectOperations } from "./workload-project-operations";
import { probeMcpServer } from "./mcp-probe";
import { WorkspaceRepositoryId } from "./workspace-source";
import {
  resolveInstalledWorkspaceFacade,
  trustedWebOrigin,
} from "./workspace-session-inputs";

const privateFacadeProbe = z.strictObject({
  proof: z.unknown(),
  authorization: z.string().min(1).max(256),
});

export function registerWorkloadProjectBindings(
  app: FastifyInstance,
  state: HostState,
  approved: ApprovedRunner,
  runtimeRoot: string,
  protectedSetup?: ProtectedProjectSetupDriver,
  protectedMcpProbe?: ProtectedMcpProbeDriver,
): WorkspaceSources {
  registerProjectOperations(
    app,
    state,
    approved,
    runtimeRoot,
    protectedSetup,
    protectedMcpProbe,
  );
  app.get<{ Params: { repositoryId: string } }>(
    "/_workload/project-facade/:repositoryId",
    async (_request, reply) => reply.send({ state: "unready", reason: "facade_https_proof_required" }),
  );
  app.post<{ Params: { repositoryId: string } }>(
    "/_workload/project-facade/:repositoryId",
    { bodyLimit: 8192 },
    async (request, reply) => {
      const repositoryId = WorkspaceRepositoryId.safeParse(request.params.repositoryId);
      const scoped = privateFacadeProbe.safeParse(request.body);
      const proof = scoped.success ? readFacadeProbeScope(scoped.data.proof) : undefined;
      if (
        request.headers[EXECUTION_HOST_KEY_HEADER] !== state.hostKey ||
        !repositoryId.success ||
        !scoped.success || !proof || proof.repositoryId !== repositoryId.data ||
        state.getProjectRepositoryRevision(repositoryId.data) !== proof.revision
      )
        return reply.code(403).send({ code: "UNAUTHORIZED", message: "An applied repository binding is required" });
      const header = request.headers[WORKLOAD_WEB_ORIGIN_HEADER];
      const origin = trustedWebOrigin(typeof header === "string" ? header : undefined);
      if (!origin?.startsWith("https://"))
        return reply.send({ state: "unready", reason: "workload_origin_unavailable" });
      const launch = resolveInstalledWorkspaceFacade();
      if (!launch) return reply.send({ state: "unready", reason: "facade_not_installed" });
      const httpsEnvironment = Object.fromEntries(["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "NODE_EXTRA_CA_CERTS"]
        .filter((key) => process.env[key]).map((key) => [key, `env:${key}`]));
      const result = await probeMcpServer({
        ...launch,
        transport: "stdio",
        env: { ...httpsEnvironment, NODE_USE_ENV_PROXY: "1", MAISTER_MCP_FACADE_PROBE: "1",
          MAISTER_API_BASE_URL: origin, MAISTER_MCP_TOOLSET: "project-run" },
      }, { timeoutMs: 10_000, requiredTools: ["flow_list", "runner_list", "ask_human"],
        projectFacadeProof: { proof, authorization: scoped.data.authorization, challenge: proof.challenge } });
      if (!result.ok || result.serverInfo?.name !== "maister-mcp")
        return reply.send({ state: "unready", reason: "facade_web_unreachable" });
      return reply.send({ state: "ready", toolset: "project-run", challenge: proof.challenge });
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
