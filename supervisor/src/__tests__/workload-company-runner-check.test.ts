import type { HostState } from "../host-state";

import { request as httpRequest } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

import Fastify from "fastify";
import pino from "pino";
import { afterEach, describe, expect, it } from "vitest";

import { EXECUTION_HOST_KEY_HEADER } from "../../../runtime/execution-host-address";
import { registerWorkloadCompanyBindings } from "../workload-company-bindings";

const silentLogger = pino({ level: "silent" });
const hostKey = "eh_company_runner_check_test_key";
const companyId = "11111111-1111-4111-8111-111111111111";
const runnerId = "22222222-2222-4222-8222-222222222222";
const profileDigest = "a".repeat(64);

const appsToClose: Array<ReturnType<typeof Fastify>> = [];

afterEach(async () => {
  while (appsToClose.length > 0) {
    const app = appsToClose.pop();

    if (app) await app.close();
  }
});

describe("POST /_workload/company-runner-checks request abort wiring", () => {
  it("keeps the runner-check AbortSignal live after the POST body finishes reading", async () => {
    const app = Fastify({ logger: false });

    appsToClose.push(app);
    let abortedBeforeWork: boolean | undefined;
    let abortedAfterWork: boolean | undefined;

    registerWorkloadCompanyBindings(
      app,
      { hostKey } as unknown as HostState,
      {
        async runCompanyRunnerCheck(request, _epochHeader, _log, signal) {
          abortedBeforeWork = signal?.aborted;
          // Yield across multiple event-loop turns like runNamedRunnerSmoke does;
          // IncomingMessage emits "close" after the POST body is read, which must
          // not cancel the in-flight check while the response socket stays open.
          await delay(50);
          abortedAfterWork = signal?.aborted;

          return {
            status: 200,
            body: {
              ready: signal?.aborted !== true,
              runnerId: request.runnerId,
              effectiveProfileDigest: request.profileDigest,
              reason: signal?.aborted
                ? "runner_configuration_unavailable"
                : null,
              observedAt: new Date().toISOString(),
            },
          };
        },
      },
      silentLogger,
    );

    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const response = await fetch(`${address}/_workload/company-runner-checks`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [EXECUTION_HOST_KEY_HEADER]: hostKey,
      },
      body: JSON.stringify({
        companyId,
        grantRevision: 1,
        runnerId,
        profileDigest,
      }),
    });

    expect(response.status).toBe(200);
    expect(abortedBeforeWork).toBe(false);
    expect(abortedAfterWork).toBe(false);
    expect(await response.json()).toMatchObject({
      ready: true,
      runnerId,
      effectiveProfileDigest: profileDigest,
      reason: null,
    });
  });

  it("aborts the in-flight runner check when the caller disconnects before the reply ends", async () => {
    const app = Fastify({ logger: false });

    appsToClose.push(app);
    let resolveStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    let resolveAborted!: () => void;
    let isAborted = false;
    const aborted = new Promise<void>((resolve) => {
      resolveAborted = resolve;
    });

    registerWorkloadCompanyBindings(
      app,
      { hostKey } as unknown as HostState,
      {
        async runCompanyRunnerCheck(request, _epochHeader, _log, signal) {
          resolveStarted();
          await new Promise<void>((resolve) => {
            if (signal?.aborted) {
              isAborted = true;
              resolveAborted();
              resolve();

              return;
            }
            signal?.addEventListener(
              "abort",
              () => {
                isAborted = true;
                resolveAborted();
                resolve();
              },
              { once: true },
            );
          });

          return {
            status: 200,
            body: {
              ready: false,
              runnerId: request.runnerId,
              effectiveProfileDigest: request.profileDigest,
              reason: "runner_configuration_unavailable",
              observedAt: new Date().toISOString(),
            },
          };
        },
      },
      silentLogger,
    );

    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const url = new URL(`${address}/_workload/company-runner-checks`);
    const body = JSON.stringify({
      companyId,
      grantRevision: 1,
      runnerId,
      profileDigest,
    });

    const req = httpRequest({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(body),
        [EXECUTION_HOST_KEY_HEADER]: hostKey,
      },
    });

    req.on("error", () => {});
    req.end(body);

    await started;
    await delay(25);
    expect(isAborted).toBe(false);
    req.destroy();
    await expect(
      Promise.race([
        aborted.then(() => "aborted"),
        delay(2_000).then(() => "timed-out"),
      ]),
    ).resolves.toBe("aborted");
  });
});
