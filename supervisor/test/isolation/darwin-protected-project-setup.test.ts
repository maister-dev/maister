import type {
  IsolationCapability,
  IsolationIntent,
} from "../../../runtime/execution-isolation";
import type { ProjectSetup } from "../../../runtime/execution-host-project-operation";
import type { EffectiveIsolationPolicy } from "../../../runtime/isolation-access-policy";
import type { ProtectedProjectSetupDriver } from "../../src/protected-project-setup";

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { release } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { promisify } from "node:util";

import Fastify from "fastify";

import { EXECUTION_HOST_KEY_HEADER } from "../../../runtime/execution-host-address";
import { registerWorkloadProjectBindings } from "../../src/workload-project-bindings";
import { isolationCapabilityDigest } from "../../../runtime/execution-isolation";
import {
  projectLookup,
  projectReceiptDigest,
  readProjectReceipt,
  setupMaterialKey,
  setupOperationDigest,
  setupResourceKey,
} from "../../../runtime/execution-host-project-operation";
import { isolationPolicyDigest } from "../../../runtime/isolation-access-policy";
import {
  captureDarwinExecutableIdentity,
  startDarwinIsolationProbe,
} from "../../scripts/isolation/darwin-launch";
import { openHostState } from "../../src/host-state";
import { stageProjectInput } from "../../src/managed-project-input";
import { applyProtectedProjectSetup } from "../../src/project-dependency-setup";

import { compileDarwinBinary } from "./darwin-test-binaries";

const execute = promisify(execFile);
const digest = (value: string | Buffer): string =>
  createHash("sha256").update(value).digest("hex");
const fixtureHash = "d".repeat(64);
const waitForApproval = `
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
const gate = process.argv[2];
process.stdout.write("setup-waiting\\n");
while (readFileSync(gate, "utf8") !== "allowed") await delay(20);
const result = spawnSync("/bin/sh", ["./setup.sh"], { stdio: "inherit" });
process.exitCode = result.status ?? 1;
`;

