import type { WorkspaceWorkloadRequest } from "../../../runtime/workspace-prepare";
import type { IsolationReservation } from "../../src/isolation-store";

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import pino from "pino";

import { parseIsolationIntent } from "../../../runtime/execution-isolation";
import { resolveIsolationPolicy } from "../../../runtime/isolation-access-policy";
import { WORKSPACE_INPUT_MANIFEST_NAME } from "../../../runtime/workspace-input-policy";
import {
  WORKSPACE_WORKLOAD_FILE,
  WORKSPACE_RUN_OPERATION,
  workspaceCommandRequestDigest,
  workspaceArtifactKey,
} from "../../../runtime/workspace-prepare";
import { captureDarwinExecutableIdentity } from "../../src/darwin-executable-identity";
import { qualifyDarwinWorkspaceCheck } from "../../scripts/isolation/darwin-workspace-command";
import { waitFor } from "../../src/__tests__/_fixtures/boot-host";
import { openHostState } from "../../src/host-state";
import { workspaceIsolationKey } from "../../src/isolation-store";
import { RuntimeEventPublisher } from "../../src/runtime-event-publisher";
import { RuntimeObjectRegistry } from "../../src/runtime-objects";
import {
  recoverWorkspaceWorkload,
  runWorkspaceWorkload,
} from "../../src/workspace-workload";
import { createDarwinOfflineWorktree } from "../fixtures/darwin-offline-acp";

const execute = promisify(execFile);
const sha256 = (value: string): string =>
  createHash("sha256").update(value).digest("hex");

