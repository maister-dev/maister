import type { WorkspaceWorkloadRequest, WorkspaceWorkloadResult } from "../../../runtime/workspace-prepare";
import type { IsolationReservation } from "../../src/isolation-store";

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { release as osRelease } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import pino from "pino";

import { isolationCapabilityDigest, parseIsolationIntent, parseIsolationRetirement } from "../../../runtime/execution-isolation";
import { resolveIsolationPolicy } from "../../../runtime/isolation-access-policy";
import { WORKSPACE_FLOW_ASSET_DIRECTORY, WORKSPACE_INPUT_MANIFEST_NAME } from "../../../runtime/workspace-input-policy";
import {
  WORKSPACE_WORKLOAD_FILE,
  WORKSPACE_FLOW_SETUP_COMMAND,
  WORKSPACE_FLOW_SETUP_ID,
  WORKSPACE_RUN_OPERATION,
  workspaceCommandRequestDigest,
  workspaceEvidenceDigest,
  workspaceArtifactKey,
} from "../../../runtime/workspace-prepare";
import { captureDarwinExecutableIdentity } from "../../src/darwin-executable-identity";
import { qualifyDarwinWorkspaceCommand } from "../../scripts/isolation/darwin-workspace-command";
import {
  bootHost,
  fixtureIsolationCapability,
  fixtureSupervisorRelease,
  waitFor,
  type BootedHost,
} from "../../src/__tests__/_fixtures/boot-host";
import { EXECUTION_HOST_KEY_HEADER } from "../../../runtime/execution-host-address";
import { HOST_STATE_FILE, openHostState } from "../../src/host-state";
import { workspaceIsolationKey } from "../../src/isolation-store";
import { RuntimeEventPublisher } from "../../src/runtime-event-publisher";
import { RuntimeObjectRegistry } from "../../src/runtime-objects";
import {
  recoverWorkspaceWorkload,
  runWorkspaceWorkload,
} from "../../src/workspace-workload";
import { createDarwinOfflineWorktree } from "../fixtures/darwin-offline-acp";
import { compileDarwinBinary } from "./darwin-test-binaries";

const sha256 = (value: string): string =>
  createHash("sha256").update(value).digest("hex");

async function setupWorkspace(root: string) {
  const managed = join(root, ".maister", "managed-workspaces");
  const repositories = join(managed, "repositories");
  const runs = join(managed, "runs");

  await mkdir(repositories, { recursive: true, mode: 0o700 });
  await mkdir(runs, { mode: 0o700 });

  return createDarwinOfflineWorktree(repositories, join(runs, "checkout"));
}

async function installationWitnesses(root: string): Promise<string[]> {
  const files = await readdir(root, { recursive: true });

  return files.filter((file) => file.endsWith("/install-witness.txt")).map((file) => join(root, file));
}

