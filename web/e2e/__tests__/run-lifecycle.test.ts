import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { Agent, get, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";

import { terminatePlaywrightChild } from "../run";

const resistantChildPath = fileURLToPath(
  new URL("./fixtures/sigterm-resistant-child.mjs", import.meta.url),
);

function childHasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;

    throw error;
  }
}

describe("E2E Playwright child lifecycle", () => {
  it("escalates a SIGTERM-resistant process group and observes every child exit", async () => {
    const child = spawn(process.execPath, [resistantChildPath], {
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "inherit"],
    });

    try {
      const [output] = await once(child.stdout!, "data");
      const nestedChildPid = Number.parseInt(
        output.toString().replace("ready:", ""),
        10,
      );

      expect(nestedChildPid).toBeGreaterThan(0);

      await terminatePlaywrightChild(child, "SIGTERM", 50);

      expect(child.exitCode).toBeNull();
      expect(child.signalCode).toBe("SIGKILL");
      await vi.waitFor(() => expect(processExists(nestedChildPid)).toBe(false));
    } finally {
      if (!childHasExited(child)) {
        child.kill("SIGKILL");
        await once(child, "exit");
      }
    }
  });
});

it("rejects Web and Supervisor port collisions during Playwright collection", async () => {
  const root = await mkdtemp(join(tmpdir(), "maister-browser-ports-"));

  try {
    vi.stubEnv("MAISTER_E2E_STATE_ROOT", root);
    vi.stubEnv("E2E_PORT", "35201");
    vi.stubEnv("E2E_SUPERVISOR_PORT", "35201");
    vi.resetModules();
    await expect(import("../../playwright.config")).rejects.toThrow(
      "E2E_PORT and E2E_SUPERVISOR_PORT must be distinct",
    );
  } finally {
    vi.unstubAllEnvs();
    vi.resetModules();
    await rm(root, { recursive: true, force: true });
  }
});

it("releases the browser Supervisor stream once and preserves a fixed port conflict", async () => {
  const root = await mkdtemp(join(tmpdir(), "maister-browser-server-"));
  const pool = new Pool();

  vi.stubEnv("MAISTER_E2E_STATE_ROOT", root);
  try {
    const { startTestSupervisor } = await import("../_seed/test-supervisor");
    const owner = await startTestSupervisor({ pool });

    try {
      // Reload the port constant as a fresh Playwright setup would.
      vi.stubEnv("E2E_SUPERVISOR_PORT", String(owner.port));
      vi.stubEnv("DB_URL", "postgres://localhost/unused");
      vi.stubEnv("MAISTER_TEST_CHILD_AGENT_ID", "caller");
      vi.resetModules();
      const { default: setup } = await import("../global-setup");
      const closePool = vi.spyOn(Pool.prototype, "end");

      try {
        await expect(setup()).rejects.toMatchObject({ code: "EADDRINUSE" });
        expect(closePool).toHaveBeenCalledTimes(1);
        expect(process.env.MAISTER_TEST_CHILD_AGENT_ID).toBe("caller");
      } finally {
        closePool.mockRestore();
      }
      const closures: number[] = [];

      owner.server.on("close", () => closures.push(owner.port));
      const accepted = once(owner.server, "request");
      const agent = new Agent({ keepAlive: true });
      const request = get(owner.url + "/runtime-events", { agent });
      const received = once(request, "response");

      try {
        await accepted;
        const first = owner.stop();
        const second = owner.stop();

        await Promise.all([first, second]);
        const response: IncomingMessage = (await received)[0];
        const ended = once(response, "end");

        response.resume();
        await ended;
        expect(response.complete).toBe(true);
        expect(owner.server.listening).toBe(false);
        expect(closures).toEqual([owner.port]);
      } finally {
        request.destroy();
        agent.destroy();
      }
    } finally {
      await owner.stop();
    }
    const replacement = await startTestSupervisor({
      pool,
      portHint: owner.port,
    });

    await new Promise<void>((resolve, reject) => {
      replacement.server.close((error) => (error ? reject(error) : resolve()));
    });
    await expect(replacement.stop()).rejects.toMatchObject({
      code: "ERR_SERVER_NOT_RUNNING",
    });
  } finally {
    vi.unstubAllEnvs();
    await pool.end();
    await rm(root, { recursive: true, force: true });
  }
});
