import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { expect, it } from "vitest";

import { ownConnectorGeneration } from "../generation";
import { saveConnectorLeaseStatus, saveConnectorState } from "../state";

const exec = promisify(execFile);

it(
  "IT-EDGE-ONB-05 IT-HBA-11 status requires a fresh lease, live connector and matching workload boot after browser enrollment",
  { skip: process.platform === "win32", timeout: 20_000 },
  async () => {
    const directory = await mkdtemp("/tmp/maister-lease-status-");
    const socket = join(directory, "w.sock");
    const hostKey = "host_fixture_onboarding";
    const storeId = randomUUID();
    const instanceId = randomUUID();
    const hostId = randomUUID();
    const credentialId = randomUUID();
    const bootId = randomUUID();
    let workloadBootId = bootId;
    const server = createServer((_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({ hostKey, storeId, bootId: workloadBootId }),
      );
    });

    try {
      await saveConnectorState(directory, {
        version: 1,
        slots: 1,
        paused: false,
        enrollment: {
          origin: "https://onboarding.example.test",
          instanceId,
          hostKey,
          storeId,
          attemptId: randomUUID(),
          kind: "browser",
          publicKey: "a".repeat(59),
          privateKey: "a".repeat(64),
          credential: {
            instanceId,
            hostId,
            credentialId,
            credentialGeneration: "1",
          },
        },
      });
      server.listen(socket);
      await once(server, "listening");
      const witness = {
        connection: "connected",
        hostId,
        credentialId,
        bootId,
        storeId,
        pid: process.pid,
        connectorBootId: randomUUID(),
        sessionId: randomUUID(),
        generation: "1",
        mode: "wss",
        checkedAt: Date.now(),
      } as const;

      async function status(command = "status", preloads: string[] = []) {
        const { stdout } = await exec(
          process.execPath,
          [
            ...preloads,
            "--import",
            import.meta.resolve("tsx"),
            resolve("src/main.ts"),
            "--connector-cli",
            command,
          ],
          {
            env: {
              ...process.env,
              MAISTER_CONNECTOR_STATE_DIRECTORY: directory,
              MAISTER_WORKLOAD_SOCKET: socket,
            },
          },
        );

        return JSON.parse(stdout);
      }
      // A timed-out stop and retry restore only their own pause.
      await status("pause-for-stop");
      await status("pause-for-stop");
      expect(await status("finish-stop")).toEqual({ paused: false });
      await status("pause");
      await status("pause-for-stop");
      expect(await status("finish-stop")).toEqual({ paused: true });
      await status("resume");
      await saveConnectorLeaseStatus(directory, {
        ...witness,
        expiresAt: Date.now() + 10_000,
      });
      expect(await status()).toMatchObject({
        connection: "disconnected",
        hostId,
      });
      const release = ownConnectorGeneration(
        directory,
        witness.connectorBootId,
      );

      try {
        const oldBoot = join(directory, "channel-" + randomUUID() + ".sqlite");
        const activeBoot = join(directory, "channel-" + witness.connectorBootId + ".sqlite");
        await writeFile(oldBoot, "");
        for (const path of [oldBoot, activeBoot]) await utimes(path, 1, 1);
        const releaseOther = ownConnectorGeneration(directory, randomUUID());
        await releaseOther();
        await expect(stat(oldBoot)).rejects.toMatchObject({ code: "ENOENT" });
        expect((await stat(activeBoot)).isFile()).toBe(true);
        const denyPidProbe = 'process.kill = () => { throw Object.assign(new Error("foreign PID"), { code: "EPERM" }); };';
        expect(await status("status", ["--import", "data:text/javascript," + encodeURIComponent(denyPidProbe)]))
          .toMatchObject({ connection: "disconnected", hostId });
        expect(await status()).toMatchObject({
          connection: "connected",
          hostId,
          projectReadiness: "check_in_web",
          nextSteps: expect.arrayContaining([
            expect.stringContaining("Check runner"),
          ]),
        });
        workloadBootId = randomUUID();
        expect(await status()).toMatchObject({
          connection: "connecting",
          hostId,
        });
      } finally {
        await release();
      }
      expect(await status()).toMatchObject({
        connection: "disconnected",
        hostId,
      });
      await saveConnectorLeaseStatus(directory, {
        ...witness,
        pid: 2_000_000_000,
        expiresAt: Date.now() + 10_000,
      });
      expect(await status()).toMatchObject({
        connection: "disconnected",
        hostId,
      });
    } finally {
      server.close();
      await rm(directory, { force: true, recursive: true });
    }
  },
);
