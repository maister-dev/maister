import type {
  DarwinOwnedSessionRetirement,
  DarwinOwnedSessionTransport,
} from "../../src/session-process-transport.ts";

import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { type Socket } from "node:net";
import { join } from "node:path";

import { verifyExecutableIdentity } from "../../src/darwin-executable-identity.ts";
import {
  authorizeDarwinOwnedScope,
  createDarwinOwnedScopeDeadline,
  type DarwinOwnedScopeRegistration,
  type DarwinOwnedScopeService,
  type DarwinVerifiedScopeRetirement,
} from "../../src/darwin-owned-scope.ts";
import { bindDarwinPrivateGate } from "../../src/darwin-peer-proof.ts";

import {
  acceptGateChannel,
  assertExpectedRetirementExit,
  capture,
  type Channel,
  checkDirectory,
  checkIdentity,
  type DarwinIsolationProbe,
  type DarwinIsolationProbeInput,
  type DarwinIsolationProbeResult,
  type DarwinObservedTerminal,
  type DarwinOwnedProbe,
  listen,
  markerObserved,
  observeCommandTerminal,
  readRetirementMarker,
  retirementBudgetMs,
  startBudgetMs,
  verifyLiveGateUid,
  waitUntil,
} from "./darwin-launch-channels.ts";
import {
  createDeveloperDarwinLaunchControl,
  type DarwinFixtureState,
} from "./darwin-launch-control.ts";
import {
  assertOwnedDeveloperProbe,
  singleLineSeatbeltProfile,
  verifyProtectedEnvironmentProfile,
} from "./darwin-launch-profiles.ts";
import {
  darwinOwnedRecoveryAddress,
  inspectOriginalDarwinDeveloperService,
  retainDeveloperDarwinOwnedRecovery,
} from "./darwin-owned-recovery.ts";

export async function startDarwinIsolationProbe(
  input: DarwinIsolationProbeInput,
): Promise<DarwinIsolationProbe> {
  return startProbe(input);
}

// Start failure, Stop and disposal can all observe the same service retirement.
// Share one outcome, including a failed retirement, across every caller.
function retainScopeService(
  service: DarwinOwnedScopeService,
): DarwinOwnedScopeService {
  let closing: Promise<void> | undefined;
  let revoked = false;

  return {
    bindScope: (...args) => service.bindScope(...args),
    revoke() {
      if (revoked) return;
      service.revoke();
      revoked = true;
    },
    close() {
      closing ??= Promise.resolve().then(() => service.close());

      return closing;
    },
  };
}

async function closeScopeServices(
  services: readonly DarwinOwnedScopeService[],
): Promise<void> {
  const closed = await Promise.allSettled(
    services.map((service) => service.close()),
  );
  const errors = closed.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );

  if (errors.length > 0)
    throw new AggregateError(errors, "Darwin scope service cleanup failed");
}

async function startWithScopeServices<T>(
  services: readonly DarwinOwnedScopeService[],
  start: () => Promise<T>,
): Promise<T> {
  try {
    return await start();
  } catch (cause) {
    for (const service of services) service.revoke();
    try {
      await closeScopeServices(services);
    } catch (cleanup) {
      throw new AggregateError(
        [cause, cleanup],
        "Darwin launch and scope service cleanup failed",
      );
    }
    throw cause;
  }
}

export async function startOwnedDarwinIsolationProbe(
  input: Omit<DarwinIsolationProbeInput, "env"> & DarwinOwnedProbe,
): Promise<DarwinIsolationProbe> {
  const scopeServices = (input.scopeServices ?? []).map(retainScopeService);

  return startWithScopeServices(scopeServices, () => {
    assertOwnedDeveloperProbe(input);

    return startProbe(input, { ...input, scopeServices, output: "capture" });
  });
}

export async function startOwnedDarwinSessionProbe(
  input: Omit<DarwinIsolationProbeInput, "env"> & DarwinOwnedProbe,
): Promise<DarwinOwnedSessionTransport> {
  const scopeServices = (input.scopeServices ?? []).map(retainScopeService);

  return startWithScopeServices(scopeServices, () => {
    assertOwnedDeveloperProbe(input);
    if (!input.owner.lifecycle)
      throw new Error("Darwin session transport requires durable retirement");

    return startProbe(input, { ...input, scopeServices, output: "session" });
  });
}

