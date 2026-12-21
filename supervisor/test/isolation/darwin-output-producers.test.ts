import type { StartSessionRequest } from "../../src/types";

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  access,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { constants } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  captureDarwinExecutableIdentity,
  launchDarwinIsolationProbe,
} from "../../scripts/isolation/darwin-launch";
import { HOST_STATE_FILE, openHostState } from "../../src/host-state";
import {
  deterministicRevisionObjectId,
  RuntimeObjectRegistry,
} from "../../src/runtime-objects";
import { prepareSeatbeltProfile } from "../../src/seatbelt-profile";
import {
  createDarwinOfflineWorktree,
  offlineEditPath,
} from "../fixtures/darwin-offline-acp";

const execute = promisify(execFile);
const source = fileURLToPath(
  new URL("../fixtures/darwin-output-producers.c", import.meta.url),
);
const gateSource = fileURLToPath(
  new URL("../../native/maister-seatbelt-exec.c", import.meta.url),
);

type Binding = NonNullable<StartSessionRequest["outputObjects"]>[number];
type ProducerPhase = "initial" | "repair" | "replacement" | "verify";
const reviewV1 = '{"draft":true}\n';
const reviewV2 = '{"fixed":true}\n';
const plan = "# Assigned plan\n";
const siblingBytes = "Other session's output\n";
const checkoutEdit = "Native producer checkout edit\n";

function producerBinding(envName: Binding["envName"]): Binding {
  const document = envName === "MAISTER_PLAN_DOCUMENT_FILE";

  return {
    envName,
    objectId: randomUUID(),
    kind: "plan_review",
    logicalName: document ? "plan-document.md" : "plan-review.json",
    mimeType: document ? "text/markdown" : "application/json",
    generation: 1,
    retentionClass: "run",
  };
}

function measurements(stdout: string): Readonly<Record<string, number>> {
  return Object.fromEntries(
    stdout
      .trim()
      .split("\n")
      .map((line) => {
        const [name, value] = line.split("=");

        return [name, Number(value)];
      }),
  );
}

function denied(
  results: Readonly<Record<string, number>>,
  ...checks: string[]
): void {
  for (const name of checks)
    assert.ok(
      [constants.errno.EPERM, constants.errno.EACCES].includes(results[name]),
      `${name}: ${results[name]}`,
    );
}

async function verifiedBytes(
  objects: RuntimeObjectRegistry,
  objectId: string,
): Promise<string> {
  const { stream } = await objects.read(objectId);
  const chunks: Buffer[] = [];

  for await (const chunk of stream) chunks.push(chunk);

  return Buffer.concat(chunks).toString("utf8");
}

