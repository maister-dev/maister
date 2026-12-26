import type {
  AdoptWorkspaceResult,
  AdoptWorkspaceWire,
} from "../contracts";
import type {
  WaitHeadObservation,
  WaitHeadObservationRequest,
} from "../../../../runtime/wait-head";
import type { BoundClient, BoundClientContext } from "./types";

import { GIT_OBJECT_ID } from "../../../../runtime/wait-head";
import { waitWorkspaceGeneration } from "../command-authority";
import { ensureWorkspaceAdopted } from "../adoption";
import { setAssignmentWorkspace } from "../assignments";
import { MaisterError } from "@/lib/errors";

export function createBoundWorkspaceMethods(
  ctx: BoundClientContext,
): Pick<
  BoundClient,
  | "adoptWorkspace"
  | "ensureWorkspace"
  | "releaseWorkspace"
  | "registerWaitWorkspaceHead"
  | "observeWaitWorkspaceHead"
  | "workspacePublication"
> {
  async function observeWaitHead(
    request: Omit<WaitHeadObservationRequest, "workspaceGeneration">,
  ): Promise<WaitHeadObservation> {
    const current = ctx.getCurrent();
    const workspaceId = current.executionWorkspaceId;
    const workspaceGeneration = await waitWorkspaceGeneration(ctx.db, current);

    if (!workspaceId || !workspaceGeneration)
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "Wait has no adopted execution workspace",
      );

    const result = await ctx.immediate(
      "workspace.observe_head",
      { ...request, workspaceGeneration },
      (env) =>
        ctx.transport.observeWaitWorkspaceHead(
          workspaceId,
          env,
          ctx.timeoutFor("workspace.observe_head"),
        ),
      {
        targetSessionId: workspaceId,
        resultSummary: ({ headSha }) => ({ headSha }),
      },
    );

    if (!GIT_OBJECT_ID.test(result.headSha))
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "Execution host returned an invalid Git object ID",
      );

    return result;
  }

  return {
    adoptWorkspace(spec) {
      return ctx.immediate<AdoptWorkspaceWire, AdoptWorkspaceResult>(
        "workspace.adopt",
        spec,
        (env) =>
          ctx.transport.adoptWorkspace(env, ctx.timeoutFor("workspace.adopt")),
        {
          onAck: async (tx, result) => {
            const current = ctx.getCurrent();
            const adoptedAt = ctx.deps.now?.() ?? new Date();

            await setAssignmentWorkspace(
              tx,
              current.id,
              result.executionWorkspaceId,
              adoptedAt,
            );
            ctx.setCurrent({
              ...ctx.getCurrent(),
              executionWorkspaceId: result.executionWorkspaceId,
              workspaceAdoptedAt: ctx.deps.now?.() ?? new Date(),
            });
          },
        },
      );
    },
    ensureWorkspace(opts) {
      return ensureWorkspaceAdopted({
        db: ctx.db,
        client: ctx.getClient(),
        force: opts?.force,
        logger: ctx.logger,
      });
    },
    releaseWorkspace(executionWorkspaceId) {
      return ctx.immediate<Record<string, never>, { released: boolean }>(
        "workspace.release",
        {},
        (env) =>
          ctx.transport.releaseWorkspace(
            executionWorkspaceId,
            env,
            ctx.timeoutFor("workspace.release"),
          ),
        { targetSessionId: executionWorkspaceId },
      );
    },
    async registerWaitWorkspaceHead(waitId) {
      await ctx.getClient().ensureWorkspace();

      return observeWaitHead({
        waitId,
        register: true,
      });
    },
    observeWaitWorkspaceHead(waitId) {
      return observeWaitHead({ waitId });
    },
    async workspacePublication(request) {
      const current = ctx.getCurrent();
      const workspaceId =
        request.action === "evidence" && current.state === "released"
          ? current.executionWorkspaceId
          : await ctx.getClient().ensureWorkspace();

      if (!workspaceId)
        throw new MaisterError(
          "PRECONDITION",
          "Release has no retained execution workspace",
        );

      return ctx.immediate(
        "workspace.publication",
        request,
        (envelope) =>
          ctx.transport.workspacePublication(
            workspaceId,
            envelope,
            ctx.timeoutFor("workspace.publication"),
          ),
        {
          targetSessionId: workspaceId,
          resultSummary: ({ headSha, remoteHeadSha }) => ({
            headSha,
            remoteHeadSha,
          }),
        },
      );
    },
  };
}