function startProbe(
  input: DarwinIsolationProbeInput,
  owned: DarwinOwnedProbe & { output: "session" },
): Promise<DarwinOwnedSessionTransport>;
function startProbe(
  input: DarwinIsolationProbeInput,
  owned?: DarwinOwnedProbe & { output: "capture" },
): Promise<DarwinIsolationProbe>;
async function startProbe(
  input: DarwinIsolationProbeInput,
  owned?: DarwinOwnedProbe & { output: "session" | "capture" },
): Promise<DarwinIsolationProbe | DarwinOwnedSessionTransport> {
  if (
    !Number.isInteger(input.timeoutMs) ||
    input.timeoutMs < 1 ||
    input.timeoutMs > 60_000
  )
    throw new Error(
      "Darwin fixture timeout must be from 1 to 60000 milliseconds",
    );

  const deadline = owned
    ? createDarwinOwnedScopeDeadline(
        input.timeoutMs,
        owned.signal,
        owned.protectedEnvironment?.intent ??
          owned.facadeEnvironment?.facadeAuthority.intent ??
          owned.commandEnvironment?.commandIntent,
      )
    : undefined;

  const uid = await checkIdentity(input.mode);
  const [fixtureRoot, workingDirectory, gatePath, executable, profile] =
    await Promise.all([
      checkDirectory(input.fixtureRoot, uid),
      checkDirectory(input.workingDirectory, uid),
      owned
        ? verifyExecutableIdentity(input.gatePath, owned.gateIdentity)
        : realpath(input.gatePath),
      verifyExecutableIdentity(input.executable, input.executableIdentity),
      readFile(input.profilePath, "utf8"),
    ]);

  if (profile.length === 0 || Buffer.byteLength(profile) > 32768)
    throw new Error("Darwin fixture profile is empty or too large");
  if (
    owned &&
    createHash("sha256").update(profile, "utf8").digest("hex") !==
      owned.profileSha256
  )
    throw new Error("Darwin fixture profile digest changed before launch");
  if (
    owned &&
    workingDirectory !==
      (owned.commandEnvironment?.setupDirectory ?? owned.owner.workspace)
        .realPath
  )
    throw new Error(
      "Darwin scope workspace differs from its admitted physical root",
    );
  if (owned)
    await verifyProtectedEnvironmentProfile(
      owned,
      executable,
      workingDirectory,
    );

  const label = `dev.maister.isolation.fixture.${owned?.owner.reservation.executionId ?? randomUUID()}`;
  const channelRoot = owned
    ? join(fixtureRoot, `owned.${owned.owner.reservation.executionId}`)
    : await mkdtemp(join(fixtureRoot, "scope."));

  if (owned) await mkdir(channelRoot, { mode: 0o700 });
  const retirementPath = join(channelRoot, "retired");
  const launchDomain =
    input.mode.kind === "installed" ? "system" : `gui/${uid}`;
  const control =
    input.mode.kind === "installed"
      ? input.mode.launchControl
      : createDeveloperDarwinLaunchControl(uid, channelRoot);

  const channels: Channel[] = [];
  let bootstrapAttempted = false;
  let lease: Socket | undefined;
  let disposal: Promise<void> | undefined;
  let cleanupProof: (() => Promise<unknown>) | undefined;
  let observeSessionRetirement:
    (() => Promise<DarwinOwnedSessionRetirement>) | undefined;
  let settlementAttempted = false;
  let retirementConfirmed = false;
  const recoveryAddress = owned
    ? darwinOwnedRecoveryAddress(
        fixtureRoot,
        owned.owner.reservation.executionId,
        uid,
        owned.gatePeerVerifier,
      )
    : undefined;
  let recoveryRecorded = false;
  let gateChannelsConfirmed = !owned;
  const scopeServices = owned?.scopeServices ?? [];

  function revokeScopeServices(): void {
    for (const service of scopeServices) service.revoke();
  }

  async function cleanUp(): Promise<void> {
    try {
      revokeScopeServices();
      (lease ?? channels[2]?.socket())?.destroy();
      if (bootstrapAttempted) {
        try {
          if (gateChannelsConfirmed) {
            // Disposal owns both streams once the consumer relinquishes them or startup failed pre-capture.
            channels[0]?.socket()?.resume();
            channels[1]?.socket()?.resume();
          }
          if (!retirementConfirmed) {
            if (observeSessionRetirement) await observeSessionRetirement();
            else if (!settlementAttempted) await cleanupProof?.();
          }
          if (!retirementConfirmed)
            throw new Error(
              `No positive retirement proof for ${launchDomain}/${label}; retained ${channelRoot}`,
            );
        } catch (cause) {
          const failures = [cause];

          try {
            owned?.owner.lifecycle?.holdUncertainRetirement();
          } catch (error) {
            failures.push(error);
          }
          try {
            await control.bootout(label);
          } catch (cleanup) {
            failures.push(cleanup);
          }
          if (failures.length > 1)
            throw new AggregateError(
              failures,
              `Darwin cleanup failed for ${label}`,
            );
          throw cause;
        }
        await control.bootout(label);
      }
      await rm(channelRoot, { recursive: true, force: true });
      if (recoveryAddress && recoveryRecorded) await rm(recoveryAddress.record);
    } finally {
      for (const channel of channels) {
        channel.socket()?.destroy();
        channel.server.close();
      }
      deadline?.signal.removeEventListener("abort", revokeScopeServices);
      await closeScopeServices(scopeServices);
    }
  }

  function dispose(): Promise<void> {
    disposal ??= cleanUp();

    return disposal;
  }

  try {
    deadline?.signal.throwIfAborted();
    await writeFile(retirementPath, "", { flag: "wx", mode: 0o600 });
    for (const name of ["io", "err", "ctrl"])
      channels.push(await listen(join(channelRoot, name), true));
    await verifyExecutableIdentity(input.executable, input.executableIdentity);
    if (owned)
      await verifyExecutableIdentity(input.gatePath, owned.gateIdentity);
    deadline?.signal.throwIfAborted();
    const remainingMs = deadline?.remainingMs() ?? input.timeoutMs;
    const bootstrapProfile =
      input.mode.kind === "developer"
        ? singleLineSeatbeltProfile(profile)
        : profile;

    owned?.onBootstrapAttempt?.();
    bootstrapAttempted = true;

    await control.bootstrap({
      label,
      arguments: [
        gatePath,
        owned ? "supervise-owned-coalition" : "supervise-coalition",
        String(remainingMs),
        channelRoot,
        workingDirectory,
        ...(deadline ? ["--deadline-ms", String(deadline.expiresAtMs)] : []),
        ...(owned?.commandEnvironment ? ["--command-exit-proof"] : []),
        bootstrapProfile,
        executable,
        ...(input.args ?? []),
      ],
      workingDirectory,
      environment: owned ? {} : (input.env ?? {}),
    });
    // A stopped bootstrap still needs authenticated evidence of its closed gate.
    // This observation is bounded by the original absolute launch deadline.
    const startup = deadline?.observationSignal ?? AbortSignal.timeout(startBudgetMs);
    const [io, errors, controlSocket] = await Promise.all(
      channels.map((channel) => acceptGateChannel(channel, startup)),
    );

    let privateGate:
      Awaited<ReturnType<typeof bindDarwinPrivateGate>> | undefined;

    if (owned) {
      if (!owned.gatePeerVerifier || !deadline || !recoveryAddress)
        throw new Error("The Darwin owned gate cannot confirm its native peer");
      let coalitionId: string | undefined;
      const inspectMonitor = async () =>
        coalitionId
          ? (
              await inspectOriginalDarwinDeveloperService(
                recoveryAddress,
                coalitionId,
              )
            ).pid
          : (await control.inspect(label)).pid;
      const monitorPid = await inspectMonitor();

      if (monitorPid === null)
        throw new Error("The Darwin owned gate is not running");
      privateGate = await bindDarwinPrivateGate({
        verifier: owned.gatePeerVerifier,
        monitorPid,
        inspectMonitor,
        signal: startup,
        channels: { control: controlSocket, io, errors },
      });
      coalitionId = privateGate.coalitionId;
      if ((await inspectMonitor()) !== monitorPid)
        throw new Error("The Darwin owned gate launchd job changed");
      startup.throwIfAborted();
      gateChannelsConfirmed = true;
    }

    lease = controlSocket;
    if (scopeServices.length > 0) {
      controlSocket.once("end", revokeScopeServices);
      controlSocket.once("close", revokeScopeServices);
      deadline?.signal.addEventListener("abort", revokeScopeServices, {
        once: true,
      });
    }
    if (owned?.output === "session") {
      io.pause();
      errors.pause();
    }
    let application = "";
    let registration: DarwinOwnedScopeRegistration | undefined;

    async function waitForTerminal(
      budgetMs: number,
    ): Promise<DarwinObservedTerminal> {
      return waitUntil(
        async () => {
          const command = owned?.commandEnvironment;
          const marker = command
            ? await readRetirementMarker(retirementPath, uid, 16)
            : await markerObserved(retirementPath, uid);

          if (!marker) return undefined;
          const observed = await control.inspect(label);

          if (
            observed.pid !== null ||
            !io.readableEnded ||
            !errors.readableEnded
          )
            return undefined;

          return command
            ? observeCommandTerminal(retirementPath, uid, observed)
            : observed;
        },
        budgetMs,
        `Unconfirmed retirement for ${launchDomain}/${label}`,
      );
    }

    function recordVerifiedRetirement(
      scope: DarwinOwnedScopeRegistration,
      observed: DarwinObservedTerminal,
    ): void {
      const lifecycle = owned?.owner.lifecycle;

      if (!lifecycle) return;
      let terminal: DarwinVerifiedScopeRetirement["terminal"];

      if (observed.workerSignal !== undefined)
        terminal = {
          exitCode: null,
          signal: observed.workerSignal,
          workerExit: true,
        };
      else if (observed.workerExitCode !== undefined)
        terminal = {
          exitCode: observed.workerExitCode,
          signal: null,
          workerExit: true,
        };
      else if (observed.signal === "SIGKILL" && observed.exitCode === null)
        terminal = { exitCode: null, signal: "SIGKILL" };
      else if (
        !observed.signal &&
        observed.exitCode !== null &&
        Number.isInteger(observed.exitCode) &&
        observed.exitCode >= 0 &&
        observed.exitCode <= 255 &&
        observed.exitCode !== 125
      )
        terminal =
          observed.exitCode === 0 || observed.exitCode === 137
            ? { exitCode: observed.exitCode, signal: null }
            : { exitCode: observed.exitCode, signal: null, workerExit: true };
      else throw new Error("Darwin fixture did not verify its terminal status");
      lifecycle.recordVerifiedRetirement({
        scope,
        terminal,
        authorizationSent: controlSocket.bytesWritten !== 0,
      });
    }

    if (owned && deadline && recoveryAddress) {
      registration = await authorizeDarwinOwnedScope(
        controlSocket,
        {
          ...owned.owner,
          async assertCurrent() {
            await owned.owner.assertCurrent();
            await privateGate?.confirm();
          },
          async registerScope(scope) {
            await owned.owner.registerScope(scope);
            deadline.signal.throwIfAborted();
            const inspectMonitor = async () =>
              (
                await inspectOriginalDarwinDeveloperService(
                  recoveryAddress,
                  scope.registration.witness.scopeKey,
                )
              ).pid;

            await Promise.all(
              scopeServices.map((service) =>
                service.bindScope(scope, inspectMonitor, owned.owner.target),
              ),
            );
          },
        },
        () =>
          Promise.all([
            verifyExecutableIdentity(
              input.executable,
              input.executableIdentity,
            ),
            verifyExecutableIdentity(input.gatePath, owned.gateIdentity),
            verifyProtectedEnvironmentProfile(
              owned,
              executable,
              workingDirectory,
            ),
          ]),
        deadline,
        owned.protectedEnvironment ??
          owned.facadeEnvironment ??
          owned.commandEnvironment,
        async (scope) => {
          const { pid } = await inspectOriginalDarwinDeveloperService(
            recoveryAddress,
            scope.registration.witness.scopeKey,
          );

          if (
            pid !== scope.registration.witness.monitorPid ||
            privateGate?.coalitionId !== scope.registration.witness.scopeKey ||
            !(await verifyLiveGateUid(pid, uid)) ||
            !(await verifyLiveGateUid(scope.workerPid, uid))
          )
            throw new Error(
              "Darwin native scope does not match its launchd job and workload UID",
            );
          cleanupProof = async () => {
            if (controlSocket.bytesWritten !== 0) return;
            const terminal = await waitForTerminal(retirementBudgetMs);

            assertExpectedRetirementExit(terminal, 137);
            revokeScopeServices();
            await closeScopeServices(scopeServices);
            recordVerifiedRetirement(scope, terminal);
            retirementConfirmed = true;
          };
          // Finish this write before cleanup can remove the recovery record.
          // No service binding or registration is needed for a cancelled gate.
          if (owned.owner.hostSessionId && !deadline.signal.aborted) {
            await retainDeveloperDarwinOwnedRecovery(
              recoveryAddress,
              {
                hostSessionId: owned.owner.hostSessionId,
                target: owned.owner.target,
                workspaceRoot: owned.owner.workspace,
              },
              scope,
            );
            recoveryRecorded = true;
          }
        },
      );
      application = "C";
    }

    const stdout = owned?.output === "session" ? undefined : capture(io);
    const stderr = owned?.output === "session" ? undefined : capture(errors);

    controlSocket.on("data", (bytes: Buffer) => {
      application += bytes.toString("utf8");
      if (application !== "C") controlSocket.destroy();
    });
    controlSocket.resume();
    await waitUntil(
      async () => {
        if (application === "C") return true;
        if (controlSocket.destroyed)
          throw new Error(
            `Invalid Darwin gate application witness for ${label}`,
          );

        return undefined;
      },
      startBudgetMs,
      `Missing Darwin gate application witness for ${label}: ${stderr?.() ?? ""}`,
    );

    const state = await control.inspect(label);
    const gatePid =
      state.pid !== null && (await verifyLiveGateUid(state.pid, uid))
        ? state.pid
        : null;

    async function confirmRetirement<T>(
      verify: (state: DarwinObservedTerminal) => Promise<T>,
      budgetMs = input.timeoutMs + retirementBudgetMs,
    ): Promise<T> {
      settlementAttempted = true;
      try {
        const state = await waitForTerminal(budgetMs);

        revokeScopeServices();
        if (application !== "C")
          throw new Error(`Malformed application witness for ${label}`);
        const result = await verify(state);

        await closeScopeServices(scopeServices);
        if (registration) recordVerifiedRetirement(registration, state);
        retirementConfirmed = true;

        return result;
      } catch (cause) {
        try {
          owned?.owner.lifecycle?.holdUncertainRetirement();
        } catch (hold) {
          throw new AggregateError(
            [cause, hold],
            `Darwin retirement and hold could not be persisted for ${label}`,
          );
        }
        throw cause;
      }
    }

    if (owned?.output === "session") {
      if (!registration)
        throw new Error("Darwin session transport requires an applied scope");
      let result: Promise<DarwinOwnedSessionRetirement> | undefined;
      let stopRequested = false;

      observeSessionRetirement = () => {
        result ??= confirmRetirement(async (observed) => {
          const { exitCode, signal, workerExitCode, workerSignal } = observed;

          if (workerSignal !== undefined)
            return { exitCode: null, signal: workerSignal, workerExit: true };
          if (workerExitCode !== undefined)
            return { exitCode: workerExitCode, signal: null, workerExit: true };
          if (
            signal ||
            exitCode === null ||
            !Number.isInteger(exitCode) ||
            exitCode < 0 ||
            exitCode > 255 ||
            exitCode === 125
          )
            throw new Error(
              `Unconfirmed Darwin session retirement: ${signal ?? exitCode ?? "no terminal status"}`,
            );

          return exitCode === 0 || exitCode === 137
            ? { exitCode, signal: null }
            : { exitCode, signal: null, workerExit: true };
        });

        return result;
      };

      return {
        registration,
        io,
        stderr: errors,
        stop() {
          if (stopRequested || retirementConfirmed) return;
          stopRequested = true;
          revokeScopeServices();
          try {
            owned.owner.lifecycle?.requestRetirement();
          } finally {
            controlSocket.end();
          }
        },
        waitForRetirement: observeSessionRetirement,
        dispose,
      };
    }

    if (!stdout || !stderr)
      throw new Error("Darwin fixture output capture is unavailable");
    const confirmProbeRetirement = async (
      verify: (state: DarwinFixtureState) => Promise<void>,
      budgetMs?: number,
    ): Promise<DarwinIsolationProbeResult> => {
      const state = await confirmRetirement(async (observed) => {
        await verify(observed);

        return observed;
      }, budgetMs);

      return {
        label,
        launchDomain,
        uid,
        gatePid,
        applied: true,
        retired: true,
        exitCode: state.exitCode,
        stdout: stdout(),
        stderr: stderr(),
      };
    };

    let expectedExit: 0 | 137 = 0;

    cleanupProof = () =>
      confirmProbeRetirement(
        async (state) => assertExpectedRetirementExit(state, 137),
        retirementBudgetMs,
      );
    if (gatePid === null) {
      await confirmProbeRetirement(
        async (observed) => assertExpectedRetirementExit(observed, 0),
        startBudgetMs,
      );
    }

    return {
      label,
      launchDomain,
      uid,
      gatePid,
      channelRoot,
      ...(registration ? { registration } : {}),
      io,
      stop() {
        expectedExit = 137;
        revokeScopeServices();
        try {
          owned?.owner.lifecycle?.requestRetirement();
        } finally {
          controlSocket.end();
        }
      },
      loseControl() {
        expectedExit = 137;
        revokeScopeServices();
        controlSocket.destroy();
      },
      waitForOutput: (pattern) =>
        waitUntil(
          async () => {
            const output = stdout();

            if (pattern.test(output)) return output;
            if (io.readableEnded && errors.readableEnded) {
              throw new Error(
                `Darwin fixture exited before its stdout witness for ${label}: ${stderr()}`,
              );
            }

            return undefined;
          },
          input.timeoutMs,
          `Missing expected Darwin fixture stdout for ${label}`,
        ),
      waitForRetirement(code?: 0 | 137) {
        const initialExpected = code ?? expectedExit;

        return confirmProbeRetirement(async (state) => {
          const currentExpected = code ?? expectedExit;

          if (
            code === undefined &&
            initialExpected === 0 &&
            currentExpected === 137 &&
            !state.signal &&
            (state.exitCode === 0 || state.exitCode === 137)
          )
            return;
          assertExpectedRetirementExit(state, currentExpected);
        });
      },
      waitForKilledMonitorRetirement(verifyAbsence) {
        return confirmProbeRetirement(async (state) => {
          if (state.signal !== "SIGKILL" || state.exitCode !== null)
            throw new Error(
              "Unconfirmed retirement: launchd did not report a killed fixture monitor",
            );
          await verifyAbsence();
        });
      },
      dispose,
    };
  } catch (cause) {
    try {
      await dispose();
      // Exclusive channel allocation succeeded before this try block. After
      // complete cleanup, absence of a bootstrap attempt proves no launch.
      if (!bootstrapAttempted && owned?.output === "session")
        owned.owner.lifecycle?.recordPreflightNoStart?.(owned.owner);
    } catch (cleanup) {
      throw new AggregateError(
        [cause, cleanup],
        `Darwin probe startup and cleanup failed for ${label}`,
        { cause },
      );
    }
    throw cause;
  }
}

export async function launchDarwinIsolationProbe(
  input: DarwinIsolationProbeInput,
): Promise<DarwinIsolationProbeResult> {
  const probe = await startDarwinIsolationProbe(input);

  let result: DarwinIsolationProbeResult;

  try {
    result = await probe.waitForRetirement();
  } catch (cause) {
    try {
      await probe.dispose();
    } catch (cleanup) {
      throw new AggregateError(
        [cause, cleanup],
        "Darwin fixture execution and cleanup failed",
      );
    }
    throw cause;
  }
  await probe.dispose();

  return result;
}
