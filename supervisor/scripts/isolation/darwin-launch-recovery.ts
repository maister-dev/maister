import type { HostState } from "../../src/host-state.ts";
import type { DarwinOwnedSessionRetirement } from "../../src/session-process-transport.ts";
import type { DarwinExecutableIdentity } from "../../src/darwin-executable-identity.ts";

import { rm } from "node:fs/promises";
import { join } from "node:path";

import { verifyExecutableIdentity } from "../../src/darwin-executable-identity.ts";

import {
  assertExpectedRetirementExit,
  checkDirectory,
  checkIdentity,
  directoryStillPresent,
  execute,
  markerObserved,
  retirementBudgetMs,
  waitUntil,
} from "./darwin-launch-channels.ts";
import { createDeveloperDarwinLaunchControl } from "./darwin-launch-control.ts";
import {
  assertOriginalDeveloperDarwinOwnedRecovery,
  darwinOwnedRecoveryAddress,
  type DurableRecovery,
  inspectOriginalDarwinDeveloperService,
  readDarwinCompanionRecovery,
  readDurableDarwinOwnedRecovery,
} from "./darwin-owned-recovery.ts";

/** Reopen the durable developer witness after the fixture's controller has exited. */
export async function recoverDeveloperDarwinRetirement(
  fixtureRoot: string,
  channelRoot: string,
  label: string,
  verifyAbsence: () => Promise<void>,
): Promise<() => Promise<void>> {
  const uid = await checkIdentity({ kind: "developer" });
  const root = await checkDirectory(fixtureRoot, uid);
  const channel = await checkDirectory(channelRoot, uid);

  if (
    !/^dev\.maister\.isolation\.fixture\.[0-9a-f-]{36}$/u.test(label) ||
    !/^scope\.[A-Za-z0-9]{6}$/u.test(channel.slice(root.length + 1)) ||
    !channel.startsWith(`${root}/`)
  ) {
    throw new Error(
      "Darwin retirement recovery requires an original developer fixture",
    );
  }
  const { stdout } = await execute(
    "/usr/bin/plutil",
    ["-extract", "Label", "raw", "-o", "-", join(channel, "fixture.plist")],
    { timeout: 1000 },
  );

  if (stdout.trim() !== label)
    throw new Error("Darwin recovery label differs from the original fixture");
  const control = createDeveloperDarwinLaunchControl(uid, channel);

  await waitUntil(
    async () => {
      if (!(await markerObserved(join(channel, "retired"), uid)))
        return undefined;

      const state = await control.inspect(label);

      if (state.pid !== null) return undefined;
      assertExpectedRetirementExit(state, 137);
      await verifyAbsence();

      return true;
    },
    retirementBudgetMs,
    `No durable retirement proof for developer fixture ${label}`,
  );

  return async () => {
    await control.bootout(label);
    await rm(channel, { recursive: true, force: true });
  };
}

/** Reopen a registered developer-owned scope under a new supervisor on the same OS boot. */
export async function recoverOwnedDeveloperDarwinRetirement(
  input: Readonly<{
    state: HostState;
    executionId: string;
    fixtureRoot: string;
    coalitionObserver: DarwinExecutableIdentity;
  }>,
): Promise<() => Promise<void>> {
  const uid = await checkIdentity({ kind: "developer" });
  const root = await checkDirectory(input.fixtureRoot, uid);

  if (root !== input.fixtureRoot)
    throw new Error(
      "Darwin owned recovery requires its canonical fixture root",
    );
  const recovery = readDurableDarwinOwnedRecovery(
    input.state,
    input.executionId,
  );
  const companion = input.state.isolationMcpFacades.get(input.executionId);

  function holdCompanion(error: unknown): never {
    if (companion && companion.phase !== "retired") {
      try {
        input.state.isolationMcpFacades.hold({
          parentExecutionId: input.executionId,
          executionId: companion.execution_id,
          authorityDigest: companion.authority_digest,
        });
      } catch (hold) {
        throw new AggregateError(
          [error, hold],
          "Darwin MCP recovery and hold failed",
        );
      }
    }
    throw error;
  }

  // Validate both durable records before invoking a native observer. An
  // unavailable observer must not mask the loss of a companion's identity.
  let pendingCompanion: DurableRecovery | undefined;

  if (companion) {
    await assertOriginalDeveloperDarwinOwnedRecovery(
      darwinOwnedRecoveryAddress(root, input.executionId, uid, input.coalitionObserver),
      recovery.snapshot,
    );
    try {
      const facade = readDarwinCompanionRecovery(input.state, recovery);

      if (facade) {
        const address = darwinOwnedRecoveryAddress(
          root,
          facade.snapshot.executionId,
          uid,
          input.coalitionObserver,
        );

        // A previous controller may have finished child cleanup before dying.
        if (
          companion.phase !== "retired" ||
          (await directoryStillPresent(address.channel))
        ) {
          await assertOriginalDeveloperDarwinOwnedRecovery(
            address,
            facade.snapshot,
          );
          pendingCompanion = facade;
        }
      }
    } catch (error) {
      holdCompanion(error);
    }
  }
  const parent = await observeOwnedRetirement(
    recovery,
    root,
    uid,
    input.coalitionObserver,
  );
  let child: ObservedRetirement | undefined;

  if (pendingCompanion) {
    try {
      child = await observeOwnedRetirement(
        pendingCompanion,
        root,
        uid,
        input.coalitionObserver,
      );
      await child.settle();
    } catch (error) {
      holdCompanion(error);
    }
  }
  await parent.settle();

  return async () => {
    await child?.dispose();
    await parent.dispose();
  };
}

