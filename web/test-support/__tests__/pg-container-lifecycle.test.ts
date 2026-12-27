import { DrizzleQueryError } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  probeContainerRuntimeDaemon:
    vi.fn<() => Promise<{ serverVersion: string; strategy: string }>>(),
  getContainerRuntimeClient: vi.fn<
    () => Promise<{
      info: { containerRuntime: { serverVersion: string } };
      container: { dockerode: { listContainers: () => Promise<never[]> } };
    }>
  >(),
  start: vi.fn<() => Promise<never>>(),
}));

vi.mock("@testcontainers/postgresql", () => {
  class PostgreSqlContainer {
    withDatabase(): this {
      return this;
    }

    withUsername(): this {
      return this;
    }

    withPassword(): this {
      return this;
    }

    withHealthCheck(): this {
      return this;
    }

    withTmpFs(): this {
      return this;
    }

    withCommand(): this {
      return this;
    }

    withLabels(): this {
      return this;
    }

    start(): Promise<never> {
      return mocks.start();
    }
  }

  return { PostgreSqlContainer };
});

vi.mock("testcontainers", () => ({
  getContainerRuntimeClient: mocks.getContainerRuntimeClient,
}));

vi.mock("../docker-runtime-probe", () => ({
  probeContainerRuntimeDaemon: mocks.probeContainerRuntimeDaemon,
}));

import {
  retryIdempotentPostgresOperation,
  startBarePostgresTestDb,
  TestDatabaseDockerUnavailableError,
} from "../pg-container";

describe("shared Testcontainers database helper lifecycle", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.probeContainerRuntimeDaemon.mockResolvedValue({
      serverVersion: "lifecycle-control",
      strategy: "lifecycle-control",
    });
    mocks.getContainerRuntimeClient.mockResolvedValue({
      info: { containerRuntime: { serverVersion: "lifecycle-control" } },
      container: { dockerode: { listContainers: async () => [] } },
    });
    mocks.start.mockRejectedValue(
      new Error("Docker daemon stopped after probe"),
    );
  });

  it("maps a post-probe container startup failure to the Docker-boundary error", async () => {
    const error = await startBarePostgresTestDb({
      databaseName: "test_support_start_failure",
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(TestDatabaseDockerUnavailableError);
    expect(error).toMatchObject({
      lane: "integration",
      safeCause: "Docker daemon stopped after probe",
    });
  });
  it("retries only a cleaned port-binding timeout and raises the last failure", async () => {
    const last = new Error("Docker stopped on second allocation");

    mocks.start
      .mockRejectedValueOnce(
        new Error(
          "Timed out after 30000ms while waiting for container ports to be bound to the host",
        ),
      )
      .mockRejectedValueOnce(last);
    const error = await startBarePostgresTestDb({
      databaseName: "port_retry_last_error",
    }).catch((caught: unknown) => caught);

    expect(mocks.start).toHaveBeenCalledTimes(2);
    expect(error).toMatchObject({ cause: last, safeCause: last.message });
  });

  it("never retries an allocation whose removal cannot be proven", async () => {
    mocks.start.mockRejectedValueOnce(
      new Error(
        "Timed out after 30000ms while waiting for container ports to be bound to the host",
      ),
    );
    mocks.getContainerRuntimeClient.mockResolvedValue({
      info: { containerRuntime: { serverVersion: "lifecycle-control" } },
      container: {
        dockerode: {
          listContainers: async () => {
            throw new Error("Docker allocation inventory denied");
          },
        },
      },
    });
    await expect(
      startBarePostgresTestDb({ databaseName: "cleanup_refusal" }),
    ).rejects.toBeInstanceOf(AggregateError);
    expect(mocks.start).toHaveBeenCalledTimes(1);
  });

  it("retries a transient cold-pull 404 No such image for PGVECTOR_IMAGE up to 3 attempts", async () => {
    const missing = new Error(
      "(HTTP code 404) no such container - No such image: pgvector/pgvector:pg16 ",
    );

    mocks.start
      .mockRejectedValueOnce(missing)
      .mockRejectedValueOnce(missing)
      .mockRejectedValueOnce(missing);

    const error = await startBarePostgresTestDb({
      databaseName: "missing_image_retry_exhausted",
    }).catch((caught: unknown) => caught);

    expect(mocks.start).toHaveBeenCalledTimes(3);
    expect(error).toBeInstanceOf(TestDatabaseDockerUnavailableError);
    expect(error).toMatchObject({ cause: missing });
  });

  it("does not retry a 404 No such image for an unrelated image", async () => {
    const unrelated = new Error(
      "(HTTP code 404) no such container - No such image: postgres:16 ",
    );

    mocks.start.mockRejectedValueOnce(unrelated);

    const error = await startBarePostgresTestDb({
      databaseName: "unrelated_image_no_retry",
    }).catch((caught: unknown) => caught);

    expect(mocks.start).toHaveBeenCalledTimes(1);
    expect(error).toBeInstanceOf(TestDatabaseDockerUnavailableError);
    expect(error).toMatchObject({ cause: unrelated });
  });

  it("retries idempotent operations after Drizzle-wrapped unexpected disconnects and 57P03 recovery", async () => {
    let attempts = 0;

    const value = await retryIdempotentPostgresOperation(
      async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new DrizzleQueryError(
            "select 1",
            [],
            new Error("Connection terminated unexpectedly"),
          );
        }
        if (attempts === 2) {
          throw new DrizzleQueryError(
            "select 1",
            [],
            Object.assign(
              new Error("the database system is in recovery mode"),
              { code: "57P03" },
            ),
          );
        }

        return "recovered";
      },
      { operation: "unit-test-retry" },
    );

    expect(value).toBe("recovered");
    expect(attempts).toBe(3);
  });
});
