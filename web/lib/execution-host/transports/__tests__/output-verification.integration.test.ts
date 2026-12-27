import { createHash, randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it, vi } from "vitest";

import type {
  WorkspaceOutputVerificationRequest,
  WorkspaceOutputVerificationResponse,
} from "../../../../../runtime/workspace-output-verification";
import { buildEnvelope } from "../../ledger";
import { createLocalDirectTransport } from "../local-direct";
import { startRealSupervisor } from "@/test-support/real-supervisor";

it.each(["local", "addressed"] as const)(
  "T23 verifies a sealed host file and recovers a lost reply over %s direct HTTP",
  async (mode) => {
    const supervisor = await startRealSupervisor();
    try {
      vi.stubEnv("MAISTER_SUPERVISOR_URL", supervisor.url);
      const local = createLocalDirectTransport();
      const health = await local.health();
      if (health.kind !== "ready" || !health.identity)
        throw new Error("Disposable supervisor did not advertise an identity");
      const { hostKey } = health.identity;
      if (mode === "local") vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", hostKey);
      const transport = mode === "local" ? local :
        createLocalDirectTransport({ endpoint: { url: supervisor.url, hostKey } });
      const capabilities = await transport.capabilities();
      if (!capabilities?.storeId) throw new Error("Supervisor did not advertise a store identity");
      expect(capabilities.workspaceOutputVerification).toBe(1);
      const { storeId } = capabilities;
      const runId = randomUUID();
      const assignmentId = randomUUID();
      const assignmentEpoch = 1;
      const directory = join(supervisor.runtimeRoot, "workspaces", runId);
      await mkdir(directory, { recursive: true });
      const { executionWorkspaceId } = await transport.adoptWorkspace(buildEnvelope({
        commandId: randomUUID(),
        kind: "workspace.adopt",
        hostKey,
        runId,
        assignmentId,
        assignmentEpoch,
        payload: { runId, projectSlug: "fixture", kind: "directory", path: directory },
      }));
      const request: WorkspaceOutputVerificationRequest = {
        commandId: randomUUID(),
        runId,
        assignmentId,
        assignmentEpoch,
        storeId,
        payload: {
          mode: "baseline",
          workspaceGeneration: 1,
          nodeAttemptId: randomUUID(),
          promptOrdinal: 0,
          files: [{ id: "result", path: "result.md", allowEmpty: false }],
        },
      };
      const verify = transport.verifyWorkspaceOutputs;
      if (!verify) throw new Error("Direct transport does not support file verification");
      const baseline = await verify(executionWorkspaceId, request);
      expect(baseline.entries).toEqual([{ id: "result", path: "result.md", status: "missing" }]);

      const contents = "# Assigned output\n";
      await writeFile(join(directory, "result.md"), contents);
      const verification = {
        ...request,
        commandId: randomUUID(),
        payload: { ...request.payload, mode: "verify", files: [
          { ...request.payload.files[0], baselineSha256: null },
        ] },
      } satisfies WorkspaceOutputVerificationRequest;
      const fetchSupervisor = globalThis.fetch;
      const replies: WorkspaceOutputVerificationResponse[] = [];
      const dropReply = vi.spyOn(globalThis, "fetch").mockImplementationOnce(async (...args) => {
        const response = await fetchSupervisor(...args);
        replies.push(await response.json() as WorkspaceOutputVerificationResponse);
        throw new TypeError("lost verification reply");
      });
      try {
        await expect(verify(executionWorkspaceId, verification)).rejects.toThrow();
      } finally {
        dropReply.mockRestore();
      }
      expect(replies).toHaveLength(1);
      const [original] = replies;
      expect(original).toMatchObject({
        replayed: false,
        entries: [{
          status: "sealed",
          sha256: createHash("sha256").update(contents).digest("hex"),
          sizeBytes: Buffer.byteLength(contents),
          objectId: expect.any(String),
        }],
      });
      await writeFile(join(directory, "result.md"), "# Changed after sealing\n");
      const reconnected = mode === "local" ? createLocalDirectTransport() :
        createLocalDirectTransport({ endpoint: { url: supervisor.url, hostKey } });
      const replay = reconnected.verifyWorkspaceOutputs;
      if (!replay) throw new Error("Reconnected transport does not support file verification");
      await expect(replay(executionWorkspaceId, verification)).resolves.toEqual({
        ...original,
        replayed: true,
      });
      await expect(verify(executionWorkspaceId, {
        ...verification,
        payload: { ...verification.payload, promptOrdinal: 1 },
      })).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "command_digest_mismatch", httpStatus: 409 },
      });
      await expect(verify(executionWorkspaceId, {
        ...verification,
        commandId: randomUUID(),
        payload: { ...verification.payload, workspaceGeneration: 2 },
      })).rejects.toMatchObject({
        code: "CONFLICT",
        message: expect.stringContaining("Workspace generation"),
        details: { reason: "assignment_fenced", httpStatus: 409 },
      });
    } finally {
      vi.unstubAllEnvs();
      try {
        await supervisor.stop();
      } finally {
        await rm(supervisor.runtimeRoot, { recursive: true, force: true });
      }
    }
  },
  60_000,
);
