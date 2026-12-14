import type { FastifyInstance } from "fastify";
import type { HostState } from "./host-state";

import { randomUUID } from "node:crypto";

import { readProjectRunnerCheckWorkloadInput } from "../../runtime/execution-host-runner-check";
import { runnerSmokeProfileDigest } from "../../runtime/runner-smoke-profile";

import { runNamedRunnerSmoke, SmokeRetirementError } from "./adapter-smoke";
import { adapterSmokeCachePath } from "./adapter-smoke-cache";
import { RunnerLaunchSchema } from "./types";
import { RUNNER_EPOCH_HEADER, RUNNER_EPOCH_PATH } from "./workload-profile";

export function registerProjectRunnerCheck(
  app: FastifyInstance,
  host: HostState,
  runtimeRoot: string,
): { busy: () => boolean; fenceIdleChecks: () => boolean } {
  const shutdown = new AbortController();
  const inflight = new Set<Promise<unknown>>();
  app.addHook("preClose", async () => {
    shutdown.abort();
    await Promise.allSettled(inflight);
  });
  let epoch = randomUUID();
  app.get(RUNNER_EPOCH_PATH, async () => ({ epoch }));
  let active = 0;
  let uncertain = false;

  app.post(
    "/_workload/runner-checks",
    { bodyLimit: 32 * 1024 },
    async (request, reply) => {
      const parsed = readProjectRunnerCheckWorkloadInput(request.body);

      if (!parsed)
        return reply.code(400).send({ reason: "invalid_runner_check_profile" });
      const { repositoryId, grantRevision, profileDigest } = parsed;
      const runner = RunnerLaunchSchema.safeParse(parsed.runner);

      if (
        !runner.success ||
        runner.data.permissionPolicy !== "default" ||
        runnerSmokeProfileDigest(runner.data) !== profileDigest
      )
        return reply.code(400).send({ reason: "invalid_runner_check_profile" });
      if (host.getProjectRepositoryRevision(repositoryId) !== grantRevision)
        return reply.code(409).send({ reason: "project_binding_required" });
      // No yield between validating the pre-admission epoch and joining the active set.
      if (shutdown.signal.aborted || request.headers[RUNNER_EPOCH_HEADER] !== epoch) {
        request.log.info({ runnerId: runner.data.runnerId }, "refused drained runner check");
        return reply.code(409).send({ reason: "runner_check_drained" });
      }
      active++;
      const check = runNamedRunnerSmoke(
        runner.data,
        adapterSmokeCachePath(runtimeRoot),
        shutdown.signal,
      );
      inflight.add(check);
      const status = await check
        .then((result) => result.status)
        .catch((error: unknown) => {
          if (error instanceof SmokeRetirementError) uncertain = true;
          request.log.warn(
            {
              runnerId: runner.data.runnerId,
              errorType: error instanceof Error ? error.name : "unknown",
            },
            "named runner check did not complete",
          );

          return "error" as const;
        })
        .finally(() => {
          inflight.delete(check);
          active--;
        });

      if (host.getProjectRepositoryRevision(repositoryId) !== grantRevision)
        return reply.code(409).send({ reason: "project_binding_required" });

      return reply.send({
        runnerId: runner.data.runnerId,
        readiness:
          status === "ok"
            ? "ready"
            : status === "skipped"
              ? "runner_adapter_unavailable"
              : "runner_configuration_unavailable",
        runnerSmokeProfileDigest: status === "ok" ? profileDigest : null,
        checkedAt: new Date().toISOString(),
      });
    },
  );

  const busy = () => uncertain || active > 0;
  return {
    busy,
    fenceIdleChecks() {
      if (busy()) return false;
      epoch = randomUUID();
      return true;
    },
  };
}
