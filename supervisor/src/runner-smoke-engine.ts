import type { FastifyInstance } from "fastify";
import type { HostState } from "./host-state";

import { readProjectRunnerCheckWorkloadInput } from "../../runtime/execution-host-runner-check";
import { runnerSmokeProfileDigest } from "../../runtime/runner-smoke-profile";
import { runNamedRunnerSmoke } from "../scripts/smoke-acp-adapter";
import { adapterSmokeCachePath } from "./adapter-smoke-cache";
import { RunnerLaunchSchema } from "./types";

export function registerProjectRunnerCheck(app: FastifyInstance, host: HostState, runtimeRoot: string): void {
  app.post("/_workload/runner-checks", { bodyLimit: 32 * 1024 }, async (request, reply) => {
    const parsed = readProjectRunnerCheckWorkloadInput(request.body);
    if (!parsed) return reply.code(400).send({ reason: "invalid_runner_check_profile" });
    const { repositoryId, grantRevision, profileDigest } = parsed;
    const runner = RunnerLaunchSchema.safeParse(parsed.runner);
    if (!runner.success || runner.data.permissionPolicy !== "default" ||
        runnerSmokeProfileDigest(runner.data) !== profileDigest)
      return reply.code(400).send({ reason: "invalid_runner_check_profile" });
    if (host.getProjectRepositoryRevision(repositoryId) !== grantRevision)
      return reply.code(409).send({ reason: "project_binding_required" });
    const status = await runNamedRunnerSmoke(runner.data, adapterSmokeCachePath(runtimeRoot))
      .then((result) => result.status)
      .catch((error: unknown) => {
        request.log.warn({ runnerId: runner.data.runnerId, errorType: error instanceof Error ? error.name : "unknown" },
          "named runner check did not complete");
        return "error" as const;
      });
    if (host.getProjectRepositoryRevision(repositoryId) !== grantRevision)
      return reply.code(409).send({ reason: "project_binding_required" });
    return reply.send({
      runnerId: runner.data.runnerId,
      readiness: status === "ok" ? "ready" :
        status === "skipped" ? "runner_adapter_unavailable" : "runner_configuration_unavailable",
      runnerSmokeProfileDigest: status === "ok" ? profileDigest : null,
      checkedAt: new Date().toISOString(),
    });
  });
}
