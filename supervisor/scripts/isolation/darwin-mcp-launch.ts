import type { DarwinExecutableIdentity } from "../../src/darwin-executable-identity.ts";
import type { NativeProtectedFacadeStart } from "../../src/darwin-durable-mcp-facade.ts";
import type { DarwinOwnedScopeOwner } from "../../src/darwin-owned-scope.ts";

import { PassThrough, Writable } from "node:stream";

import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare.ts";
import { verifyDarwinMcpShim } from "../../src/darwin-owned-mcp.ts";
import { protectedMcpUnavailable } from "../../src/protected-mcp-authority.ts";

import { startOwnedDarwinSessionProbe } from "./darwin-launch.ts";

/** Host-only developer launcher for an exact installed façade and prequalified profile. */
export function createNativeDeveloperFacadeStarter(
  options: Readonly<{
    parent: DarwinOwnedScopeOwner;
    fixtureRoot: string;
    gate: DarwinExecutableIdentity;
    verifier: DarwinExecutableIdentity;
    node: DarwinExecutableIdentity;
    entry: DarwinExecutableIdentity;
    profilePath: string;
    profileSha256: string;
  }>,
): NativeProtectedFacadeStart {
  const { parent } = options;

  return async (input) => {
    const { authority, executionId, signal } = input;
    const reservation = { ...authority.reservation, executionId };
    const args = authority.facade.args;

    try {
      if (
        authority.facade.command !== options.node.path ||
        args.length !== 2 ||
        args[0] !== options.entry.path ||
        args[1] !== "--stdio" ||
        parent.reservation.executionId !== authority.reservation.executionId ||
        parent.hostSessionId !== authority.hostSessionId
      )
        throw protectedMcpUnavailable();

      await verifyDarwinMcpShim(options.entry);
      signal.throwIfAborted();
    } catch (cause) {
      // No launchd call has been attempted. Once the native starter is called,
      // only its verified lifecycle may settle the original child.
      try {
        input.recordPreflightNoStart();
      } catch (retirementError) {
        throw new AggregateError(
          [cause, retirementError],
          "Protected MCP preflight and retirement failed",
        );
      }
      throw cause;
    }
    let registered = false;
    const transport = await startOwnedDarwinSessionProbe({
      gatePath: options.gate.path,
      gateIdentity: options.gate,
      gatePeerVerifier: options.verifier,
      fixtureRoot: options.fixtureRoot,
      workingDirectory: parent.workspace.realPath,
      profilePath: options.profilePath,
      profileSha256: options.profileSha256,
      executable: options.node.path,
      executableIdentity: options.node,
      args,
      facadeEnvironment: { facadeAuthority: authority },
      mode: { kind: "developer" },
      timeoutMs: Math.min(60_000, authority.intent.policy.limits.timeoutMs),
      signal,
      owner: {
        reservation,
        hostSessionId: authority.hostSessionId,
        target: parent.target,
        workspace: parent.workspace,
        registerScope: async (scope) => {
          input.register(scope.registration.witness, scope.workerPid);
          registered = true;
        },
        async assertCurrent() {
          await verifyDarwinMcpShim(options.entry);
          input.assertReleaseAuthority();
        },
        assertReleaseAuthority: input.assertReleaseAuthority,
        lifecycle: {
          requestRetirement() {},
          holdUncertainRetirement: input.hold,
          recordPreflightNoStart: input.recordPreflightNoStart,
          recordVerifiedRetirement(evidence) {
            const { scope, terminal, authorizationSent } = evidence;
            const { witness } = scope.registration;
            const retirementDigest = workspaceEvidenceDigest({
              protocol: "darwin-native-mcp-facade-retirement.v1",
              parentExecutionId: authority.reservation.executionId,
              executionId,
              target: parent.target,
              witness,
              workerPid: scope.workerPid,
              terminal,
              authorizationSent,
            });

            if (registered) {
              input.recordRetirement({
                kind: "scope_empty",
                nativeScopeKey: witness.scopeKey,
                retirementDigest,
              });
            } else if (!authorizationSent && terminal.exitCode === 137) {
              input.recordRetirement({ kind: "no_start", retirementDigest });
            } else {
              input.hold();
              throw protectedMcpUnavailable();
            }
          },
        },
      },
    });
    const terminated = new AbortController();

    transport.io.once("close", () => terminated.abort());
    transport.stderr.resume();
    // The protocol bridge owns these views. The native transport keeps its
    // original channel until the monitor's terminal witness has been read.
    const stdin = new Writable({
      write(chunk, encoding, done) {
        transport.io.write(chunk, encoding, done);
      },
    });
    const stdout = new PassThrough();

    transport.io.pipe(stdout);

    return {
      witness: transport.registration.registration.witness,
      stdin,
      stdout,
      signal: terminated.signal,
      async retire() {
        transport.io.resume();
        transport.stop();
        try {
          await transport.waitForRetirement();
        } finally {
          await transport.dispose();
        }
      },
    };
  };
}
