import type { HttpApiContext } from "./context";

import { verifyWorkspaceSourcePin } from "../prepare-owned-workspace";
import {
  listWorkspaceSourceRefs,
  observeWorkspaceSource,
  WorkspaceRefListingQuery,
  WorkspaceRepositoryId,
  WorkspaceSourceQuery,
} from "../workspace-source";

export function registerRepositoryRoutes(ctx: HttpApiContext): void {
  const { app, hostState, runtimeRoot, workspaceSources } = ctx;

  app.get<{ Params: { repositoryId: string } }>(
    "/v1/repositories/:repositoryId/refs",
    async (req, reply) => {
      const repository = WorkspaceRepositoryId.safeParse(
        req.params.repositoryId,
      );
      const query = WorkspaceRefListingQuery.safeParse(req.query);

      if (!repository.success || !query.success)
        return reply.status(400).send({
          code: "PRECONDITION",
          message: "Invalid repository ref listing request",
          details: { reason: "invalid_request" },
        });
      const source = workspaceSources.get(repository.data);

      if (!source)
        return reply.status(404).send({
          code: "NOT_FOUND",
          message: "approved repository not found",
          details: { reason: "resource_not_found" },
        });

      return reply.status(200).send(
        await listWorkspaceSourceRefs(source, {
          repositoryId: repository.data,
          hostKey: hostState.hostKey,
          bindingRevision: workspaceSources.revision?.(repository.data),
          cursor: query.data.cursor,
        }),
      );
    },
  );

  app.post("/v1/repositories/resolve-revision", async (req, reply) => {
    const query = WorkspaceSourceQuery.safeParse(req.body);

    if (!query.success) {
      return reply.status(400).send({
        code: "PRECONDITION",
        message: "a repository ID and exact full branch ref are required",
        details: { reason: "invalid_request" },
      });
    }
    const source = workspaceSources.get(query.data.repositoryId);

    if (!source)
      return reply.status(404).send({
        code: "NOT_FOUND",
        message: "approved repository not found",
        details: { reason: "resource_not_found" },
      });
    const commit = await observeWorkspaceSource(source, query.data.ref);

    const { repositoryId, ref, pinnedCommit: pin } = query.data;
    const pinnedCommit = pin
      ? await verifyWorkspaceSourcePin({ runtimeRoot, source, commit, pin })
      : null;

    return reply.status(200).send({
      repositoryId,
      ref,
      commit,
      ...(pinnedCommit ? { pinnedCommit } : {}),
    });
  });
}