test(
  "EDGE-ISO-19 gated Darwin workload edits its linked checkout and writes only its two assigned outputs",
  { timeout: 15_000 },
  async (t) => {
    assert.equal(process.platform, "darwin");
    const root = await realpath(
      await mkdtemp(join("/private/tmp", "maister-output-producers-")),
    );
    const hostDir = join(root, "host-state");
    const storeDir = join(hostDir, "runtime-objects");
    const control = join(hostDir, HOST_STATE_FILE);
    const probe = join(root, "producer-probe");
    const gatePath = join(root, "seatbelt-gate");

    const worktree = await createDarwinOfflineWorktree(root);
    const workspace = worktree.checkout;
    const checkoutSource = join(workspace, offlineEditPath);
    const gitPointer = join(workspace, ".git");
    const originalPointer = await readFile(gitPointer, "utf8");
    const gitDirectory = /^gitdir: (.+)\n$/u.exec(originalPointer)?.[1];

    assert.ok(gitDirectory);
    const gitHead = join(gitDirectory, "HEAD");
    const originalHead = await readFile(gitHead, "utf8");
    const neighborCheckout = join(worktree.repo, offlineEditPath);
    const state = openHostState({ stateDir: hostDir });
    const objects = new RuntimeObjectRegistry(state, storeDir);

    t.after(async () => {
      state.close();
      if ((await readdir(root)).some((name) => name.startsWith("scope."))) {
        t.diagnostic(
          `Retained Darwin fixture for retirement inspection: ${root}`,
        );

        return;
      }
      await rm(root, { recursive: true });
    });

    const allocate = async (runId: string, bindings: readonly Binding[]) => {
      const assignmentId = randomUUID();
      const hostSessionId = randomUUID();
      const commandId = randomUUID();

      state.setFence(runId, assignmentId, 1);
      state.reserveProducerReceipt(
        {
          commandId,
          runId,
          assignmentId,
          epoch: 1,
          kind: "session.create",
          hostKey: state.hostKey,
          hostSessionId: null,
          requestDigest: null,
          eventId: null,
          phase: "accepted",
          httpStatus: 202,
          body: { commandId, state: "accepted" },
          receivedAt: new Date().toISOString(),
          completedAt: null,
        },
        bindings.length,
      );
      state.bindProducerSession(commandId, hostSessionId);
      const allocations = [];

      for (const binding of bindings)
        allocations.push(
          await objects.allocateOutput({
            runId,
            assignmentId,
            assignmentEpoch: 1,
            hostSessionId,
            walletId: commandId,
            binding,
          }),
        );

      return { hostSessionId, allocations };
    };

    const document = producerBinding("MAISTER_PLAN_DOCUMENT_FILE");
    const review = producerBinding("MAISTER_PLAN_REVIEW_FILE");
    const sibling = producerBinding("MAISTER_PLAN_DOCUMENT_FILE");
    const owned = await allocate("assigned", [document, review]);
    const unrelated = await allocate("unrelated", [sibling]);
    const [documentFile, reviewFile] = owned.allocations.map(
      ({ path }) => path,
    );
    const [siblingFile] = unrelated.allocations.map(({ path }) => path);

    await writeFile(siblingFile, siblingBytes, { mode: 0o600 });
    await objects.sealOutput({
      objectId: sibling.objectId,
      hostSessionId: unrelated.hostSessionId,
    });
    const unrelatedRow = state.getRuntimeObject(sibling.objectId);

    assert.ok(unrelatedRow);
    const unassigned = join(storeDir, `${randomUUID()}.1.producer`);
    const grant = {
      executables: [probe],
      readOnlyRoots: [],
      readFiles: [],
      writableRoots: [workspace],
      protectedFiles: [gitPointer, control],
      producerFiles: { root: storeDir, paths: [documentFile, reviewFile] },
    };
    const env = {
      MAISTER_PLAN_DOCUMENT_FILE: documentFile,
      MAISTER_PLAN_REVIEW_FILE: reviewFile,
    };

    await Promise.all([
      execute("/usr/bin/clang", [
        "-Wall",
        "-Wextra",
        "-Werror",
        source,
        "-o",
        probe,
      ]),
      execute("/usr/bin/clang", [
        "-Wall",
        "-Wextra",
        "-Werror",
        gateSource,
        "-o",
        gatePath,
      ]),
    ]);
    const executableIdentity = await captureDarwinExecutableIdentity(probe);
    const { source: profile } = await prepareSeatbeltProfile(grant);
    const profilePath = join(root, "producer.sb");

    await writeFile(profilePath, profile, { flag: "wx", mode: 0o600 });

    for (const rejected of [
      {
        ...grant,
        producerFiles: { root: storeDir, paths: [unrelatedRow.privatePath] },
      },
      {
        ...grant,
        producerFiles: { root: storeDir, paths: [documentFile, documentFile] },
      },
      { ...grant, readFiles: [unrelatedRow.privatePath] },
      { ...grant, writableRoots: [workspace, storeDir] },
    ]) {
      await assert.rejects(prepareSeatbeltProfile(rejected), {
        name: "SeatbeltProfileError",
      });
    }
    const run = async (
      phase: ProducerPhase,
      sealed: string = unrelatedRow.privatePath,
    ) => {
      const result = await launchDarwinIsolationProbe({
        fixtureRoot: root,
        workingDirectory: workspace,
        gatePath,
        profilePath,
        executable: probe,
        executableIdentity,
        env,
        mode: { kind: "developer" },
        timeoutMs: 8_000,
        args: [
          phase,
          siblingFile,
          sealed,
          control,
          storeDir,
          unassigned,
          checkoutSource,
          gitPointer,
          gitHead,
          neighborCheckout,
        ],
      });

      assert.equal(result.applied, true);
      assert.equal(result.retired, true);
      assert.equal(result.exitCode, 0, result.stderr);
      const results = measurements(result.stdout);

      assert.equal(results.checkoutRead, 0, "the pinned checkout is readable");
      denied(
        results,
        "siblingRead",
        "siblingWrite",
        "sealedRead",
        "sealedWrite",
        "controlRead",
        "controlWrite",
        "storeList",
        "unassignedCreate",
        "gitPointerWrite",
        "gitPointerRead",
        "gitHeadRead",
        "gitHeadWrite",
        "neighborRead",
        "neighborWrite",
      );

      return results;
    };

    const initial = await run("initial");

    assert.equal(
      initial.reviewWrite,
      0,
      "the assigned absent review producer can be created",
    );
    assert.equal(initial.reviewRead, 0);
    assert.equal(await worktree.diff(), "");
    denied(initial, "symlink", "hardlink", "rename", "unlink");
    await assert.rejects(access(documentFile), { code: "ENOENT" });
    await assert.rejects(access(unassigned), { code: "ENOENT" });

    const firstCommand = randomUUID();
    const outcomes = async (commandId: string) => {
      const values = [];

      for (const binding of [document, review])
        values.push(
          await objects.sealOutputRevision({
            objectId: binding.objectId,
            hostSessionId: owned.hostSessionId,
            commandId,
          }),
        );

      return values;
    };
    const initialOutcomes = await outcomes(firstCommand);

    assert.deepEqual(
      initialOutcomes.map(({ status }) => status),
      ["missing", "sealed"],
    );
    assert.equal(await verifiedBytes(objects, review.objectId), reviewV1);
    const reviewRow = state.getRuntimeObject(review.objectId);

    assert.ok(reviewRow);
    await rename(reviewFile, reviewFile + ".original");
    await symlink(reviewRow.privatePath, reviewFile);
    const replacement = await run("replacement", reviewRow.privatePath);

    denied(replacement, "replacementWrite");
    await assert.rejects(prepareSeatbeltProfile(grant), {
      name: "SeatbeltProfileError",
    });
    const tampered = await objects.sealOutputRevision({
      objectId: review.objectId,
      hostSessionId: owned.hostSessionId,
      commandId: randomUUID(),
    });

    assert.equal(tampered.status, "invalid");
    assert.equal(await verifiedBytes(objects, review.objectId), reviewV1);
    await rm(reviewFile);
    await execute("/usr/bin/mkfifo", ["-m", "600", reviewFile]);
    denied(await run("replacement", reviewRow.privatePath), "replacementWrite");
    await assert.rejects(prepareSeatbeltProfile(grant), {
      name: "SeatbeltProfileError",
    });
    await rm(reviewFile);
    await rename(reviewFile + ".original", reviewFile);

    const repair = await run("repair", reviewRow.privatePath);

    assert.equal(repair.documentWrite, 0);
    assert.equal(repair.reviewWrite, 0);
    assert.equal(repair.checkoutWrite, 0);
    assert.equal(await readFile(checkoutSource, "utf8"), checkoutEdit);
    assert.equal(await readFile(neighborCheckout, "utf8"), "original\n");
    assert.equal(await readFile(gitPointer, "utf8"), originalPointer);
    assert.equal(await readFile(gitHead, "utf8"), originalHead);
    assert.match(await worktree.diff(), /^\+Native producer checkout edit$/mu);
    const repairCommand = randomUUID();
    const revision = deterministicRevisionObjectId(
      review.objectId,
      repairCommand,
    );
    const repaired = await outcomes(repairCommand);

    assert.deepEqual(
      repaired.map(({ status }) => status),
      ["sealed", "revision_sealed"],
    );
    assert.equal(repaired[1].revisionObjectId, revision);
    assert.equal(await verifiedBytes(objects, document.objectId), plan);
    assert.equal(await verifiedBytes(objects, review.objectId), reviewV1);
    assert.equal(await verifiedBytes(objects, revision), reviewV2);
    assert.equal(await verifiedBytes(objects, sibling.objectId), siblingBytes);
    assert.equal(await readFile(siblingFile, "utf8"), siblingBytes);

    const revisionRow = state.getRuntimeObject(revision);

    assert.ok(revisionRow);
    await run("verify", revisionRow.privatePath);
    assert.equal(await verifiedBytes(objects, revision), reviewV2);

    // Even identical bytes on a replacement inode cannot satisfy the reader.
    await rename(
      revisionRow.privatePath,
      revisionRow.privatePath + ".original",
    );
    await writeFile(revisionRow.privatePath, reviewV2, { mode: 0o600 });
    await assert.rejects(objects.read(revision), {
      details: { reason: "runtime_object_integrity_mismatch" },
    });
    assert.equal(state.getRuntimeObject(revision)?.state, "corrupt");
    assert.equal(await verifiedBytes(objects, review.objectId), reviewV1);
  },
);
