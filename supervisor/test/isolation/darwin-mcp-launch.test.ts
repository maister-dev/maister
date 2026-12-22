import type { SessionRecord } from "../../src/types.ts";

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { createWriteStream } from "node:fs";
import {
  copyFile,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import pino from "pino";

import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare.ts";
import { readCompanyBindingRequest } from "../../../runtime/execution-host-company-binding.ts";
import { readProjectBindingUpdate } from "../../../runtime/execution-host-project-binding.ts";
import {
  captureDarwinExecutableIdentity,
  startOwnedDarwinSessionProbe,
} from "../../scripts/isolation/darwin-launch.ts";
import { createNativeDeveloperFacadeStarter } from "../../scripts/isolation/darwin-mcp-launch.ts";
import { createAcpConnection } from "../../src/acp-client.ts";
import { captureAcpFrames } from "../../src/bounded-acp-stream.ts";
import { createDurableDarwinScopeOwner } from "../../src/isolation-darwin-bridge.ts";
import { authorityFixture } from "../../src/__tests__/_fixtures/protected-mcp-authority.ts";
import {
  durableDarwinFacadeLauncher,
  protectedMcpFacadeReservation,
} from "../../src/darwin-durable-mcp-facade.ts";
import { openHostState } from "../../src/host-state.ts";
import {
  captureDarwinMcpShim,
  openDarwinOwnedMcp,
} from "../../src/darwin-owned-mcp.ts";
import { workspaceIsolationKey } from "../../src/isolation-store.ts";
import { resolveProtectedMcpAuthority } from "../../src/protected-mcp-authority.ts";
import { assertCanonicalDirectoryNoFollow } from "../../src/workspace-file-root.ts";
import { createDarwinOfflineWorktree } from "../fixtures/darwin-offline-acp.ts";

import {
  openPairedMcpWeb,
  pairedAskId,
  pairedSpecialistAssignmentId,
  pairedSpecialistPath,
  writePairedFacadeEntry,
} from "./darwin-paired-mcp-web-fixture.ts";

const execute = promisify(execFile);

for (const scenario of [
  "paired",
  "paired company specialist fixture",
  "unapplied",
  "preflight",
  "pre-aborted",
  "uncertain",
] as const)
  test(`Darwin MCP companion ${scenario}`, { timeout: 20_000 }, async () => {
    const root = await realpath(await mkdtemp("/tmp/ms-mcp-gate."));
    const gatePath = join(root, "gate");
    const verifierPath = join(root, "verify");
    const entryPath = join(root, "entry.mjs");
    const profilePath = join(root, "profile.sb");
    const workloadProfilePath = join(root, "workload.sb");
    const workloadEntry = join(root, "workload.mjs");
    const shimPath = join(root, "shim.cjs");
    const signal = AbortSignal.timeout(12_000);
    const company = scenario === "paired company specialist fixture";
    const { input: original } = authorityFixture(company ? "company" : "project");
    const { input: foreign } = authorityFixture(company ? "project" : "company");
    const project = company ? foreign.grant.binding : original.grant.binding;
    const specialist = company ? original.grant.binding : foreign.grant.binding;

    assert.equal(original.intent.owner.kind, "acp_session");
    assert.equal(project.kind, "project");
    assert.equal(specialist.kind, "company");
    const projectBinding = { ...project, sourceRevision: "1" };
    const companyBinding = readCompanyBindingRequest({
      companyId: specialist.companyId,
      grantRevision: specialist.grantRevision,
      bindingDigest: specialist.digest,
      action: "install",
    });
    const secret = original.grant.facade.env?.MAISTER_PROJECT_TOKEN;

    assert.ok(secret);
    const observed: string[] = [];
    let retire: (() => Promise<unknown>) | undefined;
    let closeMcp: (() => Promise<void>) | undefined;
    let web: Awaited<ReturnType<typeof openPairedMcpWeb>> | undefined;
    const state = openHostState({ stateDir: join(root, "db") });

    try {
      const worktree = company ? undefined : await createDarwinOfflineWorktree(root);
      const workspace = await assertCanonicalDirectoryNoFollow(
        worktree?.checkout ?? await mkdtemp(join(root, "company.")),
      );
      const projectSlug = company ? "_company" : project.repositoryId;
      assert.equal(state.applyProjectBinding(readProjectBindingUpdate({
        kind: "install",
        projectId: project.repositoryId,
        repositoryId: project.repositoryId,
        revision: project.grantRevision,
        sourceRevision: projectBinding.sourceRevision,
        ref: "refs/heads/fixture",
        locator: "https://repository.example.invalid/fixture.git",
        digest: original.intent.authorityDigest,
      })), "applied");
      assert.equal(state.applyCompanyBinding(companyBinding), "applied");
      const profile = "(version 1)\n(allow default)\n(deny network*)";

      web =
        scenario === "paired" || scenario === "unapplied" || company
          ? await openPairedMcpWeb(
              root,
              secret,
              company ? { sourceRunId: original.intent.owner.runId } : "flow-node",
            )
          : undefined;
      const facade = web
        ? {
            ...original.grant.facade,
            env: {
              ...original.grant.facade.env,
              MAISTER_API_BASE_URL: web.origin,
            },
          }
        : original.grant.facade;
      const input = {
        ...original,
        grant: {
          ...original.grant,
          binding: company ? specialist : projectBinding,
          facade,
          webOrigin: web?.origin ?? original.grant.webOrigin,
        },
        request: { ...original.request, mcpServers: [facade] },
      };
      const facadeProfile = web
        ? `${profile}\n(allow network-outbound (remote tcp "localhost:${web.port}"))`
        : profile;

      await Promise.all([
        writeFile(profilePath, facadeProfile, { mode: 0o600 }),
        web
          ? writePairedFacadeEntry(entryPath, web.cert)
          : copyFile(
              new URL("./darwin-paired-mcp-facade-probe.mjs", import.meta.url),
              entryPath,
            ),
        copyFile(
          new URL("./darwin-paired-mcp-acp-probe.mjs", import.meta.url),
          workloadEntry,
        ),
        copyFile(
          new URL("../../src/protected-mcp-stdio.cjs", import.meta.url),
          shimPath,
        ),
        execute("/usr/bin/clang", [
          "-Wall",
          "-Wextra",
          "-Werror",
          fileURLToPath(
            new URL("../../native/maister-seatbelt-exec.c", import.meta.url),
          ),
          "-o",
          gatePath,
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
          verifierPath,
        ]),
      ]);
      const [gate, node, entry, verifier, shim] = await Promise.all([
        captureDarwinExecutableIdentity(gatePath),
        captureDarwinExecutableIdentity(process.execPath),
        captureDarwinMcpShim(entryPath),
        captureDarwinExecutableIdentity(verifierPath),
        captureDarwinMcpShim(shimPath),
      ]);
      const reservation = {
        ...input.reservation,
        physical: {
          key: workspaceIsolationKey(workspace.realPath),
          generation: 1,
        },
      };
      const target = {
        ...input.intent.target,
        hostKey: state.hostKey,
        storeId: state.storeId,
        bootId: state.bootId,
      };
      const hostSessionId = input.hostSessionId;
      const owner = reservation.owner;

      assert.ok("commandId" in owner);
      assert.ok(reservation.workspace);
      state.setFence(owner.runId, owner.assignmentId, owner.epoch);
      state.insertWorkspace({
        id: reservation.workspace.handle,
        runId: owner.runId,
        projectSlug,
        ...(company ? { companyId: specialist.companyId } : {}),
        kind: company ? "directory" : "git_worktree",
        path: workspace.path,
        realPath: workspace.realPath,
        fileRoots: { workspace },
        repoPath: worktree?.repo ?? null,
        runDir: root,
        adoptedAt: new Date().toISOString(),
        releasedAt: null,
        contextMounts: null,
      });
      const child = protectedMcpFacadeReservation({
        parentExecutionId: reservation.executionId,
        authorityDigest: reservation.authorityDigest,
        hostSessionId,
        expiresAt: input.intent.expiresAt,
      });
      const childId = child.executionId;

      const accepted = {
        commandId: owner.commandId,
        runId: owner.runId,
        assignmentId: owner.assignmentId,
        epoch: owner.epoch,
        kind: "session.create",
        requestDigest: reservation.requestDigest,
        hostSessionId: null,
        hostKey: state.hostKey,
        eventId: null,
        phase: "accepted",
        httpStatus: 202,
        body: {},
        receivedAt: new Date().toISOString(),
        completedAt: null,
      } as const;

      state.putReceipt(
        accepted,
        { kind: "producer", outputBindingCount: 0 },
        reservation,
        child,
      );
      state.recordWorkspaceInput(
        reservation.workspace.handle,
        1,
        reservation.requestDigest,
        company ? "emptyDirectory" : "ownWorktree",
      );
      state.recordWorkspaceMaterialization(
        reservation.workspace.handle,
        1,
        reservation.requestDigest,
      );
      const authorityInput: Parameters<typeof resolveProtectedMcpAuthority>[0] =
        {
          ...input,
          state,
          intent: { ...input.intent, target },
          reservation,
          installedFacade: { command: node.path, entry: entry.path },
        };

      if (web) {
        const declared = {
          name: "declared-http",
          transport: "http" as const,
          url: new URL("/mcp", web.origin).href,
        };

        for (const mcpServers of [[declared], [facade, declared]]) {
          assert.throws(
            () =>
              resolveProtectedMcpAuthority({
                ...authorityInput,
                request: { ...input.request, mcpServers },
              }),
            {
              code: "PRECONDITION",
              details: { reason: "isolation_unavailable", field: "mcp_owner" },
            },
          );
        }
        const foreignFacade = {
          ...foreign.grant.facade,
          env: {
            ...foreign.grant.facade.env,
            MAISTER_API_BASE_URL: web.origin,
            MAISTER_PROJECT_TOKEN: secret,
          },
        };
        assert.throws(
          () => resolveProtectedMcpAuthority({
            ...authorityInput,
            request: { ...input.request, mcpServers: [foreignFacade] },
            grant: {
              ...input.grant,
              binding: company ? projectBinding : specialist,
              facade: foreignFacade,
            },
          }),
          {
            code: "PRECONDITION",
            details: { reason: "isolation_unavailable", field: "mcp_owner" },
          },
        );
        assert.equal(
          state.isolation.get(reservation.executionId)?.phase,
          "pending",
        );
        assert.equal(
          state.isolationMcpFacades.get(reservation.executionId)?.phase,
          "pending",
        );
        assert.equal(web.calls.length, 0);
      }
      const authority = resolveProtectedMcpAuthority(authorityInput);
      const parent = createDurableDarwinScopeOwner(state, {
        reservation,
        workspace,
        hostSessionId,
        async assertCurrent() {},
      });
      const start = createNativeDeveloperFacadeStarter({
        parent,
        node,
        entry,
        gate,
        verifier,
        fixtureRoot: root,
        profilePath,
        profileSha256: createHash("sha256").update(facadeProfile).digest("hex"),
      });
      const launch = durableDarwinFacadeLauncher(state, (callbacks) =>
        scenario === "uncertain"
          ? Promise.reject(
              new DOMException(
                "Native bootstrap outcome is unknown",
                "AbortError",
              ),
            )
          : start({
              ...callbacks,
              register(witness, workerPid) {
                assert.notEqual(witness.monitorPid, workerPid);
                assert.notEqual(
                  witness.scopeKey,
                  state.isolation.get(reservation.executionId)
                    ?.native_scope_key,
                );
                callbacks.register(witness, workerPid);
                assert.equal(
                  state.isolationMcpFacades.get(reservation.executionId)
                    ?.worker_pid,
                  workerPid,
                );
                observed.push("registered");
              },
              assertReleaseAuthority() {
                assert.equal(observed[0], "registered");
                callbacks.assertReleaseAuthority();
                observed.push("release-authority");
              },
              hold() {
                callbacks.hold();
                assert.fail("The companion should retire conclusively");
              },
              recordRetirement(proof) {
                assert.equal(
                  proof.kind,
                  scenario === "preflight" ? "no_start" : "scope_empty",
                );
                assert.match(proof.retirementDigest, /^[0-9a-f]{64}$/u);
                callbacks.recordRetirement(proof);
                observed.push("retired");
              },
            }),
      );
      const mcp = await openDarwinOwnedMcp({
        authority,
        shim,
        node,
        verifier,
        ownerSignal: signal,
        privateRoot: await assertCanonicalDirectoryNoFollow(root),
        launchRegisteredFacade:
          scenario === "pre-aborted"
            ? (request) => launch({ ...request, signal: AbortSignal.abort() })
            : launch,
        requestWorkloadRetirement: () => {
          void retire?.();
        },
      });

      closeMcp = mcp.close;
      assert.throws(() => mcp.descriptorForAcp(), /authority is unavailable/);
      const workloadProfile = [
        profile,
        "(deny file-write*)",
        ...(company ? [] : [
          `(allow file-write* (subpath ${JSON.stringify(workspace.realPath)}))`,
        ]),
        mcp.seatbeltRule,
      ].join("\n");

      await writeFile(workloadProfilePath, workloadProfile, { mode: 0o600 });
      if (scenario === "preflight")
        await writeFile(entryPath, "// Replaced after the trusted entry pin\n");
      const pendingWorkload = startOwnedDarwinSessionProbe({
        gatePath,
        gateIdentity: gate,
        gatePeerVerifier: verifier,
        fixtureRoot: root,
        workingDirectory: workspace.realPath,
        profilePath: workloadProfilePath,
        profileSha256: createHash("sha256")
          .update(workloadProfile)
          .digest("hex"),
        executable: node.path,
        executableIdentity: node,
        args: web
          ? [
              workloadEntry,
              String(web.port),
              join(root, "unapproved-edit.txt"),
              join(root, `owned.${reservation.executionId}`, "ctrl"),
              join(root, `owned.${childId}`, "ctrl"),
              ...(company ? [pairedSpecialistAssignmentId] : []),
            ]
          : [workloadEntry],
        owner: parent,
        signal,
        scopeServices: [mcp],
        timeoutMs: 12_000,
        mode: { kind: "developer" },
      });

      if (!web) {
        await assert.rejects(pendingWorkload);
        const companion = state.isolationMcpFacades.get(
          reservation.executionId,
        );
        const workload = state.isolation.get(reservation.executionId);

        const noStart = scenario !== "uncertain";

        assert.deepEqual(observed, []);
        assert.ok(!(await readdir(root)).includes(`owned.${childId}`));
        assert.equal(companion?.native_scope_key, null);
        assert.equal(companion?.phase, noStart ? "retired" : "held");
        assert.equal(companion?.retirement_kind, noStart ? "no_start" : null);
        assert.equal(workload?.phase, noStart ? "retired" : "held");

        return;
      }
      const workload = await pendingWorkload;
      let stopping: Promise<unknown> | undefined;

      retire = () =>
        (stopping ??= (async () => {
          workload.stop();
          try {
            await workload.waitForRetirement();
          } finally {
            await workload.dispose();
          }
        })());
      workload.stderr.resume();
      const plist = await readFile(
        join(root, `owned.${childId}`, "fixture.plist"),
        "utf8",
      );
      const recovery = await readFile(
        join(root, `recovery.${childId}.json`),
        "utf8",
      );

      assert.ok(!plist.includes(secret) && !recovery.includes(secret));
      assert.ok(
        !plist.includes(input.grant.webOrigin) &&
          !recovery.includes(input.grant.webOrigin),
      );
      const logPath = join(root, "acp.log");
      const log = createWriteStream(logPath);
      const frames: string[] = [];
      const record: SessionRecord = {
        sessionId: hostSessionId,
        adapter: "codex",
        runId: owner.runId,
        projectSlug,
        stepId: input.request.stepId,
        sessionName: "default",
        status: "live",
        pid: workload.registration.workerPid,
        startedAt: accepted.receivedAt,
        logPath,
        worktreePath: workspace.realPath,
        executionWorkspaceId: reservation.workspace.handle,
        assignmentId: owner.assignmentId,
        assignmentEpoch: owner.epoch,
        createdByCommandId: owner.commandId,
        monotonicId: 0,
      };
      const acp = await createAcpConnection({
        stdin: workload.io,
        sessionId: hostSessionId,
        worktreePath: workspace.realPath,
        record,
        emitter: new EventEmitter(),
        logger: pino({ enabled: false }),
        adapter: "codex",
        mcpServers: [mcp.descriptorForAcp()],
        stdoutSource: captureAcpFrames({
          source: workload.io,
          directory: root,
          log,
          onLine: (line) => frames.push(line),
          onFailure: () => workload.stop(),
          onDrained() {},
        }),
      });

      assert.equal(acp.acpSessionId, "paired-acp");
      assert.equal(authority.canCallTools(), false);
      assert.equal(web.calls.length, 0);
      if (scenario === "unapplied") {
        await assert.rejects(
          acp.connection.prompt({
            sessionId: acp.acpSessionId,
            prompt: [{ type: "text", text: "Check missing tool authority" }],
          }),
        );
        assert.equal(web.calls.length, 0);
        await workload.waitForRetirement();
        assert.equal(
          state.isolationMcpFacades.get(reservation.executionId)?.retirement_kind,
          "scope_empty",
        );
        return;
      }

      const applied = {
        version: 1,
        executionId: reservation.executionId,
        hostSessionId,
        driver: "darwin_seatbelt",
        class: "isolated",
        appliedAt: new Date().toISOString(),
        authorityDigest: authority.intent.authorityDigest,
        policyDigest: authority.intent.policyDigest,
        owner: authority.intent.owner,
        target,
      } as const;
      const result = {
        sessionId: hostSessionId,
        acpSessionId: acp.acpSessionId,
        steeringSupported: false,
        isolationApplied: applied,
      };

      state.putReceiptWithRuntimeEvent(
        {
          ...accepted,
          phase: "completed",
          httpStatus: 201,
          completedAt: applied.appliedAt,
          body: result,
        },
        {
          draft: {
            runId: owner.runId,
            assignmentId: owner.assignmentId,
            assignmentEpoch: owner.epoch,
            hostSessionId,
            occurredAt: applied.appliedAt,
            eventType: "session.created",
            payload: {
              createdByCommandId: owner.commandId,
              adapter: "codex",
              sessionName: "default",
              acpSessionId: acp.acpSessionId,
              steeringSupported: false,
              isolationApplied: applied,
            },
          },
        },
        undefined,
        {
          executionId: reservation.executionId,
          capabilityDigest: reservation.capabilityDigest,
          policyDigest: reservation.policyDigest,
          requestDigest: reservation.requestDigest,
          appliedDigest: workspaceEvidenceDigest(applied),
        },
      );
      assert.equal(authority.canCallTools(), true);
      const response = await acp.connection.prompt({
        sessionId: acp.acpSessionId,
        prompt: [{ type: "text", text: "Check fixture tool authority" }],
      });

      assert.equal(response.stopReason, "end_turn");
      const transcript = frames.join("\n");

      assert.ok(transcript.includes(pairedAskId));
      if (company) {
        assert.deepEqual(web.calls, [
          {
            method: "POST",
            path: pairedSpecialistPath,
            authorized: true,
            body: {
              expectedRevision: 4,
              inputRevision: 1,
              idempotencyKey: "paired-specialist-fixture",
              question: "May the specialist proceed?",
              reTriggerMode: "agent",
              schema: {
                kind: "structured_ask",
                version: 2,
                sections: [
                  {
                    title: "Review",
                    questions: [
                      {
                        id: "approve",
                        type: "boolean",
                        label: "Approve?",
                        required: true,
                      },
                    ],
                  },
                ],
              },
            },
          },
        ]);
      } else {
        const edit = join(workspace.realPath, "approved-edit.txt");

        await assert.rejects(readFile(edit), { code: "ENOENT" });
        const humanAnswer = { requestId: pairedAskId, answers: { approve: true } };
        const resumed = await acp.connection.prompt({
          sessionId: acp.acpSessionId,
          prompt: [{ type: "text", text: JSON.stringify(humanAnswer) }],
        });

        assert.equal(resumed.stopReason, "end_turn");
        assert.equal(await readFile(edit, "utf8"), JSON.stringify(humanAnswer));
        await assert.rejects(readFile(join(root, "unapproved-edit.txt")), {
          code: "ENOENT",
        });
        assert.deepEqual(web.calls, [
          {
            method: "POST",
            path: "/api/v1/ext/flow-node/human-asks",
            authorized: true,
            body: {
              requestKey: "paired-review-fixture",
              question: "May the fixture proceed?",
              schema: {
                kind: "structured_ask",
                version: 2,
                sections: [
                  {
                    id: "review",
                    questions: [
                      {
                        id: "approve",
                        type: "boolean",
                        label: "Approve?",
                        required: true,
                      },
                    ],
                  },
                ],
              },
            },
          },
        ]);
      }
      assert.ok(!transcript.includes(secret));
      assert.ok(!transcript.includes(input.grant.webOrigin));
      assert.ok(observed.includes("release-authority"));
      const beforeRevocation = frames.length;
      const revokedPrompt = assert.rejects(
        acp.connection.prompt({
          sessionId: acp.acpSessionId,
          prompt: [{ type: "text", text: "Check in-flight revocation" }],
        }),
      );

      await Promise.race([
        web.revocationRequest,
        revokedPrompt.then(() =>
          assert.fail("ACP settled before the held request reached the endpoint"),
        ),
      ]);
      assert.equal(web.calls.length, 2);
      assert.equal(web.calls.at(-1)?.authorized, true);
      if (company) {
        assert.equal(state.applyCompanyBinding(readCompanyBindingRequest({
          ...companyBinding,
          grantRevision: companyBinding.grantRevision + 1,
        })), "applied");
      } else {
        state.setFence(owner.runId, owner.assignmentId, owner.epoch + 1);
      }
      assert.equal(authority.canCallTools(), false);
      await revokedPrompt;
      await web.revocationConnectionClosed;
      assert.equal(web.calls.length, 2);
      assert.ok(
        frames.slice(beforeRevocation).every((frame) => !frame.includes(pairedAskId)),
      );
      await retire();
      retire = undefined;
      assert.throws(() => mcp.descriptorForAcp(), /authority is unavailable/);
      assert.equal(observed.at(-1), "retired");
      assert.equal(
        state.isolation.get(reservation.executionId)?.retirement_kind,
        "scope_empty",
      );
      assert.equal(
        state.isolationMcpFacades.get(reservation.executionId)?.retirement_kind,
        "scope_empty",
      );
    } finally {
      try {
        await retire?.();
        await closeMcp?.();
      } finally {
        state.close();
        await web?.close();
      }
      if (!(await readdir(root)).some((name) => name.startsWith("owned.")))
        await rm(root, { recursive: true, force: true });
    }
  });
