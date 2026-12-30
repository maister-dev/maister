import type { Readable, Writable } from "node:stream";
import type { DarwinExecutableIdentity } from "./darwin-executable-identity";
import type { DarwinOwnedScopeService } from "./darwin-owned-scope";
import type { WorkspaceFileRoot } from "./workspace-file-root";
import type { ProtectedMcpAuthority } from "./protected-mcp-authority";

import { lstat, mkdtemp, realpath, rmdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

import { canonicalCommandJson } from "../../runtime/command-json";

import { verifyExecutableIdentity } from "./darwin-executable-identity";
import {
  assertCanonicalDirectoryNoFollow,
  verifyWorkspaceFileRoot,
} from "./workspace-file-root";
import { bindDarwinScopePeers } from "./darwin-peer-proof";
import { protectedMcpUnavailable } from "./protected-mcp-authority";
import { listenProtectedMcpIpc } from "./protected-mcp-ipc";

export type RegisteredFacade = Readonly<{
  scopeKey: string;
  parentExecutionId: string;
  stdin: Writable;
  stdout: Readable;
  signal: AbortSignal;
  /** Resolve after positive native retirement and its durable record. */
  retire: () => Promise<Readonly<{ scopeKey: string; reason: "scope_empty" }>>;
}>;

export type FacadeLauncher = (
  input: Readonly<{
    authority: ProtectedMcpAuthority;
    workloadScopeKey: string;
    signal: AbortSignal;
  }>,
) => Promise<RegisteredFacade>;

export type DarwinOwnedMcp = DarwinOwnedScopeService &
  Readonly<{
    seatbeltRule: string;
    profile: Readonly<{ node: DarwinExecutableIdentity; shim: DarwinExecutableIdentity }>;
    descriptorForAcp: () => {
      name: string;
      transport: "stdio";
      command: string;
      args: [string, string];
    };
  }>;

/** Capture the installed regular shim, which Node loads as data. */
export async function captureDarwinMcpShim(
  path: string,
): Promise<DarwinExecutableIdentity> {
  const canonical = await realpath(path);
  const stat = await lstat(canonical, { bigint: true });

  if (!stat.isFile()) throw protectedMcpUnavailable();

  return {
    path: canonical,
    device: stat.dev,
    inode: stat.ino,
    size: stat.size,
    changeNs: stat.ctimeNs,
  };
}

export async function verifyDarwinMcpShim(
  expected: DarwinExecutableIdentity,
): Promise<void> {
  const actual = await captureDarwinMcpShim(expected.path);

  if (
    actual.path !== expected.path ||
    actual.device !== expected.device ||
    actual.inode !== expected.inode ||
    actual.size !== expected.size ||
    actual.changeNs !== expected.changeNs
  )
    throw protectedMcpUnavailable();
}

/** Requires an installed shim and an independently durable façade launcher from host composition. */
export async function openDarwinOwnedMcp(
  input: Readonly<{
    authority: ProtectedMcpAuthority;
    privateRoot: WorkspaceFileRoot;
    shim: DarwinExecutableIdentity;
    node: DarwinExecutableIdentity;
    verifier: DarwinExecutableIdentity;
    ownerSignal: AbortSignal;
    launchRegisteredFacade: FacadeLauncher;
    requestWorkloadRetirement: (cause: unknown) => void;
  }>,
): Promise<DarwinOwnedMcp> {
  const { authority, ownerSignal } = input;
  const { intent, reservation } = authority;
  const exactReservation = canonicalCommandJson(reservation);

  if (
    !authority.isOwnerCurrent() ||
    ownerSignal.aborted ||
    !isAbsolute(input.shim.path) ||
    !isAbsolute(input.node.path) ||
    Buffer.byteLength(join(input.privateRoot.realPath, "m.XXXXXX", "s")) >= 104
  )
    throw protectedMcpUnavailable();

  const shim = Object.freeze({ ...input.shim });
  const node = Object.freeze({ ...input.node });

  await Promise.all([
    verifyDarwinMcpShim(shim),
    verifyExecutableIdentity(node.path, node),
    verifyWorkspaceFileRoot(input.privateRoot),
  ]);
  const directory = await mkdtemp(join(input.privateRoot.realPath, "m."));
  const endpointRoot = await assertCanonicalDirectoryNoFollow(directory);
  const endpoint = join(directory, "s");
  const controller = new AbortController();
  const lifetime = AbortSignal.any([ownerSignal, controller.signal]);
  const elapsedDeadline =
    performance.now() +
    Math.min(
      intent.policy.limits.timeoutMs,
      Date.parse(intent.expiresAt) - Date.now(),
    );
  let binding: Promise<void> | undefined;
  let live: Readonly<{ scopeKey: string; signal: AbortSignal }> | undefined;
  let finished: Promise<void> | undefined;
  let workloadRetirementNotification: Promise<void> | undefined;
  let retirement: Promise<void> | undefined;
  let closure: Promise<void> | undefined;

  return Object.freeze({
    seatbeltRule: `(allow network-outbound (remote unix-socket (path-literal ${JSON.stringify(endpoint)})))`,
    profile: Object.freeze({ node, shim }),
    descriptorForAcp() {
      if (
        !live ||
        live.signal.aborted ||
        !authority.isRegisteredScope(live.scopeKey)
      )
        throw protectedMcpUnavailable();

      return {
        name: authority.facade.name,
        transport: "stdio",
        command: node.path,
        args: [shim.path, endpoint],
      };
    },
    bindScope(scope, inspectMonitor, target) {
      if (binding) throw protectedMcpUnavailable();
      const { registration } = scope;
      const { witness } = registration;

      binding = (async () => {
        if (
          witness.driver !== "darwin_seatbelt" ||
          canonicalCommandJson(scope.reservation) !== exactReservation ||
          registration.executionId !== reservation.executionId ||
          registration.capabilityDigest !== reservation.capabilityDigest ||
          registration.policyDigest !== reservation.policyDigest ||
          registration.requestDigest !== reservation.requestDigest ||
          target.hostKey !== intent.target.hostKey ||
          target.storeId !== intent.target.storeId ||
          target.bootId !== intent.target.bootId ||
          !authority.isRegisteredScope(witness.scopeKey)
        )
          throw protectedMcpUnavailable();
        const peers = await bindDarwinScopePeers({
          verifier: input.verifier,
          monitorPid: witness.monitorPid,
          inspectMonitor,
          signal: lifetime,
        });

        if (peers.coalitionId !== witness.scopeKey)
          throw protectedMcpUnavailable();
        lifetime.throwIfAborted();
        const facade = await input.launchRegisteredFacade({
          authority,
          workloadScopeKey: witness.scopeKey,
          signal: lifetime,
        });

        if (
          !/^[1-9][0-9]{0,19}$/u.test(facade.scopeKey) ||
          facade.scopeKey === witness.scopeKey ||
          facade.parentExecutionId !== reservation.executionId
        )
          throw protectedMcpUnavailable();

        function retireFacade(): Promise<void> {
          retirement ??= facade.retire().then((proof) => {
            if (
              proof.scopeKey !== facade.scopeKey ||
              proof.reason !== "scope_empty"
            )
              throw protectedMcpUnavailable();
          });

          return retirement;
        }

        try {
          await Promise.all([
            verifyDarwinMcpShim(shim),
            verifyExecutableIdentity(node.path, node),
            verifyWorkspaceFileRoot(endpointRoot),
          ]);
          lifetime.throwIfAborted();
          if (!authority.isRegisteredScope(witness.scopeKey))
            throw protectedMcpUnavailable();
          const serviceSignal = AbortSignal.any([lifetime, facade.signal]);
          const ipc = await listenProtectedMcpIpc({
            path: endpoint,
            provePeer: peers.unix,
            facade: {
              stdin: facade.stdin,
              stdout: facade.stdout,
              retire: retireFacade,
            },
            ownerSignal: serviceSignal,
            isOwnerCurrent: () => authority.isRegisteredScope(witness.scopeKey),
            canCallTools: authority.canCallTools,
            expiresAtMs: Date.parse(intent.expiresAt),
            leaseMs: Math.floor(elapsedDeadline - performance.now()),
          });

          finished = ipc.finished;
          live = { scopeKey: witness.scopeKey, signal: serviceSignal };
          workloadRetirementNotification = finished.then(
            () => {
              live = undefined;
              if (!lifetime.aborted)
                input.requestWorkloadRetirement(protectedMcpUnavailable());
            },
            (cause: unknown) => {
              live = undefined;
              if (!lifetime.aborted) input.requestWorkloadRetirement(cause);
            },
          );
          void workloadRetirementNotification.catch(() => {});
        } catch (cause) {
          await retireFacade();
          throw cause;
        }
      })();

      return binding;
    },
    revoke() {
      controller.abort();
    },
    close() {
      controller.abort();
      closure ??= (async () => {
        await binding?.catch(() => {});
        await finished?.catch(() => {});
        await retirement;
        await workloadRetirementNotification;
        await verifyWorkspaceFileRoot(endpointRoot);
        await rmdir(directory);
      })();

      return closure;
    },
  } satisfies DarwinOwnedMcp);
}