test(
  "IT-ISO-10 protected project setup retains one install and an ambiguous hold across reopen",
  { timeout: 45_000 },
  async () => {
    assert.ok(process.arch === "arm64" || process.arch === "x64");
    const root = await realpath(await mkdtemp("/tmp/ms-setup."));
    const stateDir = join(root, "state");
    let state = openHostState({ stateDir });
    const reopenState = () => {
      state.close();
      state = openHostState({ stateDir });
    };
    const gate = join(root, "gate");
    const verifier = join(root, "verify");
    const entry = join(root, "entry.mjs");
    const barrier = join(root, "barrier");
    const profilePath = join(root, "setup.sb");
    const forbidden = join(root, "sibling.txt");
    let retirementUncertain = false;
    let delayRelease = false;
    let delayResult = false;
    let activeClaim: ProjectSetup;

    try {
      state.applyProjectBinding({
        kind: "install",
        projectId: "project-a",
        repositoryId: "project-a",
        sourceRevision: "2",
        revision: "1",
        digest: fixtureHash,
        locator: "https://git.example.invalid/team/project.git",
        ref: "refs/heads/main",
      });
      let capability: IsolationCapability = {
        version: 1,
        hostKey: state.hostKey,
        storeId: state.storeId,
        bootId: state.bootId,
        build: "setup-fixture",
        os: "darwin",
        osVersion: release(),
        arch: process.arch,
        driver: "darwin_seatbelt",
        driverVersion: "fixture",
        profiles: [
          {
            workloadClass: "project_setup",
            workspace: "none",
            network: "none",
            hardLimits: [],
          },
        ],
      };
      const node = await captureDarwinExecutableIdentity(process.execPath);

      await Promise.all([
        writeFile(entry, waitForApproval, { mode: 0o600 }),
        writeFile(barrier, "", { mode: 0o600 }),
        compileDarwinBinary({
          source: new URL(
            "../../native/maister-seatbelt-exec.c",
            import.meta.url,
          ),
          output: gate,
        }),
        compileDarwinBinary({
          source: new URL(
            "../../native/maister-darwin-egress-peer.c",
            import.meta.url,
          ),
          output: verifier,
          flags: [
            "-Wall",
            "-Wextra",
            "-Werror",
            "-Wno-unused-function",
            "-lbsm",
          ],
        }),
      ]);
      const script = `#!/bin/sh\nif (printf escaped > '${forbidden}') 2>/dev/null; then exit 1; fi\nif (cat '${join(stateDir, "state.sqlite")}' >/dev/null 2>&1); then exit 1; fi\nprintf installed >> installed.txt\n`;
      const content = Buffer.from(
        JSON.stringify([
          {
            path: "setup.sh",
            bytes: Buffer.from(script).toString("base64"),
            executable: true,
          },
        ]),
      );
      const operationId = randomUUID();
      const deadline = new Date(Date.now() + 30_000).toISOString();
      const setup = {
        operationId,
        projectId: "project-a",
        storeId: state.storeId,
        hostId: "setup-host",
        authorityDigest: fixtureHash,
        grantRevision: "1",
        sourceRevision: "2",
        installGeneration: 1,
        trustRevision: 1,
        deadline,
        physicalKey: setupResourceKey("project-a", "cap"),
        scriptDigest: digest(script),
        packageId: "fixture",
        memberId: "member",
        memberRef: "cap",
        runnerDigest: fixtureHash,
        projection: {
          objectId: operationId,
          byteLength: content.length,
          sha256: digest(content),
        },
      };
      const material = { ...setup, materialKey: setupMaterialKey(setup) };
      const ordinaryClaim: ProjectSetup = {
        ...material,
        requestDigest: setupOperationDigest(material),
      };

      await stageProjectInput(
        state.stateDirReal!,
        ordinaryClaim.projection,
        content,
      );
      const policy: EffectiveIsolationPolicy = {
        version: 1,
        workspace: "none",
        network: "none",
        destinationIds: [],
        serviceIds: [],
        toolIds: [],
        mcpIds: [],
        readOnlyRootIds: [],
        writableRootIds: [],
        hardLimits: [],
        limits: {
          timeoutMs: 12_000,
          memoryBytes: 1_073_741_824,
          cpuMillicores: 1000,
          processes: 16,
        },
      };
      const intent: IsolationIntent = {
        version: 1,
        policy,
        policyDigest: isolationPolicyDigest(policy),
        authorityDigest: fixtureHash,
        owner: {
          kind: "project_setup",
          operationId,
          scope: { kind: "project", projectId: ordinaryClaim.projectId },
        },
        target: {
          hostKey: state.hostKey,
          storeId: state.storeId,
          bootId: state.bootId,
          capabilityDigest: isolationCapabilityDigest(capability),
          workspace: null,
        },
        expiresAt: deadline,
      };

      const claim: ProjectSetup = {
        ...material,
        requestDigest: setupOperationDigest({
          ...material,
          isolationIntent: intent,
        }),
      };

      assert.notEqual(claim.requestDigest, ordinaryClaim.requestDigest);
      activeClaim = claim;

      await assert.rejects(
        applyProtectedProjectSetup(state, claim, intent, undefined),
        /driver is unavailable/,
      );
      const foreign = {
        ...intent,
        owner: {
          ...intent.owner,
          scope: { kind: "project" as const, projectId: "project-b" },
        },
      } as IsolationIntent;
      let runs = 0;
      let materialDirectory = "";
      const driver: ProtectedProjectSetupDriver = {
        readCurrentCapability: () => capability,
        async run({
          directory,
          timeoutMs,
          signal,
          register,
          assertReleaseAuthority,
        }) {
          runs++;
          const runStartedAt = performance.now();
          materialDirectory = directory.realPath;
          await writeFile(
            profilePath,
            [
              "(version 1)",
              "(allow default)",
              "(deny network*)",
              `(deny file-read* (literal ${JSON.stringify(join(stateDir, "state.sqlite"))}))`,
              `(deny file-write* (require-not (subpath ${JSON.stringify(directory.realPath)})))`,
            ].join("\n"),
            { mode: 0o600 },
          );
          signal.throwIfAborted();
          const probe = await startDarwinIsolationProbe({
            gatePath: gate,
            fixtureRoot: root,
            workingDirectory: directory.realPath,
            profilePath,
            executable: node.path,
            executableIdentity: node,
            args: [entry, barrier],
            mode: { kind: "developer" },
            timeoutMs,
          });

          const stop = () => probe.stop();

          signal.addEventListener("abort", stop, { once: true });
          if (signal.aborted) stop();

          let primaryError: unknown;
          let failed = false;

          try {
            await probe.waitForOutput(/setup-waiting/u);
            await assert.rejects(
              readFile(join(directory.realPath, "installed.txt")),
              { code: "ENOENT" },
            );
            assert.equal(
              state.projectOperations.lookup(activeClaim)?.phase,
              "accepted",
            );
            const pid = probe.gatePid;

            assert.ok(pid);
            const { stdout } = await execute(
              verifier,
              ["monitor", String(pid)],
              { env: {} },
            );
            const scopeKey = stdout.trim().split(" ")[1];

            register({ driver: "darwin_seatbelt", scopeKey, monitorPid: pid });
            // Model synchronous launch overhead before abort listeners can run.
            if (delayRelease) {
              const remainingMs = Math.max(
                1,
                Math.ceil(runStartedAt + timeoutMs - performance.now()) + 100,
              );

              Atomics.wait(
                new Int32Array(new SharedArrayBuffer(4)),
                0,
                0,
                remainingMs,
              );
            }
            try {
              assertReleaseAuthority();
            } catch (error) {
              stop();
              await probe.waitForRetirement();
              throw error;
            }
            await writeFile(barrier, "allowed");
            const retired = await probe.waitForRetirement();

            assert.equal(retired.retired, true);
            if (delayResult) {
              signal.removeEventListener("abort", stop);
              if (!signal.aborted) {
                await new Promise<void>((resolve) => {
                  signal.addEventListener("abort", () => resolve(), {
                    once: true,
                  });
                });
              }
              assert.equal(signal.aborted, true);
              assert.equal(retired.exitCode, 0);
            }

            return {
              scopeKey,
              exitCode: retired.exitCode!,
              retirementDigest: digest(JSON.stringify(retired)),
            };
          } catch (error) {
            primaryError = error;
            failed = true;
            throw error;
          } finally {
            signal.removeEventListener("abort", stop);
            try {
              await probe.dispose();
            } catch (error) {
              retirementUncertain = true;
              if (failed) {
                throw new AggregateError(
                  [primaryError, error],
                  "Darwin project setup execution and disposal failed",
                  { cause: primaryError },
                );
              }
              throw error;
            }
          }
        },
      };

      await assert.rejects(
        applyProtectedProjectSetup(
          state,
          {
            ...claim,
            requestDigest: setupOperationDigest({
              ...claim,
              isolationIntent: foreign,
            }),
          },
          foreign,
          driver,
        ),
        /does not match operation ownership/,
      );
      const foreignHost = {
        ...intent,
        target: { ...intent.target, hostKey: "other-host" },
      } as IsolationIntent;

      await assert.rejects(
        applyProtectedProjectSetup(
          state,
          {
            ...claim,
            requestDigest: setupOperationDigest({
              ...claim,
              isolationIntent: foreignHost,
            }),
          },
          foreignHost,
          driver,
        ),
        /is unavailable/,
      );
      assert.equal(runs, 0);
      assert.equal(state.projectOperations.lookup(claim), null);

      const sendSetup = async (
        routeDriver?: ProtectedProjectSetupDriver,
        requestIntent: IsolationIntent | null = intent,
        requestDigest = claim.requestDigest,
        claimOverrides: Partial<ProjectSetup> = {},
      ) => {
        const app = Fastify();

        registerWorkloadProjectBindings(
          app,
          state,
          () => undefined,
          root,
          routeDriver,
        );
        try {
          return await app.inject({
            method: "POST",
            url: "/v1/projects/project-a/setup",
            headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
            payload: {
              ...claim,
              ...claimOverrides,
              requestDigest,
              ...(requestIntent && { isolationIntent: requestIntent }),
            },
          });
        } finally {
          await app.close();
        }
      };

      const legacyProtected = await sendSetup(
        driver,
        intent,
        ordinaryClaim.requestDigest,
      );

      assert.equal(legacyProtected.statusCode, 400, legacyProtected.body);
      assert.equal(state.projectOperations.lookup(claim), null);
      const unavailable = await sendSetup();

      assert.equal(unavailable.statusCode, 409, unavailable.body);
      assert.equal(unavailable.json().reason, "isolation_unavailable");
      assert.equal(state.projectOperations.lookup(claim), null);
      const lostReply = await sendSetup(driver);

      assert.equal(lostReply.statusCode, 202, lostReply.body);
      const stripped = await sendSetup(undefined, null);

      assert.equal(stripped.statusCode, 400, stripped.body);
      const downgrade = await sendSetup(
        undefined,
        null,
        ordinaryClaim.requestDigest,
      );

      assert.equal(downgrade.statusCode, 409, downgrade.body);
      const receipt = state.projectOperations.lookup(claim);
      const retiredScope = state.isolation.getOperation(operationId);

      assert.equal(receipt?.phase, "completed");
      assert.equal(
        receipt.isolationApplied?.executionId,
        retiredScope?.execution_id,
      );
      assert.equal(receipt.isolationRetirement?.reason, "scope_empty");
      assert.deepEqual(readProjectReceipt(lostReply.json()), receipt);
      const { isolationApplied: _applied, ...completedWithoutApplication } =
        receipt;

      assert.throws(
        () => readProjectReceipt(completedWithoutApplication),
        /requires applied isolation evidence/,
      );
      assert.throws(
        () =>
          readProjectReceipt({
            ...receipt,
            isolationRetirement: {
              ...receipt.isolationRetirement,
              observedAt: new Date(0).toISOString(),
            },
          }),
        /disagrees with the applied scope/,
      );
      assert.equal(retiredScope?.retirement_kind, "scope_empty");
      const installedPath = join(materialDirectory, "installed.txt");

      assert.equal(await readFile(installedPath, "utf8"), "installed");
      assert.equal(runs, 1);

      reopenState();
      assert.equal(state.storeId, intent.target.storeId);
      assert.notEqual(state.bootId, intent.target.bootId);
      assert.deepEqual(state.isolation.getOperation(operationId), retiredScope);
      const replay = await sendSetup();

      assert.equal(replay.statusCode, 202, replay.body);
      assert.deepEqual(replay.json(), receipt);
      const changedDeadline = new Date(Date.parse(deadline) + 1).toISOString();
      const changedIntent = { ...intent, expiresAt: changedDeadline };
      const changedExpiry = await sendSetup(undefined, changedIntent);

      assert.equal(changedExpiry.statusCode, 400, changedExpiry.body);
      const rehashed = await sendSetup(
        undefined,
        changedIntent,
        setupOperationDigest({
          ...material,
          deadline: changedDeadline,
          isolationIntent: changedIntent,
        }),
        { deadline: changedDeadline },
      );

      assert.equal(rehashed.statusCode, 409, rehashed.body);
      assert.equal(runs, 1);
      assert.equal(await readFile(installedPath, "utf8"), "installed");

      capability = { ...capability, bootId: state.bootId };
      await assert.rejects(readFile(forbidden), { code: "ENOENT" });

      for (const installGeneration of [2, 3]) {
        const interruptedId = randomUUID();
        const interruptedClaim = {
          ...claim,
          operationId: interruptedId,
          installGeneration,
          projection: { ...claim.projection, objectId: interruptedId },
        };
        const nextMaterial = {
          ...interruptedClaim,
          materialKey: setupMaterialKey(interruptedClaim),
        };
        const nextIntent: IsolationIntent = {
          ...intent,
          target: {
            ...intent.target,
            bootId: state.bootId,
            capabilityDigest: isolationCapabilityDigest(capability),
          },
          owner: {
            kind: "project_setup",
            scope: { kind: "project", projectId: claim.projectId },
            operationId: interruptedId,
          },
        };

        await stageProjectInput(
          state.stateDirReal!,
          nextMaterial.projection,
          content,
        );
        const shortPolicy = {
          ...policy,
          limits: { ...policy.limits, timeoutMs: 4_000 },
        };
        const shortIntent = {
          ...nextIntent,
          policy: shortPolicy,
          policyDigest: isolationPolicyDigest(shortPolicy),
        };
        const nextClaim = {
          ...nextMaterial,
          requestDigest: setupOperationDigest({
            ...nextMaterial,
            isolationIntent: shortIntent,
          }),
        };

        await writeFile(barrier, "waiting");
        activeClaim = nextClaim;
        delayResult = installGeneration === 2;
        delayRelease = installGeneration === 3;

        if (delayResult) {
          const timedOut = await applyProtectedProjectSetup(
            state,
            nextClaim,
            shortIntent,
            driver,
          );

          assert.equal(timedOut.phase, "rejected");
          assert.equal(
            state.isolation.getOperation(interruptedId)?.retirement_kind,
            "scope_empty",
          );
          assert.deepEqual(
            await applyProtectedProjectSetup(
              state,
              nextClaim,
              shortIntent,
              driver,
            ),
            timedOut,
          );
          assert.equal(runs, 2);
          continue;
        }

        await assert.rejects(
          applyProtectedProjectSetup(state, nextClaim, shortIntent, driver),
          /is unavailable/,
        );
        const heldScope = state.isolation.getOperation(interruptedId);

        assert.equal(heldScope?.phase, "held");
        const ambiguous = state.projectOperations.lookup(nextClaim);

        assert.equal(ambiguous?.phase, "indeterminate");

        reopenState();
        assert.deepEqual(
          state.isolation.getOperation(interruptedId),
          heldScope,
        );
        assert.deepEqual(
          await applyProtectedProjectSetup(
            state,
            nextClaim,
            shortIntent,
            driver,
          ),
          ambiguous,
        );
        assert.equal(runs, 3);
        assert.equal(await readFile(barrier, "utf8"), "waiting");
        await assert.rejects(
          readFile(join(materialDirectory, "installed.txt")),
          { code: "ENOENT" },
        );
      }

      const app = Fastify();

      registerWorkloadProjectBindings(app, state, () => undefined, root);
      try {
        // An unretired held setup operation cannot be retired via /non-run-commands/:id/retire
        const heldOp = state.isolation.getOperation(activeClaim.operationId);

        if (heldOp && heldOp.phase === "held") {
          const heldRetire = await app.inject({
            method: "POST",
            url: `/non-run-commands/${activeClaim.operationId}/retire`,
            headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
            payload: {
              ...projectLookup(activeClaim),
              appliedDigest: projectReceiptDigest(
                readProjectReceipt({
                  ...projectLookup(activeClaim),
                  phase: "indeterminate",
                }),
              ),
            },
          });

          assert.equal(heldRetire.statusCode, 409, heldRetire.body);
        }

        const url = "/non-run-commands/" + operationId;
        const headers = { [EXECUTION_HOST_KEY_HEADER]: state.hostKey };
        const getReceipt = () =>
          app.inject({
            method: "GET",
            url,
            headers: {
              ...headers,
              "x-maister-project-host": claim.hostId,
              "x-maister-project-store": claim.storeId,
              "x-maister-project-request": claim.requestDigest,
            },
          });
        const fetched = await getReceipt();

        assert.equal(fetched.statusCode, 200, fetched.body);
        assert.deepEqual(readProjectReceipt(fetched.json()), receipt);
        const retired = await app.inject({
          method: "POST",
          url: url + "/retire",
          headers,
          payload: {
            ...projectLookup(claim),
            appliedDigest: projectReceiptDigest(receipt),
          },
        });

        assert.equal(retired.statusCode, 200, retired.body);
        const compacted = await getReceipt();

        assert.equal(compacted.statusCode, 200, compacted.body);
        assert.deepEqual(readProjectReceipt(compacted.json()), {
          ...projectLookup(claim),
          phase: "retired",
          isolationRetirement: receipt.isolationRetirement,
        });
      } finally {
        await app.close();
      }

      // Pre-effect refusal when project binding is removed before setup runs
      capability = { ...capability, bootId: state.bootId };
      state.applyProjectBinding({
        kind: "remove",
        projectId: "project-a",
        repositoryId: "project-a",
        revision: "1",
        digest: fixtureHash,
      });
      const unboundId = randomUUID();
      const unboundMaterial = {
        ...setup,
        operationId: unboundId,
        installGeneration: 4,
        projection: { ...setup.projection, objectId: unboundId },
        materialKey: setupMaterialKey({
          ...setup,
          operationId: unboundId,
          installGeneration: 4,
          projection: { ...setup.projection, objectId: unboundId },
        }),
      };
      const unboundIntent: IsolationIntent = {
        ...intent,
        owner: {
          kind: "project_setup",
          operationId: unboundId,
          scope: { kind: "project", projectId: "project-a" },
        },
        target: {
          ...intent.target,
          bootId: state.bootId,
          capabilityDigest: isolationCapabilityDigest(capability),
        },
      };
      const unboundClaim: ProjectSetup = {
        ...unboundMaterial,
        requestDigest: setupOperationDigest({
          ...unboundMaterial,
          isolationIntent: unboundIntent,
        }),
      };

      await stageProjectInput(
        state.stateDirReal!,
        unboundMaterial.projection,
        content,
      );
      await assert.rejects(
        applyProtectedProjectSetup(state, unboundClaim, unboundIntent, driver),
        /active binding/,
      );
      assert.equal(runs, 3);
      assert.equal(state.projectOperations.lookup(unboundClaim), null);
    } finally {
      state.close();
      if (!retirementUncertain)
        await rm(root, { recursive: true, force: true });
    }
  },
);

