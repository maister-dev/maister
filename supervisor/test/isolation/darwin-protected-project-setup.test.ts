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
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { release } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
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
  { timeout: 20_000 },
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
        execute("/usr/bin/clang", [
          "-Wall",
          "-Wextra",
          "-Werror",
          fileURLToPath(
            new URL("../../native/maister-seatbelt-exec.c", import.meta.url),
          ),
          "-o",
          gate,
        ]),
        execute("/usr/bin/clang", [
          "-Wall",
          "-Wextra",
          "-Werror",
          "-Wno-unused-function",
          "-lbsm",
          fileURLToPath(
            new URL(
              "../../native/maister-darwin-egress-peer.c",
              import.meta.url,
            ),
          ),
          "-o",
          verifier,
        ]),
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
      const deadline = new Date(Date.now() + 15_000).toISOString();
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

      await stageProjectInput(state.stateDirReal!, ordinaryClaim.projection, content);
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
        requestDigest: setupOperationDigest({ ...material, isolationIntent: intent }),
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
            if (delayRelease)
              Atomics.wait(
                new Int32Array(new SharedArrayBuffer(4)),
                0,
                0,
                timeoutMs,
              );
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
              await delay(timeoutMs);
              assert.equal(signal.aborted, true);
              assert.equal(retired.exitCode, 0);
            }

            return {
              scopeKey,
              exitCode: retired.exitCode!,
              retirementDigest: digest(JSON.stringify(retired)),
            };
          } finally {
            signal.removeEventListener("abort", stop);
            try {
              await probe.dispose();
            } catch (error) {
              retirementUncertain = true;
              throw error;
            }
          }
        },
      };

      await assert.rejects(
        applyProtectedProjectSetup(state, {
          ...claim,
          requestDigest: setupOperationDigest({ ...claim, isolationIntent: foreign }),
        }, foreign, driver),
        /does not match operation ownership/,
      );
      const foreignHost = {
        ...intent,
        target: { ...intent.target, hostKey: "other-host" },
      } as IsolationIntent;
      await assert.rejects(
        applyProtectedProjectSetup(state, {
          ...claim,
          requestDigest: setupOperationDigest({ ...claim, isolationIntent: foreignHost }),
        }, foreignHost, driver),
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
        registerWorkloadProjectBindings(app, state, () => undefined, root, routeDriver);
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

      const legacyProtected = await sendSetup(driver, intent, ordinaryClaim.requestDigest);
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
      const downgrade = await sendSetup(undefined, null, ordinaryClaim.requestDigest);
      assert.equal(downgrade.statusCode, 409, downgrade.body);
      const receipt = state.projectOperations.lookup(claim);
      const retiredScope = state.isolation.getOperation(operationId);
      assert.equal(receipt?.phase, "completed");
      assert.equal(receipt.isolationApplied?.executionId, retiredScope?.execution_id);
      assert.equal(receipt.isolationRetirement?.reason, "scope_empty");
      assert.deepEqual(readProjectReceipt(lostReply.json()), receipt);
      const { isolationApplied: _applied, ...completedWithoutApplication } = receipt;
      assert.throws(
        () => readProjectReceipt(completedWithoutApplication),
        /requires applied isolation evidence/,
      );
      assert.throws(() => readProjectReceipt({
        ...receipt,
        isolationRetirement: {
          ...receipt.isolationRetirement,
          observedAt: new Date(0).toISOString(),
        },
      }), /disagrees with the applied scope/);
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
          limits: { ...policy.limits, timeoutMs: 2_000 },
        };
        const shortIntent = {
          ...nextIntent,
          policy: shortPolicy,
          policyDigest: isolationPolicyDigest(shortPolicy),
        };
        const nextClaim = {
          ...nextMaterial,
          requestDigest: setupOperationDigest({ ...nextMaterial, isolationIntent: shortIntent }),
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
            await applyProtectedProjectSetup(state, nextClaim, shortIntent, driver),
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
        assert.deepEqual(state.isolation.getOperation(interruptedId), heldScope);
        assert.deepEqual(
          await applyProtectedProjectSetup(state, nextClaim, shortIntent, driver),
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
        const getReceipt = () => app.inject({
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
          payload: { ...projectLookup(claim), appliedDigest: projectReceiptDigest(receipt) },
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
      await stageProjectInput(state.stateDirReal!, unboundMaterial.projection, content);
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
