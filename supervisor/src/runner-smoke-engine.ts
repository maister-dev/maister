import type { FastifyInstance } from "fastify";
import type { RunnerProbeScope } from "../../runtime/project-runner-probe";
import type { RunnerLaunch } from "./types";
import type { HostState } from "./host-state";

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import { readProjectRunnerCheckWorkloadInput } from "../../runtime/execution-host-runner-check";
import { runnerSmokeProfileDigest } from "../../runtime/runner-smoke-profile";

import { runNamedRunnerSmoke, SmokeRetirementError } from "./adapter-smoke";
import { adapterSmokeCachePath } from "./adapter-smoke-cache";
import { RunnerLaunchSchema } from "./types";
import { RUNNER_EPOCH_HEADER, RUNNER_EPOCH_PATH } from "./workload-profile";

type Candidate = Pick<RunnerLaunch, "adapter" | "provider">;
export type ApprovedRunner = (query: RunnerProbeScope) => Candidate | undefined;

const PersistedApprovedRunnersSchema = z.strictObject({
  version: z.literal(1),
  storeId: z.string().min(1),
  entries: z.record(
    z.string(),
    z.strictObject({
      candidate: z.strictObject({
        adapter: RunnerLaunchSchema.shape.adapter,
        provider: RunnerLaunchSchema.shape.provider,
      }),
      digest: z.string().regex(/^[a-f0-9]{64}$/u),
      expires: z.number().int().positive(),
    }),
  ),
});

export function registerProjectRunnerCheck(
  app: FastifyInstance,
  host: HostState,
  runtimeRoot: string,
): {
  busy: () => boolean;
  fenceIdleChecks: () => boolean;
  approved: ApprovedRunner;
} {
  const profiles = new Map<
    string,
    { candidate: Candidate; digest: string; expires: number }
  >();
  const checkSequence = new Map<string, number>();
  const profileStorePath = host.stateDirReal
    ? join(host.stateDirReal, "approved-project-runners.json")
    : null;
  if (profileStorePath) {
    try {
      const parsed = PersistedApprovedRunnersSchema.safeParse(
        JSON.parse(readFileSync(profileStorePath, "utf8")),
      );
      if (parsed.success && parsed.data.storeId === host.storeId) {
        const now = Date.now();
        for (const [id, entry] of Object.entries(parsed.data.entries)) {
          if (entry.expires > now) profiles.set(id, entry);
        }
      }
    } catch {
      // Missing or corrupt profile cache fails closed until re-checked.
    }
  }
  let persistQueue = Promise.resolve();
  const persistProfiles = (): Promise<void> => {
    if (!profileStorePath) return Promise.resolve();
    const now = Date.now();
    for (const [id, entry] of profiles)
      if (entry.expires <= now) profiles.delete(id);
    const payload = JSON.stringify({
      version: 1,
      storeId: host.storeId,
      entries: Object.fromEntries(profiles),
    });
    persistQueue = persistQueue.then(async () => {
      const tmp = `${profileStorePath}.${randomUUID()}.tmp`;
      try {
        await writeFile(tmp, payload, { mode: 0o600, flag: "wx", flush: true });
        await rename(tmp, profileStorePath);
      } catch (error) {
        await rm(tmp, { force: true }).catch(() => undefined);
        app.log.warn(
          { errorType: error instanceof Error ? error.name : "unknown" },
          "failed to persist approved runner profiles",
        );
      }
    });
    return persistQueue;
  };
  const key = (id: string, grant: string, runner: string) =>
    JSON.stringify([id, grant, runner]);
  const approved: ApprovedRunner = (query) => {
    const entry = profiles.get(
      key(query.projectId, query.grantRevision, query.runnerId),
    );
    if (
      entry &&
      entry.expires > Date.now() &&
      entry.digest === query.approvedProfile &&
      host.storeId === query.storeId &&
      host.boundRepository(
        query.projectId,
        query.grantRevision,
        query.sourceRevision,
      )
    )
      return entry.candidate;
  };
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
      if (
        shutdown.signal.aborted ||
        request.headers[RUNNER_EPOCH_HEADER] !== epoch
      ) {
        request.log.info(
          { runnerId: runner.data.runnerId },
          "refused drained runner check",
        );
        return reply.code(409).send({ reason: "runner_check_drained" });
      }
      active++;
      const identity = key(repositoryId, grantRevision, runner.data.runnerId);
      const seq = (checkSequence.get(identity) ?? 0) + 1;
      checkSequence.set(identity, seq);
      profiles.delete(identity);
      await persistProfiles();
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

      if (status === "ok" && checkSequence.get(identity) === seq) {
        profiles.set(identity, {
          candidate: {
            adapter: runner.data.adapter,
            provider: runner.data.provider,
          },
          digest: profileDigest,
          expires: Date.now() + 86_400_000,
        });
        await persistProfiles();
      }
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
    approved,
    fenceIdleChecks() {
      if (busy()) return false;
      epoch = randomUUID();
      return true;
    },
  };
}