for (const fixture of [
  "missing_driver",
  "qualified",
  "missing_artifact",
  "failed_check",
  "exit_42",
  "exit_143",
  "signal_term",
  "exit_125",
  "timeout",
  "cancelled",
  "owner_revoked",
  "offline_cli",
  "offline_gate",
  "offline_requirement",
  "unqualified_assets",
  "stream_overrun",
  "addressed_cli",
  "addressed_setup",
  "addressed_setup_failed",
  "addressed_setup_held",
  "addressed_setup_tampered",
  "addressed_missing_artifact",
  "addressed_cancel",
  "addressed_unavailable",
  "addressed_stale_capability",
  "addressed_expired_intent",
  "addressed_assets",
  "addressed_no_start",
  "addressed_missing_gate",
  "addressed_ambiguous",
  "addressed_output_rollback",
] as const)
  test(
    `IT-ISO-09: protected workspace command preserves the native owner and complete output boundary: ${fixture}`,
    { timeout: 15_000 },
    async () => {
      const root = await realpath(await mkdtemp("/tmp/ms-command."));
      const stateDir = join(root, "db");
      let state = openHostState({ stateDir });

      let host: BootedHost | undefined;

      try {
        const flowSetup = fixture.startsWith("addressed_setup");
        const workspace = flowSetup ? await setupWorkspace(root) : await createDarwinOfflineWorktree(root);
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
        const artifacts = fixture === "addressed_missing_artifact"
          ? [artifact, { id: "second", path: "second.txt" }]
          : [artifact];
        const sibling = join(root, "sibling.txt");
        const started = join(workspace.checkout, "check-started");
        const addressed = fixture.startsWith("addressed_");
        const assets = fixture === "unqualified_assets" || fixture === "addressed_assets";
        const slow = fixture === "timeout" || fixture === "cancelled" ||
          fixture === "addressed_cancel" || fixture === "owner_revoked";
        const plain =
          flowSetup || fixture === "offline_gate" || fixture === "offline_requirement";
        const workload =
          flowSetup ? "setup" : fixture === "offline_requirement"
            ? "requirementProbe"
            : fixture === "offline_cli" ||
              fixture === "addressed_cli" ||
              fixture === "addressed_missing_artifact" ||
              assets
              ? "cli"
              : "check";
        const declarationId =
          flowSetup ? WORKSPACE_FLOW_SETUP_ID : fixture === "offline_requirement"
            ? "probe:0"
            : fixture === "offline_gate"
              ? `gate:${workspaceEvidenceDigest(["fixture", "offline"])}`
              : `node:${workspaceEvidenceDigest("fixture")}`;
        const command = [
          `if { read -r value < ${JSON.stringify(sibling)}; }; then exit 91; fi`,
          'test "$( < offline-edit.txt )" = original || exit 92',
          'test -n "$XDG_CACHE_HOME" && test -d "$XDG_CACHE_HOME" || exit 95',
          'test ! -e "$XDG_CACHE_HOME/cache-entry" || exit 96',
          'printf cache-value > "$XDG_CACHE_HOME/cache-entry" || exit 97',
          'test "$(< "$XDG_CACHE_HOME/cache-entry")" = cache-value || exit 98',
          'printf "%s" "$XDG_CACHE_HOME" > command-cache-path',
          ...(slow
            ? ["printf started > check-started", "while :; do :; done"]
            : []),
          ...(plain
            ? [
                'test -n "$BASH_VERSION" || exit 93',
                'if /usr/bin/true; then exit 94; fi',
                "printf 'offline predicate passed\\n'",
              ]
            : ['printf \'{"ok":true}\\n\' > "$MAISTER_OUTPUT_FILE"']),
          ...(!plain && fixture !== "missing_artifact"
            ? ['printf "checks passed\\n" > "${MAISTER_OUTPUT_FILE%/*}/checks.txt"']
            : []),
          ...(fixture === "addressed_missing_artifact"
            ? ['test "$(< "${MAISTER_OUTPUT_FILE%/*}/checks.txt")" = "checks passed" || exit 99']
            : []),
          ...(assets
            ? ["printf started > check-started", 'test -d "$MAISTER_FLOW_DIR"']
            : []),
          ...(fixture === "stream_overrun"
            ? ['printf "%4194304s" ""; printf overflow >&2; while :; do :; done']
            : []),
          ...(fixture === "failed_check" ? ["exit 1"] : []),
          ...(fixture === "exit_42" ? ["exit 42"] : []),
          ...(fixture === "exit_143" ? ["exit 143"] : []),
          ...(fixture === "signal_term" ? ["kill -TERM $$"] : []),
          ...(fixture === "exit_125" ? ["exit 125"] : []),
        ].join("\n");
        const script = [
          '#!/bin/bash',
          `if { read -r value < ${JSON.stringify(sibling)}; }; then exit 91; fi`,
          `if { printf escaped > ${JSON.stringify(started)}; } 2>/dev/null; then exit 92; fi`,
          "printf installed >> install-witness.txt",
          ...(fixture === "addressed_setup_failed" ? ["exit 23"] : []),
        ].join("\n");
        const asset = `${WORKSPACE_FLOW_ASSET_DIRECTORY}/setup.sh`;
        const declarations = JSON.stringify([
          {
            id: declarationId,
            workload,
            command: flowSetup ? WORKSPACE_FLOW_SETUP_COMMAND : command,
            timeoutMs: fixture === "timeout" ? 2000 : 5000,
            ...(!plain && { structuredOutput: "jsonFile", artifacts }),
            ...((assets || flowSetup) && { flowAssets: true }),
            ...(flowSetup && { flowSetup: "sealed-revision" }),
          },
        ]);
        const manifest = JSON.stringify({
          version: 1,
          workspaceInputDigest: digest,
          files: [
            ...(flowSetup ? [{ path: asset, sha256: sha256(script), objectId: randomUUID() }] : []),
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
        if (flowSetup) {
          await mkdir(join(inputDirectory, WORKSPACE_FLOW_ASSET_DIRECTORY), { mode: 0o700 });
          await writeFile(join(inputDirectory, asset),
            fixture === "addressed_setup_tampered" ? "exit 0" : script,
            { mode: 0o400 });
        }
        state.recordWorkspaceInput(handle, 1, digest, "ownWorktree");
        state.recordWorkspaceMaterialization(handle, 1, inputDigest);
        assert.ok(process.arch === "arm64" || process.arch === "x64");
        const capability = {
          ...fixtureIsolationCapability(state),
          osVersion: osRelease(),
          arch: process.arch,
        };
        const commandCapability = {
          ...capability,
          profiles: capability.profiles.map((profile) => ({
            ...profile,
            workloadClass: "workspace_command" as const,
          })),
        };
        const capabilityDigest = addressed ? isolationCapabilityDigest(commandCapability) : digest;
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
            capabilityDigest,
            workspace: { id: handle, generation: 1 },
          },
          policyDigest,
          authorityDigest: digest,
          policy: decision.policy,
          expiresAt: new Date(Date.now() + (fixture === "addressed_expired_intent" ? -1000 : 10000)).toISOString(),
        });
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
            workload,
            declarationId,
            inputGeneration: 1,
            inputDigest,
            ...(!plain && { artifactKeys: artifacts.map(workspaceArtifactKey) }),
            ...(addressed && { isolationIntent: intent }),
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
          capabilityDigest,
          policyDigest,
          authorityDigest: digest,
          requestDigest,
          driver: "darwin_seatbelt",
          nextRetryAt: issuedAt,
        };

        if (!addressed) state.putReceipt(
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
          assert.equal(
            state.recordWorkspaceWorkloadProcess(
              commandId,
              process.pid,
              workspaceIsolationKey(workspace.checkout),
            ),
            false,
            "An unqualified process must not bypass a pending isolation reservation",
          );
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
        const verifierPath = join(root, "verifier");

        await Promise.all([
          compileDarwinBinary({
            source: new URL(
              "../../native/maister-seatbelt-exec.c",
              import.meta.url,
            ),
            output: gatePath,
          }),
          compileDarwinBinary({
            source: new URL(
              "../../native/maister-darwin-egress-peer.c",
              import.meta.url,
            ),
            output: verifierPath,
            flags: [
              "-Wall",
              "-Wextra",
              "-Werror",
              "-Wno-unused-function",
              "-lbsm",
            ],
          }),
        ]);
        const gate = await captureDarwinExecutableIdentity(gatePath);
        const verifier = await captureDarwinExecutableIdentity(verifierPath);
        const shell = await captureDarwinExecutableIdentity("/bin/bash");

        if (addressed) {
          const haltedGate = join(root, "halted-gate");
          if (fixture === "addressed_no_start")
            await rename(workspace.checkout, join(root, "missing-worktree"));
          if (fixture === "addressed_missing_gate")
            await rename(gatePath, haltedGate);

          if (fixture === "addressed_output_rollback") {
            const db = new DatabaseSync(join(root, "db", HOST_STATE_FILE));
            try {
              db.exec(`CREATE TRIGGER refuse_workspace_terminal
                BEFORE INSERT ON runtime_event_outbox
                WHEN json_extract(NEW.envelope_json, '$.eventType') = 'workspace.command.terminal'
                BEGIN SELECT RAISE(ABORT, 'fixture terminal refusal'); END;`);
            } finally {
              db.close();
            }
          }

          let launches = 0;
          let lostRetirement: string | undefined;
          const addressedHost = await bootHost({
            hostState: state,
            runtimeRoot: root,
            workspaceRoots: [root],
            installedRelease: await fixtureSupervisorRelease(root),
            verifiedIsolation: () => fixture === "addressed_stale_capability" ? capability : commandCapability,
            ...(fixture !== "addressed_unavailable" && {
              offlineWorkspaceCommand: {
                createCommand(input) {
                  launches++;
                  return qualifyDarwinWorkspaceCommand({
                    root, gate, shell, verifier, ...input,
                    // Drop proof after a real launch. Losing the gate binary
                    // before bootstrap now proves no_start unambiguously.
                    ...((fixture === "addressed_ambiguous" || fixture === "addressed_setup_held") && {
                      recordRetirement(evidence) {
                        lostRetirement = evidence.kind;
                        throw new Error("Injected loss of native retirement evidence");
                      },
                    }),
                  });
                },
              },
            }),
          });
          host = addressedHost;
          const headers = { [EXECUTION_HOST_KEY_HEADER]: state.hostKey };
          const route = `/v1/workspaces/${handle}/commands`;
          const send = (url: string, payload?: object) =>
            addressedHost.app.inject(payload
              ? { method: "POST", url, headers, payload }
              : { method: "GET", url, headers });
          const commandPath = `/v1/commands/${commandId}`;

          const accepted = await send(route, request);
          if (
            fixture === "addressed_unavailable" ||
            fixture === "addressed_stale_capability" ||
            fixture === "addressed_expired_intent"
          ) {
            assert.equal(accepted.statusCode, 202, accepted.body);
            await waitFor(() => state.getReceipt(commandId)?.phase === "rejected", 3000);
            const refused = (await send(commandPath)).json();
            assert.equal(refused.phase, "rejected");
            assert.equal(refused.refusal.details.reason, "isolation_unavailable");
            const retirement = parseIsolationRetirement(refused.isolationRetirement);
            assert.equal(retirement.reason, "no_start");
            assert.deepEqual(retirement.owner, intent.owner);
            assert.deepEqual(retirement.target, intent.target);
            assert.equal(retirement.evidenceDigest, state.isolation.getCommand(commandId)?.retirement_digest);
            assert.equal((await send(route, request)).headers["x-maister-command-replayed"], "true");
            assert.deepEqual((await send(commandPath)).json(), refused);
            assert.equal(state.runtimeEventsAfter(state.getRuntimeEventStreamId(), null).length, 1);

            const differentId = randomUUID();
            const foreignBoot = await send(route, {
              ...request,
              command: { ...request.command, id: differentId },
              payload: {
                ...request.payload,
                isolationIntent: {
                  ...intent,
                  owner: { ...intent.owner, commandId: differentId },
                  target: { ...intent.target, bootId: randomUUID() },
                },
              },
            });
            assert.equal(foreignBoot.statusCode, 409, foreignBoot.body);
            assert.equal(state.getReceipt(differentId), null);
            assert.equal(state.isolation.getCommand(differentId), null);
            assert.equal(existsSync(started), false);
            assert.equal(launches, 0);

            return;
          }
          assert.equal(accepted.statusCode, 202, accepted.body);
          if (flowSetup) {
            const tampered = fixture === "addressed_setup_tampered";
            await waitFor(() => state.getReceipt(commandId)?.eventId !== null, 3000);
            const response = await send(commandPath);
            const settled = response.json();
            const workspaceRoute = `/v1/workspaces/${handle}`;
            const owner = {
              kind: "workspaceOperation", hostKey: state.hostKey, workspaceHandle: handle,
              workspaceGeneration: 1, claimId: randomUUID(), fence: 1,
            };
            const dispositionId = randomUUID();
            const disposition = { generation: 1, disposition: "archive", quiescenceId: randomUUID() };
            const preserve = async () => {
              const accepted = await send(workspaceRoute + "/preserve", {
                workspaceProtocol: 1, owner, payload: disposition,
                command: { id: dispositionId, kind: "workspace.preserve", issuedAt },
              });
              assert.equal(accepted.statusCode, 202, accepted.body);
              await waitFor(() => state.getReceipt(dispositionId)?.eventId != null, 3000);

              return (await send(`/v1/commands/${dispositionId}`)).json();
            };
            assert.ok(state.stateDirReal);
            const installs = join(state.stateDirReal, "protected-flow-setup");
            if (fixture === "addressed_setup_held") {
              assert.equal(settled.phase, "indeterminate", response.body);
              assert.equal(state.isolation.getCommand(commandId)?.phase, "held");
              assert.equal((await preserve()).refusal.details.reason, "workspace_writer_active");
              const [witness] = await installationWitnesses(installs);
              assert.equal(await readFile(witness, "utf8"), "installed");
              return;
            }
            assert.equal(settled.phase, tampered ? "rejected" : "completed", response.body);
            assert.equal(parseIsolationRetirement(settled.isolationRetirement).reason, tampered ? "no_start" : "scope_empty");
            assert.equal(launches, tampered ? 0 : 1);
            assert.equal(existsSync(started), false);
            if (tampered) return;

            const failed = fixture === "addressed_setup_failed";
            assert.equal(settled.result.exitCode, failed ? 23 : 0);
            assert.equal(settled.result.outputState, failed ? "unavailable" : "sealed");
            assert.equal(settled.result.setupReused, undefined);
            assert.deepEqual(settled.result.objects, []);
            const witnesses = await installationWitnesses(installs);
            assert.equal(witnesses.length, 1);
            const [witness] = witnesses;
            const installation = dirname(dirname(witness));
            assert.equal(await readFile(witness, "utf8"), "installed");
            assert.equal(existsSync(join(installation, "complete")), !failed);
            assert.equal(existsSync(join(root, ".maister", "flow-setup")), false);

            assert.equal((await send(route, request)).headers["x-maister-command-replayed"], "true");
            assert.deepEqual((await send(commandPath)).json(), settled);
            const duplicateId = randomUUID();
            const duplicate = await send(route, {
              ...request,
              command: { ...request.command, id: duplicateId },
              payload: {
                ...request.payload,
                isolationIntent: { ...intent, owner: { ...intent.owner, commandId: duplicateId } },
              },
            });
            assert.equal(duplicate.statusCode, 202, duplicate.body);
            await waitFor(() => state.getReceipt(duplicateId)?.phase === "rejected", 3000);
            const duplicateReceipt = (await send(`/v1/commands/${duplicateId}`)).json();
            assert.equal(duplicateReceipt.refusal.details.reason, "workspace_setup_unavailable");
            assert.equal(parseIsolationRetirement(duplicateReceipt.isolationRetirement).reason, "no_start");
            assert.equal(await readFile(witness, "utf8"), "installed");
            assert.equal(launches, 1);

            let siblingWitness: string | undefined;
            if (!failed) {
              const next = { runId: randomUUID(), assignmentId: randomUUID() };
              const nextHandle = "ws_" + "b".repeat(32);
              const nextCommand = randomUUID();
              const secondRoot = join(root, "second");
              await mkdir(secondRoot, { mode: 0o700 });
              const second = await createDarwinOfflineWorktree(secondRoot);
              state.setFence(next.runId, next.assignmentId, 1);
              state.insertWorkspace({
                ...state.getWorkspace(handle)!,
                id: nextHandle,
                runId: next.runId,
                path: second.checkout,
                realPath: second.checkout,
                repoPath: second.repo,
                runDir: secondRoot,
              });
              await cp(inputDirectory, join(root, ".maister", "fixture", "runs", next.runId, "inputs", inputDigest), { recursive: true });
              state.recordWorkspaceInput(nextHandle, 1, digest, "ownWorktree");
              state.recordWorkspaceMaterialization(nextHandle, 1, inputDigest);

              const nextAccepted = await send(`/v1/workspaces/${nextHandle}/commands`, {
                ...request,
                command: { ...request.command, id: nextCommand },
                owner: { ...request.owner, ...next },
                payload: {
                  ...request.payload,
                  isolationIntent: {
                    ...intent,
                    owner: { ...intent.owner, ...next, commandId: nextCommand },
                    target: { ...intent.target, workspace: { id: nextHandle, generation: 1 } },
                  },
                },
              });
              assert.equal(nextAccepted.statusCode, 202, nextAccepted.body);
              await waitFor(() => state.getReceipt(nextCommand)?.eventId !== null, 3000);
              const nextReceipt = await send(`/v1/commands/${nextCommand}`);
              assert.equal(nextReceipt.json().phase, "completed", nextReceipt.body);
              assert.equal(nextReceipt.json().result.outputState, "sealed");
              assert.equal(launches, 2);
              siblingWitness = (await installationWitnesses(installs)).find((path) => path !== witness);
              assert.ok(siblingWitness);
              assert.equal(await readFile(siblingWitness, "utf8"), "installed");
            }

            const archive = await preserve();
            assert.equal(archive.phase, "completed", JSON.stringify(archive));
            assert.equal(await readFile(witness, "utf8"), "installed");
            const releaseId = randomUUID();
            const release = await addressedHost.app.inject({
              method: "DELETE", url: workspaceRoute, headers,
              payload: {
                workspaceProtocol: 1, owner,
                command: { id: releaseId, kind: "workspace.release", issuedAt },
                payload: { ...disposition, dispositionId, proof: archive.result.proof },
              },
            });
            assert.equal(release.statusCode, 202, release.body);
            await waitFor(() => state.getReceipt(releaseId)?.eventId != null, 3000);
            const released = await send(`/v1/commands/${releaseId}`);
            assert.equal(released.json().phase, "completed", released.body);
            assert.equal(existsSync(installation), false);
            assert.equal(existsSync(installation + ".mutex.sqlite"), false);
            assert.equal((await send(route, request)).headers["x-maister-command-replayed"], "true");
            assert.deepEqual((await send(commandPath)).json(), settled);
            assert.equal(launches, failed ? 1 : 2);

            if (siblingWitness) {
              assert.equal(await readFile(siblingWitness, "utf8"), "installed");
              await addressedHost.stop();
              host = undefined;
              const originalBoot = state.bootId;
              state.close();
              state = openHostState({ stateDir });
              assert.notEqual(state.bootId, originalBoot);
              host = await bootHost({
                hostState: state,
                runtimeRoot: root,
                workspaceRoots: [root],
                installedRelease: await fixtureSupervisorRelease(root),
              });
              const replay = await host.app.inject({ method: "POST", url: route, headers, payload: request });
              assert.equal(replay.headers["x-maister-command-replayed"], "true");
              const stored = await host.app.inject({ method: "GET", url: commandPath, headers });
              assert.deepEqual(stored.json(), settled);
              assert.equal(existsSync(installation), false);
              assert.equal(await readFile(siblingWitness, "utf8"), "installed");
            }
            return;
          }
          if (fixture === "addressed_output_rollback") {
            await waitFor(() => state.isolation.getCommand(commandId)?.phase === "held", 3000);
            assert.equal(state.getReceipt(commandId)?.phase, "accepted");
            const scope = state.isolation.getCommand(commandId);
            assert.equal(scope?.applied_digest, null);
            assert.equal(scope?.retirement_digest, null);
            assert.equal(state.runtimeEventsAfter(state.getRuntimeEventStreamId(), null).length, 0);
            assert.equal(launches, 1);

            return;
          }
          if (assets || fixture === "addressed_no_start" || fixture === "addressed_missing_gate") {
            await waitFor(() => state.getReceipt(commandId)?.phase === "rejected", 3000);
            const refused = (await send(commandPath)).json();
            assert.equal(refused.refusal.details.reason, "isolation_unavailable");
            const retirement = parseIsolationRetirement(refused.isolationRetirement);
            assert.equal(retirement.reason, "no_start");
            assert.equal(retirement.evidenceDigest, state.isolation.getCommand(commandId)?.retirement_digest);
            assert.equal(existsSync(started), false);
            assert.equal(launches, fixture === "addressed_missing_gate" ? 1 : 0);

            return;
          }
          if (fixture === "addressed_ambiguous") {
            await waitFor(() => state.getReceipt(commandId)?.eventId !== null, 3000);
            const interrupted = (await send(commandPath)).json();
            assert.equal(interrupted.phase, "indeterminate");
            assert.equal(interrupted.condition, "effect_unconfirmed");
            assert.equal(interrupted.isolationRetirement, undefined);
            assert.equal(state.isolation.getCommand(commandId)?.phase, "held");
            assert.equal(state.isolation.getCommand(commandId)?.retirement_kind, null);
            assert.equal(lostRetirement, "scope_empty");
            const heldReceipt = state.getReceipt(commandId);

            assert.ok(heldReceipt);
            assert.equal(await recoverWorkspaceWorkload(heldReceipt, 1, state.isolation), null);
            assert.equal((await send(route, request)).headers["x-maister-command-replayed"], "true");
            assert.deepEqual((await send(commandPath)).json(), interrupted);
            assert.equal(launches, 1);
            for (const isolationIntent of [undefined, intent]) {
              const id = randomUUID();
              const fresh = {
                ...request,
                command: { ...request.command, id },
                payload: {
                  ...request.payload,
                  isolationIntent: isolationIntent && {
                    ...isolationIntent,
                    owner: { ...isolationIntent.owner, commandId: id },
                  },
                },
              };
              const blocked = await send(route, fresh);
              assert.equal(blocked.statusCode, 409, blocked.body);
              assert.equal(blocked.json().details.reason, "workspace_in_use");
              assert.equal(state.getReceipt(id), null);
            }

            return;
          }
          if (fixture === "addressed_cancel") {
            await waitFor(() => existsSync(started), 3000);
            assert.equal((await send(route, request)).headers["x-maister-command-replayed"], "true");
            assert.equal(launches, 1);
            const cancelId = randomUUID();
            const cancelled = await send(`${route}/${commandId}/cancel`, {
              workspaceProtocol: 1,
              command: { id: cancelId, kind: "workspace.cancel", issuedAt: new Date().toISOString() },
              owner: request.owner,
              payload: { generation: 1 },
            });
            assert.equal(cancelled.statusCode, 202, cancelled.body);
            await waitFor(() => state.getReceipt(cancelId)?.phase === "completed", 3000);
            const cancellation = (await send(`/v1/commands/${cancelId}`)).json();
            assert.deepEqual(cancellation.result, { targetCommandId: commandId, quiescence: "proved", objects: [] });
          }
          await waitFor(() => state.getReceipt(commandId)?.phase === "completed", 3000);
          const settled = (await send(commandPath)).json<{
            eventId: string;
            result: WorkspaceWorkloadResult;
            isolationRetirement: unknown;
          }>();
          assert.equal(settled.result.quiescence, "proved");
          assert.equal(settled.result.processOutcome, fixture === "addressed_cancel" ? "cancelled" : "exited");
          assert.equal(settled.result.outputState, fixture === "addressed_cli" ? "sealed" : "unavailable");
          assert.equal(settled.result.objects.length, fixture === "addressed_cli" ? 4 : 0);
          const scope = state.isolation.getCommand(commandId);
          assert.ok(scope);
          assert.equal(scope.retirement_kind, "scope_empty");
          const retirement = parseIsolationRetirement(settled.isolationRetirement);
          assert.equal(retirement.reason, "scope_empty");
          assert.equal(retirement.executionId, scope.execution_id);
          assert.equal(retirement.evidenceDigest, scope.retirement_digest);
          assert.equal(settled.result.isolationApplied?.executionId, scope.execution_id);
          assert.equal(scope.applied_digest, workspaceEvidenceDigest(settled.result.isolationApplied));
          if (fixture === "addressed_cli") {
            const artifactRef = settled.result.objects.at(-1);
            assert.ok(artifactRef);
            const content = await send(`/runtime-objects/${artifactRef.objectId}/content`);
            assert.equal(content.statusCode, 200, content.body);
            assert.equal(content.body, "checks passed\n");

            const events = state.runtimeEventsAfter(state.getRuntimeEventStreamId(), null);
            assert.equal(events.at(-1)?.eventId, settled.eventId);
            assert.deepEqual(events.slice(0, -1).map(({ envelope }) => envelope.eventType),
              Array.from({ length: 4 }, () => "runtime_object.available"));
          }
          if (fixture === "addressed_missing_artifact") {
            assert.equal(settled.result.exitCode, 0);
            assert.equal(await readFile(sibling, "utf8"), "private sibling\n");
            assert.equal(settled.result.checkValidity, "unavailable");
            assert.deepEqual(settled.result.objects, []);
            assert.deepEqual(state.runtimeObjectsByState("pending", "", 10), []);
            assert.deepEqual(state.runtimeObjectsByState("available", "", 10), []);
            const events = state.runtimeEventsAfter(state.getRuntimeEventStreamId(), null);
            assert.deepEqual(events.map(({ eventId }) => eventId), [settled.eventId]);
          }
          assert.equal((await send(route, request)).headers["x-maister-command-replayed"], "true");
          assert.deepEqual((await send(commandPath)).json(), settled);
          assert.equal(launches, 1);
          const changedIntent = {
            ...request,
            payload: { ...request.payload, isolationIntent: { ...intent, authorityDigest: sha256("changed") } },
          };
          const mismatch = await send(route, changedIntent);
          assert.equal(mismatch.statusCode, 409);
          assert.equal(mismatch.json().details.reason, "command_digest_mismatch");

          return;
        }

        let capabilityCurrent = true;
        const running = runWorkspaceWorkload({
          ...params,
          qualifiedCommand: qualifyDarwinWorkspaceCommand({
            root,
            state,
            reservation,
            intent,
            gate,
            shell,
            verifier,
            assertCapability() {
              if (!capabilityCurrent) throw new Error("Fixture revoked command authority");
            },
          }),
        });

        if (fixture === "unqualified_assets") {
          await assert.rejects(running, {
            details: { reason: "isolation_unavailable" },
          });
          assert.equal(state.isolation.getCommand(commandId)?.phase, "pending");
          assert.equal(existsSync(started), false);

          return;
        }

        if (fixture === "cancelled" || fixture === "owner_revoked") {
          await waitFor(() => existsSync(started), 3000);
          if (fixture === "cancelled") controller.abort();
          else capabilityCurrent = false;
        }
        if (fixture === "exit_125") {
          const exit125Result = await running;

          assert.equal(exit125Result.exitCode, 125);
          assert.equal(exit125Result.signal, null);
          assert.equal(
            state.isolation.getCommand(commandId)?.phase,
            "retired",
          );
          assert.equal(
            state.isolation.getCommand(commandId)?.retirement_kind,
            "scope_empty",
          );
          assert.equal(
            state.isolation.hasWorkspaceHold(
              workspaceIsolationKey(workspace.checkout),
            ),
            false,
          );

          return;
        }
        const result = await running;

        assert.equal(
          result.exitCode,
          slow || fixture === "stream_overrun" || fixture === "signal_term"
            ? null
            : fixture === "failed_check"
              ? 1
              : fixture === "exit_42"
                ? 42
                : fixture === "exit_143"
                  ? 143
                  : 0,
        );
        assert.equal(
          result.signal,
          fixture === "signal_term"
            ? "SIGTERM"
            : slow || fixture === "stream_overrun"
              ? "SIGKILL"
              : null,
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
        const cache = await readFile(join(workspace.checkout, "command-cache-path"), "utf8");
        assert.ok(cache.startsWith(join(root, "check.")));
        assert.equal(existsSync(cache), false);
        if (slow) {
          assert.equal(await readFile(started, "utf8"), "started");
          assert.equal(
            result.processOutcome,
            fixture === "timeout" ? "timedOut" :
              fixture === "owner_revoked" ? "interrupted" : "cancelled",
          );
          if (fixture === "owner_revoked") assert.equal(params.signal.aborted, false);
          assert.equal(result.outputState, "unavailable");
          assert.deepEqual(result.objects, []);

          return;
        }
        if (
          fixture === "failed_check" ||
          fixture === "exit_42" ||
          fixture === "exit_143" ||
          fixture === "signal_term"
        ) {
          assert.equal(
            result.processOutcome,
            fixture === "signal_term" ? "signalled" : "exited",
          );
          assert.equal(result.outputState, "unavailable");
          assert.deepEqual(result.objects, []);

          return;
        }
        if (fixture === "missing_artifact" || fixture === "stream_overrun") {
          assert.equal(
            result.outputState,
            fixture === "stream_overrun" ? "truncated" : "unavailable",
          );
          assert.equal(result.checkValidity, "unavailable");
          assert.deepEqual(result.objects, []);

          return;
        }
        assert.equal(result.outputState, "sealed");
        assert.equal(result.checkValidity, plain ? "notRequested" : "valid");
        assert.equal(result.objects.length, plain ? 2 : 4);
        const outputRef = plain ? result.objects[0] : result.objects.at(-1);

        assert.ok(outputRef);
        const { stream } = await objects.read(outputRef.objectId);
        const chunks: Buffer[] = [];

        for await (const chunk of stream) chunks.push(Buffer.from(chunk));
        assert.equal(
          Buffer.concat(chunks).toString("utf8"),
          plain ? "offline predicate passed\n" : "checks passed\n",
        );
      } finally {
        await host?.stop();
        state.close();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

test("R2-14: observeCommandTerminal accepts CE125\\n worker exit proof while refusing bare C + status 125 gate refusal", async () => {
  const { observeCommandTerminal } = await import(
    "../../scripts/isolation/darwin-launch-channels"
  );
  const root = await realpath(await mkdtemp("/tmp/ms-r2-14."));

  try {
    const uid = process.geteuid?.() ?? 0;
    const worker125 = join(root, "worker-125");
    const gateRefusal = join(root, "gate-125");

    await writeFile(worker125, "CE125\n", { mode: 0o600 });
    await writeFile(gateRefusal, "C", { mode: 0o600 });

    const observed = await observeCommandTerminal(worker125, uid, {
      pid: null,
      exitCode: 125,
      signal: null,
    });

    assert.equal(observed.workerExitCode, 125);
    assert.equal(observed.workerSignal, undefined);

    await assert.rejects(
      observeCommandTerminal(gateRefusal, uid, {
        pid: null,
        exitCode: 125,
        signal: null,
      }),
      /lacks a matching worker exit witness/u,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