type ObservedRetirement = Readonly<{
  settle: () => Promise<void>;
  dispose: () => Promise<void>;
}>;

async function observeOwnedRetirement(
  recovery: DurableRecovery,
  root: string,
  uid: number,
  coalitionObserver: DarwinExecutableIdentity,
): Promise<ObservedRetirement> {
  const { snapshot } = recovery;
  const address = darwinOwnedRecoveryAddress(root, snapshot.executionId, uid, coalitionObserver);

  await checkDirectory(address.channel, uid);
  const scopeKey = snapshot.witness.scopeKey;
  const proof = await waitUntil(
    async () => {
      if (
        !(await assertOriginalDeveloperDarwinOwnedRecovery(address, snapshot))
      )
        return undefined;
      const terminal = await inspectOriginalDarwinDeveloperService(
        address,
        scopeKey,
      );

      if (terminal.pid !== null) return undefined;
      if (
        terminal.exitCode === null ||
        !Number.isInteger(terminal.exitCode) ||
        terminal.exitCode < 0 ||
        terminal.exitCode > 255 ||
        terminal.exitCode === 125
      )
        throw new Error(
          `Unconfirmed Darwin owned retirement status: ${terminal.exitCode ?? "missing"}`,
        );
      const observer = await verifyExecutableIdentity(
        coalitionObserver.path,
        coalitionObserver,
      );
      const { stdout } = await execute(observer, [scopeKey], {
        timeout: 1000,
        env: {},
      });
      const counts = /^([1-9][0-9]{0,19}) ([1-9][0-9]{0,19})\n$/u.exec(stdout);

      if (!counts)
        throw new Error("Invalid Darwin coalition lifetime evidence");
      if (counts[1] !== counts[2]) return undefined;

      return {
        terminal: (terminal.exitCode === 0 || terminal.exitCode === 137
          ? { exitCode: terminal.exitCode, signal: null }
          : {
              exitCode: terminal.exitCode,
              signal: null,
              workerExit: true,
            }) as DarwinOwnedSessionRetirement,
        counts: [counts[1], counts[2]] as const,
      };
    },
    retirementBudgetMs,
    `No durable retirement proof for developer scope ${address.label}`,
  );

  const control = createDeveloperDarwinLaunchControl(uid, address.channel);

  async function verifyOriginalJob(): Promise<void> {
    if (!(await assertOriginalDeveloperDarwinOwnedRecovery(address, snapshot)))
      throw new Error(
        "Darwin owned recovery lost its positive retirement marker",
      );
    const observed = await inspectOriginalDarwinDeveloperService(
      address,
      scopeKey,
    );

    if (observed.pid !== null || observed.exitCode !== proof.terminal.exitCode)
      throw new Error(
        "Darwin owned recovery lost its verified launchd service",
      );
  }

  async function dispose(): Promise<void> {
    await verifyOriginalJob();
    await control.bootout(address.label);
    await rm(address.channel, { recursive: true });
    await rm(address.record);
  }

  return {
    async settle() {
      await recovery.verifyWorkspace();
      await verifyOriginalJob();
      recovery.retire(proof.terminal, proof.counts);
    },
    dispose,
  };
}
