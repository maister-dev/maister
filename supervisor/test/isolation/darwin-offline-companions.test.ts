import type { WorkspaceAssignmentOwner } from "../../../runtime/workspace-prepare";
import type { BootedHost } from "../../src/__tests__/_fixtures/boot-host";

import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { release } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  isolationCapabilityDigest,
  parseIsolationIntent,
} from "../../../runtime/execution-isolation";
import { resolveIsolationPolicy } from "../../../runtime/isolation-access-policy";
import {
  capabilityCompanionObjectId,
  type CapabilityCompanionKind,
} from "../../../runtime/runtime-object-identity";
import {
  bootHost,
  completePrompt,
  envelope,
  fixtureIsolationCapability,
  fixtureSupervisorRelease,
  postJson,
} from "../../src/__tests__/_fixtures/boot-host";
import { openHostState } from "../../src/host-state";
import { ProtectedSessionCreateResultSchema } from "../../src/runtime-events";
import { assertCanonicalDirectoryNoFollow } from "../../src/workspace-file-root";
import {
  createDarwinOfflineAcpFixture,
  createDarwinOfflineWorktree,
  offlineEdit,
  offlineEditPath,
} from "../fixtures/darwin-offline-acp";
import { materializeEmptyInputs } from "../fixtures/darwin-offline-workspace";

const stepId = "fixture";
const nodeAttemptId = "attempt-a";
const profileText = '{"enforced":[],"instructed":[]}\n';
const instructionsText = "# Capability profile\n\nNo capabilities selected.\n";

async function publish(
  host: BootedHost,
  fence: WorkspaceAssignmentOwner,
  kind: CapabilityCompanionKind,
  content: string,
  sourceId: string,
): Promise<string> {
  const profile = kind === "capability_profile";
  const sha256 = createHash("sha256").update(content).digest("hex");
  const objectId = capabilityCompanionObjectId({
    ...fence,
    kind,
    sourceId,
    sha256,
  });
  const reserved = await postJson(
    host.url + "/runtime-objects",
    envelope("runtime_object.reserve", fence, {
      objectId,
      kind,
      logicalName:
        stepId +
        (profile ? "-capability-profile.json" : "-capability-instructions.md"),
      mimeType: profile ? "application/json" : "text/markdown",
      sizeBytes: Buffer.byteLength(content),
      sha256,
      generation: 1,
      retentionClass: "run",
    }),
  );

  assert.equal(reserved.status, 201, JSON.stringify(reserved.body));
  const upload = await fetch(
    host.url + "/runtime-objects/" + objectId + "/content",
    {
      method: "PUT",
      headers: {
        "content-type": "application/octet-stream",
        "content-digest":
          "sha-256=:" + Buffer.from(sha256, "hex").toString("base64") + ":",
        "x-maister-command-id": randomUUID(),
        "x-maister-command-issued-at": new Date().toISOString(),
        "x-maister-assignment-id": fence.assignmentId,
        "x-maister-assignment-epoch": String(fence.assignmentEpoch),
        "x-maister-object-generation": "1",
        "x-maister-sha256": sha256,
      },
      body: content,
    },
  );

  assert.equal(upload.status, 200, await upload.text());

  return objectId;
}