for (const fixture of [
  "missing_driver",
  "qualified",
  "missing_artifact",
  "failed_check",
  "timeout",
  "cancelled",
] as const)
  test(
    `protected workspace check preserves the native owner and complete output boundary: ${fixture}`,
    { timeout: 15_000 },
    async () => {
      const root = await realpath(await mkdtemp("/tmp/ms-command."));
      const state = openHostState({ stateDir: join(root, "db") });

      try {
        const workspace = await createDarwinOfflineWorktree(root);
        const commandId = randomUUID();
        const runId = randomUUID();
        const assignmentId = randomUUID();
        const handle = "ws_" + "a".repeat(32);
        const logger = pino({ enabled: false });
        const issuedAt = new Date().toISOString();
        const digest = "a".repeat(64);
        const decision = resolveIsolationPolicy({
          platform: { required: true, workspace: "worktree", network: "none" },
          restrictions: [],
          assignedGrants: {},
          demand: { required: true, workspace: "worktree", network: "none" },
        });

        assert.equal(decision.allowed, true);
        if (!decision.allowed)
          throw new Error("Offline worktree request was refused");
        const policyDigest = decision.policyDigest;

        state.setFence(runId, assignmentId, 1);
        state.insertWorkspace({
          id: handle,
          runId,
          projectSlug: "fixture",
          kind: "git_worktree",
          path: workspace.checkout,
          realPath: workspace.checkout,
          repoPath: workspace.repo,
          runDir: root,
          adoptedAt: issuedAt,
          releasedAt: null,
          contextMounts: null,
        });
        const artifact = { id: "checks", path: "checks.txt" };
        const sibling = join(root, "sibling.txt");
        const started = join(workspace.checkout, "check-started");
        const slow = fixture === "timeout" || fixture === "cancelled";
        const command = [
          `if { read -r value < ${JSON.stringify(sibling)}; }; then exit 91; fi`,
          'test "$( < offline-edit.txt )" = original || exit 92',
          ...(slow
            ? ["printf started > check-started", "while :; do :; done"]
            : []),
          'printf \'{"ok":true}\\n\' > "$MAISTER_OUTPUT_FILE"',
          ...(fixture === "missing_artifact"
            ? []
            : [
                'printf "checks passed\\n" > "${MAISTER_OUTPUT_FILE%/*}/checks.txt"',
              ]),
          ...(fixture === "failed_check" ? ["exit 1"] : []),
        ].join("\n");
        const declarations = JSON.stringify([
          {
            id: "fixture",
            workload: "check",
            command,
            timeoutMs: fixture === "timeout" ? 2000 : 5000,
            structuredOutput: "jsonFile",
            artifacts: [artifact],
          },
        ]);
        const manifest = JSON.stringify({
          version: 1,
          workspaceInputDigest: digest,
          files: [
            {
              path: WORKSPACE_WORKLOAD_FILE,
              sha256: sha256(declarations),
              objectId: randomUUID(),
            },
          ],
        });
        const inputDigest = sha256(manifest);
        const inputDirectory = join(
          root,
          ".maister",
          "fixture",
          "runs",
          runId,
          "inputs",
          inputDigest,
        );

        await mkdir(inputDirectory, { recursive: true, mode: 0o700 });
        await Promise.all([
          writeFile(sibling, "private sibling\n", { mode: 0o600 }),
          writeFile(
            join(inputDirectory, WORKSPACE_INPUT_MANIFEST_NAME),
            manifest,
            { mode: 0o400 },
          ),
          writeFile(
            join(inputDirectory, WORKSPACE_WORKLOAD_FILE),
            declarations,
            { mode: 0o400 },
          ),
        ]);
        state.recordWorkspaceInput(handle, 1, digest, "ownWorktree");
        state.recordWorkspaceMaterialization(handle, 1, inputDigest);
        const request: WorkspaceWorkloadRequest = {
          workspaceProtocol: 1,
          command: { id: commandId, kind: "workspace.run", issuedAt },
          owner: {
            kind: "assignment",
            hostKey: state.hostKey,
            runId,
            assignmentId,
            assignmentEpoch: 1,
          },
          payload: {
            generation: 1,
            workload: "check",
            declarationId: "fixture",
            inputGeneration: 1,
            inputDigest,
            artifactKeys: [workspaceArtifactKey(artifact)],
          },
        };
        const requestDigest = workspaceCommandRequestDigest(request, {
          operationId: WORKSPACE_RUN_OPERATION,
          target: { kind: "workspace", handle, generation: 1 },
        });
        const reservation: IsolationReservation = {
          executionId: randomUUID(),
          owner: {
            kind: "workspace_command",
            commandId,
            runId,
            assignmentId,
            epoch: 1,
          },
          workspace: { handle, generation: 1 },
          physical: {
            key: workspaceIsolationKey(workspace.checkout),
            generation: 1,
          },
          capabilityDigest: digest,
          policyDigest,
          authorityDigest: digest,
          requestDigest,
          driver: "darwin_seatbelt",
          nextRetryAt: issuedAt,
        };

        state.putReceipt(
          {
            commandId,
            kind: "workspace.run",
            runId,
            hostKey: state.hostKey,
            assignmentId,
            epoch: 1,
            hostSessionId: null,
            requestDigest,
            eventId: null,
            phase: "accepted",
            httpStatus: 202,
            body: {
              workspaceTarget: { kind: "workspace", handle, generation: 1 },
            },
            receivedAt: issuedAt,
            completedAt: null,
          },
          { kind: "new_work" },
          reservation,
        );

        const objects = new RuntimeObjectRegistry(state, root);
        const controller = new AbortController();
        const params = {
          state,
          handle,
          request,
          runtimeRoot: root,
          logger,
          objects,
          assertOwner() {
            assert.equal(state.getFence(runId)?.assignmentId, assignmentId);
          },
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(10_000),
          ]),
          events: new RuntimeEventPublisher(state, logger),
        };

        if (fixture === "missing_driver") {
          await assert.rejects(runWorkspaceWorkload(params), {
            details: { reason: "isolation_unavailable" },
          });
          assert.equal(state.isolation.getCommand(commandId)?.phase, "pending");
          assert.ok(
            state.recordWorkspaceWorkloadProcess(
              commandId,
              process.pid,
              workspaceIsolationKey(workspace.checkout),
            ),
          );
          state.recordWorkspaceWorkloadRetirement(commandId, process.pid);
          state.isolation.hold({
            executionId: reservation.executionId,
            requestDigest,
            policyDigest,
            capabilityDigest: digest,
            reason: "scope_unverified",
            nextRetryAt: null,
          });
          const heldReceipt = state.getReceipt(commandId);

          assert.ok(heldReceipt);
          assert.equal(
            await recoverWorkspaceWorkload(heldReceipt, 1, state.isolation),
            null,
          );

          return;
        }

        const gatePath = join(root, "gate");

        await execute("/usr/bin/clang", [
          "-Wall",
          "-Wextra",
          "-Werror",
          fileURLToPath(
            new URL("../../native/maister-seatbelt-exec.c", import.meta.url),
          ),
          "-o",
          gatePath,
        ]);
        const intent = parseIsolationIntent({
          version: 1,
          owner: {
            kind: "workspace_command",
            commandId,
            runId,
            assignmentId,
            assignmentEpoch: 1,
          },
          target: {
            hostKey: state.hostKey,
            storeId: state.storeId,
            bootId: state.bootId,
            capabilityDigest: digest,
            workspace: { id: handle, generation: 1 },
          },
          policyDigest,
          authorityDigest: digest,
          policy: decision.policy,
          expiresAt: new Date(Date.now() + 10000).toISOString(),
        });
        const running = runWorkspaceWorkload({
          ...params,
          qualifiedCommand: qualifyDarwinWorkspaceCheck({
            root,
            state,
            reservation,
            intent,
            gate: await captureDarwinExecutableIdentity(gatePath),
            shell: await captureDarwinExecutableIdentity("/bin/bash"),
          }),
        });

        if (fixture === "cancelled") {
          await waitFor(() => existsSync(started), 3000);
          controller.abort();
        }
        const result = await running;

        assert.equal(
          result.exitCode,
          slow ? null : fixture === "failed_check" ? 1 : 0,
        );
        assert.equal(result.quiescence, "proved");
        assert.equal(
          state.isolation.getCommand(commandId)?.retirement_kind,
          "scope_empty",
        );
        assert.equal(
          (
            state.getReceipt(commandId)?.body as {
              workspaceProcessRetired?: boolean;
            }
          ).workspaceProcessRetired,
          true,
        );
        assert.equal(await readFile(sibling, "utf8"), "private sibling\n");
        if (slow) {
          assert.equal(await readFile(started, "utf8"), "started");
          assert.equal(
            result.processOutcome,
            fixture === "timeout" ? "timedOut" : "cancelled",
          );
          assert.equal(result.outputState, "unavailable");
          assert.deepEqual(result.objects, []);

          return;
        }
        if (fixture === "failed_check") {
          assert.equal(result.processOutcome, "exited");
          assert.equal(result.outputState, "unavailable");
          assert.deepEqual(result.objects, []);

          return;
        }
        if (fixture === "missing_artifact") {
          assert.equal(result.outputState, "unavailable");
          assert.deepEqual(result.objects, []);

          return;
        }
        assert.equal(result.outputState, "sealed");
        assert.equal(result.checkValidity, "valid");
        assert.equal(result.objects.length, 4);
        const artifactRef = result.objects.at(-1);

        assert.ok(artifactRef);
        const { stream } = await objects.read(artifactRef.objectId);
        const chunks: Buffer[] = [];

        for await (const chunk of stream) chunks.push(Buffer.from(chunk));
        assert.equal(Buffer.concat(chunks).toString("utf8"), "checks passed\n");
      } finally {
        state.close();
        await rm(root, { recursive: true, force: true });
      }
    },
  );
