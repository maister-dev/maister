import type { FastifyInstance } from "fastify";
import type { ProjectBindingUpdate } from "../../runtime/execution-host-project-binding";

import type { HostState } from "./host-state";
import type { WorkspaceSources } from "./workspace-source";

import { EXECUTION_HOST_KEY_HEADER } from "../../runtime/execution-host-address";
import { readProjectBindingUpdate } from "../../runtime/execution-host-project-binding";

export function registerWorkloadProjectBindings(
  app: FastifyInstance,
  state: HostState,
): WorkspaceSources {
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
  };
}