test(
  "protected Flow grants only its sealed companions to the real native ACP process",
  { timeout: 30_000 },
  async () => {
    assert.equal(process.platform, "darwin");
    assert.ok(process.arch === "arm64" || process.arch === "x64");
    const root = await realpath(await mkdtemp("/tmp/ms-companions."));
    const homeRoot = join(root, "homes");
    const stateDir = join(root, "db");
    const state = openHostState({ stateDir });
    const objects = join(stateDir, "runtime-objects");
    const fence = {
      kind: "assignment",
      hostKey: state.hostKey,
      runId: randomUUID(),
      assignmentId: randomUUID(),
      assignmentEpoch: 1,
    } as const;
    const foreign = {
      ...fence,
      runId: randomUUID(),
      assignmentId: randomUUID(),
    };
    const siblingId = capabilityCompanionObjectId({
      ...foreign,
      kind: "capability_instructions",
      sourceId: nodeAttemptId,
      sha256: createHash("sha256").update("foreign sibling\n").digest("hex"),
    });
    const siblingPath = join(objects, siblingId + ".1");
    let host: BootedHost | undefined;
    let launches = 0;
    let mutateAtBarrier: (() => Promise<void>) | undefined;
    let registeredExecutionId: string | undefined;
    let authorizationSent: boolean | undefined;

    try {
      await mkdir(homeRoot, { mode: 0o700 });
      const [worktree, fixture, installedRelease, homeParent] =
        await Promise.all([
          createDarwinOfflineWorktree(root),
          createDarwinOfflineAcpFixture(root, {
            profile: profileText,
            instructions: instructionsText,
            siblingPath,
          }),
          fixtureSupervisorRelease(root),
          assertCanonicalDirectoryNoFollow(homeRoot),
        ]);
      const workspace = await assertCanonicalDirectoryNoFollow(
        worktree.checkout,
      );
      const capability = {
        ...fixtureIsolationCapability(state),
        osVersion: release(),
        arch: process.arch,
      };
      const activeHost = await bootHost({
        runtimeRoot: root,
        hostState: state,
        spawnOverrides: {},
        installedRelease,
        verifiedIsolation: () => capability,
        offlineIsolation: {
          homeParent,
          assertRunnerReady() {},
          start(input) {
            launches++;
            const mutate = mutateAtBarrier;

            if (!mutate) return fixture.start(input);
            const { lifecycle } = input.owner;

            assert.ok(lifecycle);

            return fixture.start({
              ...input,
              owner: {
                ...input.owner,
                lifecycle: {
                  ...lifecycle,
                  recordVerifiedRetirement(retirement) {
                    lifecycle.recordVerifiedRetirement(retirement);
                    authorizationSent = retirement.authorizationSent;
                  },
                },
                async assertCurrent() {
                  const executionId = input.owner.reservation.executionId;

                  assert.equal(
                    state.isolation.get(executionId)?.phase,
                    "registered",
                  );
                  registeredExecutionId = executionId;
                  await mutate();
                  await input.owner.assertCurrent();
                },
              },
            });
          },
        },
      });

      host = activeHost;
      const handle = "ws_" + "a".repeat(32);

      state.setFence(fence.runId, fence.assignmentId, fence.assignmentEpoch);
      state.setFence(
        foreign.runId,
        foreign.assignmentId,
        foreign.assignmentEpoch,
      );
      state.insertWorkspace({
        id: handle,
        runId: fence.runId,
        projectSlug: "fixture",
        kind: "git_worktree",
        path: workspace.realPath,
        realPath: workspace.realPath,
        fileRoots: { workspace },
        repoPath: worktree.repo,
        runDir: join(root, ".maister", "fixture", "runs", fence.runId),
        adoptedAt: new Date().toISOString(),
        releasedAt: null,
        contextMounts: null,
      });
      await materializeEmptyInputs(host, fence, handle);
      const resolution = resolveIsolationPolicy({
        platform: { required: true, workspace: "worktree", network: "none" },
        restrictions: [],
        assignedGrants: {},
        demand: { required: true, workspace: "worktree", network: "none" },
      });

      assert.ok(resolution.allowed);
      const [
        profileId,
        instructionsId,
        foreignInstructionsId,
        corruptProfileId,
        foreignAttemptId,
        stepProfileId,
        stepInstructionsId,
      ] = await Promise.all([
        publish(host, fence, "capability_profile", profileText, nodeAttemptId),
        publish(
          host,
          fence,
          "capability_instructions",
          instructionsText,
          nodeAttemptId,
        ),
        publish(
          host,
          foreign,
          "capability_instructions",
          "foreign sibling\n",
          nodeAttemptId,
        ),
        publish(
          host,
          fence,
          "capability_profile",
          "different profile\n",
          nodeAttemptId,
        ),
        publish(
          host,
          fence,
          "capability_instructions",
          instructionsText,
          "attempt-b",
        ),
        publish(host, fence, "capability_profile", profileText, stepId),
        publish(
          host,
          fence,
          "capability_instructions",
          instructionsText,
          stepId,
        ),
      ]);

      await writeFile(
        join(objects, corruptProfileId + ".1"),
        "tampered profile!\n",
      );
      const create = (
        commandId: string,
        attempt: string | undefined,
        capabilityProfileObjectId: string,
        capabilityInstructionsObjectId?: string,
      ) => {
        const intent = parseIsolationIntent({
          version: 1,
          owner: {
            kind: "acp_session",
            commandId,
            runId: fence.runId,
            assignmentId: fence.assignmentId,
            assignmentEpoch: fence.assignmentEpoch,
            slot: "default",
          },
          target: {
            hostKey: state.hostKey,
            storeId: state.storeId,
            bootId: state.bootId,
            workspace: { id: handle, generation: 1 },
            capabilityDigest: isolationCapabilityDigest(capability),
          },
          policy: resolution.policy,
          policyDigest: resolution.policyDigest,
          authorityDigest: "b".repeat(64),
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
        });

        return postJson(
          activeHost.url + "/sessions",
          envelope(
            "session.create",
            fence,
            {
              executionWorkspaceId: handle,
              sessionName: "default",
              stepId,
              nodeAttemptId: attempt,
              executor: { agent: "codex", model: "fixture" },
              runner: {
                version: 1,
                runnerId: "codex-default",
                adapter: "codex",
                capabilityAgent: "codex",
                model: "fixture",
                provider: { kind: "openai" },
                permissionPolicy: "default",
              },
              isolationIntent: intent,
              capabilityProfileObjectId,
              capabilityInstructionsObjectId,
            },
            commandId,
          ),
        );
      };

      const commandId = randomUUID();
      const applied = await create(
        commandId,
        nodeAttemptId,
        profileId,
        instructionsId,
      );

      assert.equal(applied.status, 201, JSON.stringify(applied.body));
      assert.equal(launches, 1);
      const result = ProtectedSessionCreateResultSchema.parse(applied.body);
      const prompt = await completePrompt(
        host,
        result.sessionId,
        envelope("session.prompt", fence, {
          stepId,
          prompt: "Edit the assigned offline fixture",
          isolationBinding: {
            version: 1,
            createCommandId: commandId,
            executionId: result.isolationApplied.executionId,
            policyDigest: resolution.policyDigest,
          },
        }),
      );

      assert.equal(prompt.status, 200, JSON.stringify(prompt.body));
      assert.equal(
        await readFile(join(worktree.checkout, offlineEditPath), "utf8"),
        offlineEdit,
      );
      assert.equal(
        await readFile(join(objects, profileId + ".1"), "utf8"),
        profileText,
      );
      assert.equal(
        await readFile(join(objects, instructionsId + ".1"), "utf8"),
        instructionsText,
      );
      assert.equal(await readFile(siblingPath, "utf8"), "foreign sibling\n");
      const stopped = await postJson(
        host.url + "/sessions/" + result.sessionId,
        envelope("session.delete", fence),
        "DELETE",
      );

      assert.equal(stopped.status, 204, JSON.stringify(stopped.body));
      assert.equal(
        state.isolation.get(result.isolationApplied.executionId)?.phase,
        "retired",
      );
      assert.equal(
        state.sessionProcessesForRun(fence.runId)[0]?.phase,
        "released",
      );

      for (const [profile, instructions, reason] of [
        [profileId, undefined, "isolation_unavailable"],
        [profileId, foreignInstructionsId, "assignment_fenced"],
        [profileId, foreignAttemptId, "command_invariant_conflict"],
        [profileId, profileId, "command_invariant_conflict"],
        [corruptProfileId, instructionsId, "runtime_object_integrity_mismatch"],
      ] as const) {
        const refused = await create(
          randomUUID(),
          nodeAttemptId,
          profile,
          instructions,
        );

        assert.ok(refused.status >= 400, JSON.stringify(refused.body));
        assert.match(JSON.stringify(refused.body), new RegExp(reason, "u"));
        assert.equal(launches, 1);
      }

      const absentAttempt = await create(
        randomUUID(),
        undefined,
        stepProfileId,
        stepInstructionsId,
      );

      assert.equal(
        absentAttempt.status,
        409,
        JSON.stringify(absentAttempt.body),
      );
      assert.match(
        JSON.stringify(absentAttempt.body),
        /command_invariant_conflict/u,
      );
      assert.equal(launches, 1);

      const afterRegistration = randomUUID();

      mutateAtBarrier = async () => {
        const replacement = join(root, "replacement");

        await writeFile(replacement, profileText, { flag: "wx", mode: 0o600 });
        await rename(replacement, join(objects, profileId + ".1"));
      };
      const revoked = await create(
        afterRegistration,
        nodeAttemptId,
        profileId,
        instructionsId,
      );

      assert.ok(revoked.status >= 400, JSON.stringify(revoked.body));
      assert.equal(launches, 2);
      assert.ok(registeredExecutionId);
      assert.equal(authorizationSent, false);
      assert.equal(
        state.isolation.get(registeredExecutionId)?.retirement_kind,
        "scope_empty",
      );
      await assert.rejects(
        lstat(
          join(homeRoot, afterRegistration, "home", "codex", "session.fixture"),
        ),
        { code: "ENOENT" },
      );
    } finally {
      try {
        await host?.stop();
      } finally {
        state.close();
        if (!(await readdir(root)).some((name) => name.startsWith("owned.")))
          await rm(root, { recursive: true });
      }
    }
  },
);