test("rejectSetup atomically rolls back isolation retirement when receipt update fails and commits both together on success", async () => {
  assert.ok(process.arch === "arm64" || process.arch === "x64");
  const root = await realpath(await mkdtemp("/tmp/ms-setup-atomic."));
  const stateDir = join(root, "state");
  const state = openHostState({ stateDir });
  const rawDb = new DatabaseSync(join(stateDir, "state.sqlite"));

  try {
    state.applyProjectBinding({
      kind: "install",
      projectId: "project-a",
      repositoryId: "project-a",
      sourceRevision: "2",
      revision: "1",
      digest: fixtureHash,
      locator: "https://git.example.invalid/team/project.git",
      ref: "refs/heads/main",
    });
    const capability: IsolationCapability = {
      version: 1,
      hostKey: state.hostKey,
      storeId: state.storeId,
      bootId: state.bootId,
      build: "setup-atomic-fixture",
      os: "darwin",
      osVersion: release(),
      arch: process.arch,
      driver: "darwin_seatbelt",
      driverVersion: "fixture",
      profiles: [
        {
          workloadClass: "project_setup",
          workspace: "none",
          network: "none",
          hardLimits: [],
        },
      ],
    };
    const capabilityDigest = isolationCapabilityDigest(capability);
    const policy: EffectiveIsolationPolicy = {
      version: 1,
      workspace: "none",
      network: "none",
      destinationIds: [],
      serviceIds: [],
      toolIds: [],
      mcpIds: [],
      readOnlyRootIds: [],
      writableRootIds: [],
      hardLimits: [],
      limits: {
        timeoutMs: 12_000,
        memoryBytes: 1_073_741_824,
        cpuMillicores: 1000,
        processes: 16,
      },
    };
    const script = "#!/bin/sh\nexit 1\n";
    const content = Buffer.from(
      JSON.stringify([
        {
          path: "setup.sh",
          bytes: Buffer.from(script).toString("base64"),
          executable: true,
        },
      ]),
    );

    const makeSetup = (installGeneration: number, physicalSeed: string) => {
      const operationId = randomUUID();
      const deadline = new Date(Date.now() + 30_000).toISOString();
      const setup = {
        operationId,
        projectId: "project-a",
        storeId: state.storeId,
        hostId: "setup-host",
        authorityDigest: fixtureHash,
        grantRevision: "1",
        sourceRevision: "2",
        installGeneration,
        trustRevision: 1,
        deadline,
        physicalKey: setupResourceKey("project-a", physicalSeed),
        scriptDigest: digest(script),
        packageId: "fixture",
        memberId: "member",
        memberRef: physicalSeed,
        runnerDigest: fixtureHash,
        projection: {
          objectId: operationId,
          byteLength: content.length,
          sha256: digest(content),
        },
      };
      const material = { ...setup, materialKey: setupMaterialKey(setup) };
      const intent: IsolationIntent = {
        version: 1,
        policy,
        policyDigest: isolationPolicyDigest(policy),
        authorityDigest: fixtureHash,
        owner: {
          kind: "project_setup",
          operationId,
          scope: { kind: "project", projectId: "project-a" },
        },
        target: {
          hostKey: state.hostKey,
          storeId: state.storeId,
          bootId: state.bootId,
          capabilityDigest,
          workspace: null,
        },
        expiresAt: deadline,
      };
      const claim: ProjectSetup = {
        ...material,
        requestDigest: setupOperationDigest({
          ...material,
          isolationIntent: intent,
        }),
      };

      return { claim, intent, material };
    };

    const injectRejectFailure = () => {
      rawDb.exec(`
          CREATE TRIGGER fail_project_receipt_reject
          BEFORE UPDATE OF phase ON non_run_command_receipts
          WHEN NEW.phase = 'rejected'
          BEGIN
            SELECT RAISE(ABORT, 'injected_receipt_update_failure');
          END;
        `);
    };
    const clearRejectFailure = () => {
      rawDb.exec("DROP TRIGGER IF EXISTS fail_project_receipt_reject;");
    };

    // 0. Direct projectOperations.reject() atomicity: if receipt update throws, isolation retirement is rolled back
    const txRollback = makeSetup(1, "tx-rollback");

    assert.equal(
      state.projectOperations.acceptSetup(
        { ...txRollback.claim, isolationIntent: txRollback.intent },
        {
          executionId: randomUUID(),
          owner: {
            kind: "project_setup",
            operationId: txRollback.claim.operationId,
          },
          driver: "darwin_seatbelt",
          capabilityDigest: txRollback.intent.target.capabilityDigest,
          policyDigest: txRollback.intent.policyDigest,
          authorityDigest: txRollback.intent.authorityDigest,
          requestDigest: txRollback.claim.requestDigest,
          physical: {
            key: txRollback.claim.physicalKey,
            generation: txRollback.claim.installGeneration,
          },
          nextRetryAt: new Date().toISOString(),
        },
      ),
      null,
    );
    const txScope = state.isolation.getOperation(txRollback.claim.operationId)!;

    state.isolation.registerCommand({
      executionId: txScope.execution_id,
      capabilityDigest: txScope.capability_digest,
      policyDigest: txScope.policy_digest,
      requestDigest: txScope.request_digest,
      witness: {
        driver: "darwin_seatbelt",
        scopeKey: "990000",
        monitorPid: process.pid,
      },
    });
    const txRetirement = {
      executionId: txScope.execution_id,
      capabilityDigest: txScope.capability_digest,
      policyDigest: txScope.policy_digest,
      requestDigest: txScope.request_digest,
      kind: "scope_empty" as const,
      nativeScopeKey: "990000",
      retirementDigest: digest("tx-retire"),
    };

    injectRejectFailure();
    assert.throws(
      () =>
        state.projectOperations.reject(
          txRollback.claim,
          {
            code: "PRECONDITION",
            status: 409,
            reason: "host_setup_unverified",
          },
          txRetirement,
        ),
      /injected_receipt_update_failure/,
    );
    clearRejectFailure();
    assert.equal(
      state.isolation.getOperation(txRollback.claim.operationId)?.phase,
      "registered",
    );
    assert.equal(
      state.isolation.getOperation(txRollback.claim.operationId)
        ?.retirement_kind,
      null,
    );
    assert.equal(
      state.projectOperations.lookup(txRollback.claim)?.phase,
      "accepted",
    );
    const txSettled = state.projectOperations.reject(
      txRollback.claim,
      { code: "PRECONDITION", status: 409, reason: "host_setup_unverified" },
      txRetirement,
    );

    assert.equal(txSettled.phase, "rejected");
    assert.equal(txSettled.isolationRetirement?.reason, "scope_empty");
    assert.equal(
      state.isolation.getOperation(txRollback.claim.operationId)?.phase,
      "retired",
    );

    // 1. Executed setup failure with injected non_run_command_receipts update error rolls back retirement
    const direct = makeSetup(1, "direct");

    await stageProjectInput(
      state.stateDirReal!,
      direct.claim.projection,
      content,
    );
    const directDriver: ProtectedProjectSetupDriver = {
      readCurrentCapability: () => capability,
      async run({ register, assertReleaseAuthority }) {
        register({
          driver: "darwin_seatbelt",
          scopeKey: "990001",
          monitorPid: process.pid,
        });
        assertReleaseAuthority();

        return {
          scopeKey: "990001",
          exitCode: 1,
          retirementDigest: digest("direct-retire"),
        };
      },
    };

    injectRejectFailure();
    await assert.rejects(
      applyProtectedProjectSetup(
        state,
        direct.claim,
        direct.intent,
        directDriver,
      ),
      /injected_receipt_update_failure/,
    );
    clearRejectFailure();
    const rolledBackScope = state.isolation.getOperation(
      direct.claim.operationId,
    );

    assert.equal(rolledBackScope?.phase, "held");
    assert.equal(rolledBackScope?.retirement_kind, null);
    assert.equal(
      state.projectOperations.lookup(direct.claim)?.phase,
      "indeterminate",
    );

    // Settle the held scope together with receipt rejection once DB updates succeed again
    const directSettled = state.projectOperations.reject(
      direct.claim,
      { code: "PRECONDITION", status: 409, reason: "host_setup_unverified" },
      {
        executionId: rolledBackScope!.execution_id,
        capabilityDigest: rolledBackScope!.capability_digest,
        policyDigest: rolledBackScope!.policy_digest,
        requestDigest: rolledBackScope!.request_digest,
        kind: "scope_empty",
        nativeScopeKey: "990001",
        retirementDigest: digest("direct-retire"),
      },
    );

    assert.equal(directSettled.phase, "rejected");
    assert.equal(directSettled.isolationRetirement?.reason, "scope_empty");
    assert.equal(
      state.isolation.getOperation(direct.claim.operationId)?.phase,
      "retired",
    );

    // 2. Executed setup failure without DB fault commits both receipt rejection and scope_empty retirement together
    const cleanFail = makeSetup(2, "clean-fail");

    await stageProjectInput(
      state.stateDirReal!,
      cleanFail.claim.projection,
      content,
    );
    const cleanRejected = await applyProtectedProjectSetup(
      state,
      cleanFail.claim,
      cleanFail.intent,
      {
        readCurrentCapability: () => capability,
        async run({ register, assertReleaseAuthority }) {
          register({
            driver: "darwin_seatbelt",
            scopeKey: "990002",
            monitorPid: process.pid,
          });
          assertReleaseAuthority();

          return {
            scopeKey: "990002",
            exitCode: 1,
            retirementDigest: digest("clean-fail-retire"),
          };
        },
      },
    );

    assert.equal(cleanRejected.phase, "rejected");
    assert.equal(cleanRejected.isolationRetirement?.reason, "scope_empty");
    assert.equal(
      state.isolation.getOperation(cleanFail.claim.operationId)?.phase,
      "retired",
    );
    assert.equal(
      state.isolation.getOperation(cleanFail.claim.operationId)
        ?.retirement_kind,
      "scope_empty",
    );

    // 3. !executed (noStart) failure with injected DB error rolls back no_start retirement AND cleans up running lock
    const noStartRollback = makeSetup(3, "nostart-rollback");

    await stageProjectInput(
      state.stateDirReal!,
      noStartRollback.claim.projection,
      content,
    );
    let capabilityReads = 0;

    injectRejectFailure();
    await assert.rejects(
      applyProtectedProjectSetup(
        state,
        noStartRollback.claim,
        noStartRollback.intent,
        {
          readCurrentCapability: () => {
            capabilityReads += 1;

            // Allow initial capability check & acceptSetup, then lose capability after owner lockfile is written
            return capabilityReads <= 2 ? capability : null;
          },
          async run() {
            throw new Error(
              "should not reach driver.run when pre-launch capability fails",
            );
          },
        },
      ),
      /injected_receipt_update_failure/,
    );
    clearRejectFailure();

    const noStartHeld = state.isolation.getOperation(
      noStartRollback.claim.operationId,
    );

    assert.equal(noStartHeld?.phase, "held");
    assert.equal(noStartHeld?.retirement_kind, null);
    assert.equal(
      state.projectOperations.lookup(noStartRollback.claim)?.phase,
      "indeterminate",
    );
    const runningLockPath = join(
      state.stateDirReal!,
      "dependency-setups",
      noStartRollback.claim.physicalKey,
      "running",
    );

    await assert.rejects(stat(runningLockPath), { code: "ENOENT" });

    // 4. !executed (noStart) without DB fault commits rejected receipt + no_start retirement atomically
    const noStartClean = makeSetup(4, "nostart-clean");

    await stageProjectInput(
      state.stateDirReal!,
      noStartClean.claim.projection,
      content,
    );
    let cleanCapabilityReads = 0;
    const noStartReceipt = await applyProtectedProjectSetup(
      state,
      noStartClean.claim,
      noStartClean.intent,
      {
        readCurrentCapability: () => {
          cleanCapabilityReads += 1;

          return cleanCapabilityReads <= 2 ? capability : null;
        },
        async run() {
          throw new Error("should not reach driver.run");
        },
      },
    );

    assert.equal(noStartReceipt.phase, "rejected");
    assert.equal(noStartReceipt.isolationRetirement?.reason, "no_start");
    assert.equal(
      state.isolation.getOperation(noStartClean.claim.operationId)?.phase,
      "retired",
    );
    assert.equal(
      state.isolation.getOperation(noStartClean.claim.operationId)
        ?.retirement_kind,
      "no_start",
    );
  } finally {
    rawDb.close();
    state.close();
    await rm(root, { recursive: true, force: true });
  }
});
