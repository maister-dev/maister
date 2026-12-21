import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  realpath,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  WORKSPACE_OUTPUT_VERIFICATION_HEADER,
  CAPABILITY_PROFILE_HEADER,
  EXECUTION_HOST_KEY_HEADER,
} from "../../../runtime/execution-host-address";
import { HOST_STATE_FILE, openHostState } from "../host-state";
import {
  mapConfinedReadExitCode,
  readConfinedWorkspaceFile,
} from "../prompt-confinement";
import { REPLAYED_HEADER } from "../command-receipts";
import {
  adoptDirectory,
  bootHost,
  cleanupRuntimeRoot,
  type BootedHost,
} from "./_fixtures/boot-host";

async function postVerify(
  host: BootedHost,
  handle: string,
  body: unknown,
): Promise<{ status: number; body: any; headers: Headers }> {
  const res = await fetch(`${host.url}/v1/workspaces/${handle}/output-verifications`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return {
    status: res.status,
    body: text ? JSON.parse(text) : null,
    headers: res.headers,
  };
}

const booted: BootedHost[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const host of booted.splice(0)) {
    const root = host.runtimeRoot;
    await host.stop();
    await cleanupRuntimeRoot(root);
  }
  for (const dir of tempDirs.splice(0)) {
    await chmod(dir, 0o700).catch(() => {});
    await cleanupRuntimeRoot(dir);
  }
});

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

async function setupWorkspace() {
  const host = await bootHost();
  booted.push(host);
  const runId = `run-${randomUUID().slice(0, 8)}`;
  const assignmentId = randomUUID();
  const assignmentEpoch = 1;
  const dir = join(host.runtimeRoot, "workspaces", runId);
  await mkdir(dir, { recursive: true });
  const handle = await adoptDirectory(
    host,
    { runId, assignmentId, assignmentEpoch },
    { dir },
  );
  return { host, runId, assignmentId, assignmentEpoch, dir, handle };
}

function makeRequest(
  ctx: {
    host: BootedHost;
    runId: string;
    assignmentId: string;
    assignmentEpoch: number;
  },
  overrides: {
    commandId?: string;
    storeId?: string;
    assignmentId?: string;
    assignmentEpoch?: number;
    mode?: "baseline" | "verify";
    workspaceGeneration?: number;
    promptOrdinal?: number;
    files: Array<{
      id: string;
      path: string;
      allowEmpty: boolean;
      requiredSections?: string[];
      baselineSha256?: string | null;
      priorCandidate?: { objectId: string; sha256: string };
    }>;
  },
) {
  return {
    commandId: overrides.commandId ?? randomUUID(),
    runId: ctx.runId,
    assignmentId: overrides.assignmentId ?? ctx.assignmentId,
    assignmentEpoch: overrides.assignmentEpoch ?? ctx.assignmentEpoch,
    storeId: overrides.storeId ?? ctx.host.hostState.storeId,
    payload: {
      mode: overrides.mode ?? "verify",
      workspaceGeneration: overrides.workspaceGeneration ?? 1,
      nodeAttemptId: "attempt-1",
      promptOrdinal: overrides.promptOrdinal ?? 0,
      files: overrides.files,
    },
  };
}

describe("Phase 4 supervisor verifyWorkspaceOutputs", () => {
  it("IT-AOV-02 verifies baseline, freshness, allowEmpty, requiredSections, invalid_encoding, sealing, candidate reuse, receipt replay, and keeps default invalidFileRefError", async () => {
    const ctx = await setupWorkspace();

    // Direct capability header opt-in works without breaking profile-1/2 callers.
    const capRes = await fetch(`${ctx.host.url}/capabilities`, {
      headers: {
        [CAPABILITY_PROFILE_HEADER]: "2",
        [WORKSPACE_OUTPUT_VERIFICATION_HEADER]: "1",
      },
    });
    expect(capRes.status).toBe(200);
    expect(((await capRes.json()) as { workspaceOutputVerification?: number }).workspaceOutputVerification).toBe(1);

    await writeFile(join(ctx.dir, "existing.md"), "# Old\n", "utf8");
    const baselineSha = sha256Hex("# Old\n");

    const baseRes = await postVerify(
      ctx.host,
      ctx.handle,
      makeRequest(ctx, {
        mode: "baseline",
        files: [
          { id: "existing", path: "existing.md", allowEmpty: false },
          { id: "fresh", path: "docs/plan.md", allowEmpty: false },
        ],
      }),
    );
    expect(baseRes.status).toBe(200);
    expect(baseRes.body.replayed).toBe(false);
    expect(baseRes.body.entries).toEqual([
      {
        id: "existing",
        path: "existing.md",
        status: "baseline",
        sizeBytes: 6,
        sha256: baselineSha,
      },
      { id: "fresh", path: "docs/plan.md", status: "missing" },
    ]);

    // Write files: stale unchanged, empty disallowed, empty allowed (0-byte), missing sections, invalid UTF-8, valid fresh.
    await mkdir(join(ctx.dir, "docs"), { recursive: true });
    await writeFile(join(ctx.dir, "empty-req.txt"), "");
    await writeFile(join(ctx.dir, "empty-ok.bin"), "");
    await writeFile(
      join(ctx.dir, "docs/plan.md"),
      "# Overview\n```md\n## Risks\n```\n",
      "utf8",
    );
    await writeFile(join(ctx.dir, "bad-utf8.md"), Buffer.from([0xff, 0xfe, 0x00]));
    await writeFile(join(ctx.dir, "valid.md"), "# Overview\n## Risks\nNone.\n", "utf8");

    const cmdId = randomUUID();
    const verifyBody = makeRequest(ctx, {
      commandId: cmdId,
      mode: "verify",
      files: [
        { id: "existing", path: "existing.md", allowEmpty: false, baselineSha256: baselineSha },
        { id: "emptyReq", path: "empty-req.txt", allowEmpty: false },
        { id: "emptyOk", path: "empty-ok.bin", allowEmpty: true },
        { id: "plan", path: "docs/plan.md", allowEmpty: false, requiredSections: ["Overview", "Risks"] },
        { id: "badUtf8", path: "bad-utf8.md", allowEmpty: false, requiredSections: ["Overview"] },
        { id: "valid", path: "valid.md", allowEmpty: false, requiredSections: ["Overview", "Risks"] },
      ],
    });
    const v1 = await postVerify(
      ctx.host,
      ctx.handle,
      verifyBody,
    );
    expect(v1.status).toBe(200);
    expect(v1.body.replayed).toBe(false);
    const byId = Object.fromEntries(v1.body.entries.map((e: any) => [e.id, e]));
    expect(byId.existing.status).toBe("stale_unchanged");
    expect(byId.emptyReq.status).toBe("empty_file");
    expect(byId.emptyOk).toMatchObject({
      status: "sealed",
      sizeBytes: 0,
      sha256: sha256Hex(""),
      reusedCandidate: false,
    });
    expect(byId.plan).toMatchObject({
      status: "missing_sections",
      missingSections: ["Risks"],
    });
    expect(byId.badUtf8.status).toBe("invalid_encoding");
    expect(byId.valid).toMatchObject({
      status: "sealed",
      mimeType: "text/markdown",
      reusedCandidate: false,
    });

    // Idempotent replay with identical commandId + body returns cached receipt without re-reading disk.
    await writeFile(join(ctx.dir, "valid.md"), "# Mutated\n", "utf8");
    const v1Replay = await postVerify(
      ctx.host,
      ctx.handle,
      verifyBody,
    );
    expect(v1Replay.status).toBe(200);
    expect(v1Replay.headers.get(REPLAYED_HEADER)).toBe("true");
    expect(v1Replay.body.replayed).toBe(true);
    expect(v1Replay.body.entries).toEqual(v1.body.entries);

    // Prior candidate reuse when bytes match (and re-seal when bytes differ).
    await writeFile(join(ctx.dir, "valid.md"), "# Overview\n## Risks\nNone.\n", "utf8");
    const v2 = await postVerify(
      ctx.host,
      ctx.handle,
      makeRequest(ctx, {
        mode: "verify",
        promptOrdinal: 1,
        files: [
          {
            id: "valid",
            path: "valid.md",
            allowEmpty: false,
            priorCandidate: { objectId: byId.valid.objectId, sha256: byId.valid.sha256 },
          },
        ],
      }),
    );
    expect(v2.status).toBe(200);
    expect(v2.body.entries[0]).toMatchObject({
      status: "sealed",
      objectId: byId.valid.objectId,
      reusedCandidate: true,
    });

    // Default readConfinedWorkspaceFile callers still get opaque invalid_file_reference.
    const ws = ctx.host.hostState.getWorkspace(ctx.handle)!;
    await expect(
      readConfinedWorkspaceFile({ root: ws.fileRoots!.workspace, relativePath: "does-not-exist.md" }),
    ).rejects.toMatchObject({ code: "PRECONDITION", details: { reason: "invalid_file_reference" } });
  });

  it("IT-EDGE-AOV-02 maps all native confined-reader exit codes 1-10 and returns 503 when storage/helper is unavailable", async () => {
    expect(mapConfinedReadExitCode(1)).toBe("invalid_args");
    expect(mapConfinedReadExitCode(2)).toBe("not_found");
    expect(mapConfinedReadExitCode(3)).toBe("symlink");
    expect(mapConfinedReadExitCode(4)).toBe("not_regular");
    expect(mapConfinedReadExitCode(5)).toBe("hardlink");
    expect(mapConfinedReadExitCode(6)).toBe("too_large");
    expect(mapConfinedReadExitCode(7)).toBe("root_changed");
    expect(mapConfinedReadExitCode(8)).toBe("file_changed");
    expect(mapConfinedReadExitCode(9)).toBe("access");
    expect(mapConfinedReadExitCode(10)).toBe("io");

    const ctx = await setupWorkspace();
    // Test in-process fallback classifications: symlink, hardlink, directory (not_regular).
    await writeFile(join(ctx.dir, "real.txt"), "hello", "utf8");
    await symlink(join(ctx.dir, "real.txt"), join(ctx.dir, "link.txt"));
    await link(join(ctx.dir, "real.txt"), join(ctx.dir, "hard.txt"));
    await mkdir(join(ctx.dir, "subdir"));

    const res = await postVerify(
      ctx.host,
      ctx.handle,
      makeRequest(ctx, {
        mode: "verify",
        files: [
          { id: "sym", path: "link.txt", allowEmpty: true },
          { id: "hard", path: "hard.txt", allowEmpty: true },
          { id: "dir", path: "subdir", allowEmpty: true },
        ],
      }),
    );
    expect(res.status).toBe(200);
    const byId = Object.fromEntries(res.body.entries.map((e: any) => [e.id, e.status]));
    expect(byId).toEqual({
      sym: "symlink_or_escape",
      hard: "hardlink_anomaly",
      dir: "not_regular_file",
    });

    // Test fake native helper exiting with codes 2..10 via MAISTER_CONFINED_READ_BIN.
    const binDir = await realpath(await mkdtemp(join(tmpdir(), "confined-stub-")));
    tempDirs.push(binDir);
    const stubPath = join(binDir, "stub-helper");
    await writeFile(
      stubPath,
      [
        "#!/bin/sh",
        'rel="$4"',
        'case "$rel" in',
        '  e2) echo not_found >&2; exit 2 ;;',
        '  e3) echo symlink >&2; exit 3 ;;',
        '  e4) echo not_regular >&2; exit 4 ;;',
        '  e5) echo hardlink >&2; exit 5 ;;',
        '  e6) echo too_large >&2; exit 6 ;;',
        '  e7) echo root_changed >&2; exit 7 ;;',
        '  e8) echo file_changed >&2; exit 8 ;;',
        '  e9) echo access >&2; exit 9 ;;',
        '  e10) echo io >&2; exit 10 ;;',
        '  e1) echo invalid_args >&2; exit 1 ;;',
        '  crash) echo boom >&2; exit 99 ;;',
        'esac',
      ].join("\n"),
      "utf8",
    );
    await chmod(stubPath, 0o755);
    vi.stubEnv("MAISTER_CONFINED_READ_BIN", stubPath);

    const stubRes = await postVerify(
      ctx.host,
      ctx.handle,
      makeRequest(ctx, {
        mode: "verify",
        files: [2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => ({
          id: `f${n}`,
          path: `e${n}`,
          allowEmpty: true,
        })),
      }),
    );
    expect(stubRes.status).toBe(200);
    expect(Object.fromEntries(stubRes.body.entries.map((e: any) => [e.id, e.status]))).toEqual({
      f2: "missing",
      f3: "symlink_or_escape",
      f4: "not_regular_file",
      f5: "hardlink_anomaly",
      f6: "too_large",
      f7: "workspace_root_unverified",
      f8: "changed_during_read",
      f9: "unreadable",
      f10: "unreadable",
    });

    const badArg = await postVerify(
      ctx.host,
      ctx.handle,
      makeRequest(ctx, { mode: "verify", files: [{ id: "f1", path: "e1", allowEmpty: true }] }),
    );
    expect(badArg.status).toBe(400);
    expect(badArg.body.details?.reason).toBe("invalid_request");

    const crashed = await postVerify(
      ctx.host,
      ctx.handle,
      makeRequest(ctx, { mode: "verify", files: [{ id: "fc", path: "crash", allowEmpty: true }] }),
    );
    expect(crashed.status).toBe(503);
    expect(crashed.body.details?.reason).toBe("runtime_storage_unavailable");

    // Non-executable helper fails closed with 503.
    await unlink(stubPath);
    const missingBin = await postVerify(
      ctx.host,
      ctx.handle,
      makeRequest(ctx, { mode: "verify", files: [{ id: "f2", path: "e2", allowEmpty: true }] }),
    );
    expect(missingBin.status).toBe(503);
  });

  it("IT-EDGE-AOV-03 fails closed on pre-v29 workspace with file_roots IS NULL without backfilling", async () => {
    const ctx = await setupWorkspace();
    const { handle, runId, assignmentId, assignmentEpoch } = ctx;
    const { runtimeRoot, stateDir } = ctx.host;
    tempDirs.push(runtimeRoot);
    await ctx.host.stop();
    booted.pop();

    const sqlite = new DatabaseSync(join(stateDir, HOST_STATE_FILE));
    sqlite.prepare("UPDATE workspaces SET file_roots = NULL WHERE id = ?").run(handle);
    sqlite.close();

    const reopenedState = openHostState({ stateDir });
    const host2 = await bootHost({ runtimeRoot, stateDir, hostState: reopenedState });
    booted.push(host2);
    const res = await postVerify(
      host2,
      handle,
      makeRequest(
        { host: host2, runId, assignmentId, assignmentEpoch },
        { mode: "verify", files: [{ id: "doc", path: "doc.md", allowEmpty: true }] },
      ),
    );
    expect(res.status).toBe(200);
    expect(res.body.entries).toEqual([
      { id: "doc", path: "doc.md", status: "workspace_root_unverified" },
    ]);
    expect(host2.hostState.getWorkspace(handle)?.fileRoots).toBeUndefined();
    await host2.stop();
    booted.pop();
    reopenedState.close();
  });

  it("IT-EDGE-AOV-04 rejects stale assignment epoch, wrong storeId, mismatched generation, and absent/released workspace", async () => {
    const ctx = await setupWorkspace();
    await writeFile(join(ctx.dir, "out.md"), "ok", "utf8");
    const files = [{ id: "out", path: "out.md", allowEmpty: false }];

    const staleEpoch = await postVerify(
      ctx.host,
      ctx.handle,
      makeRequest(ctx, { assignmentEpoch: 99, files }),
    );
    expect(staleEpoch.status).toBe(409);
    expect(staleEpoch.body.details?.reason).toBe("stale_assignment_epoch");

    const wrongStore = await postVerify(
      ctx.host,
      ctx.handle,
      makeRequest(ctx, { storeId: randomUUID(), files }),
    );
    expect(wrongStore.status).toBe(409);
    expect(wrongStore.body.details?.reason).toBe("stale_workspace_claim");

    const wrongGen = await postVerify(
      ctx.host,
      ctx.handle,
      makeRequest(ctx, { workspaceGeneration: 2, files }),
    );
    expect(wrongGen.status).toBe(409);
    expect(wrongGen.body.details?.reason).toBe("workspace_generation_mismatch");

    const absentWs = await postVerify(
      ctx.host,
      `ws_${"f".repeat(32)}`,
      makeRequest(ctx, { files }),
    );
    expect(absentWs.status).toBe(404);
    expect(absentWs.body.details?.reason).toBe("workspace_released");
  });

  it("IT-EDGE-AOV-06 returns 409 command_digest_mismatch on conflicting replay and reports mixed batches verbatim", async () => {
    const ctx = await setupWorkspace();
    await writeFile(join(ctx.dir, "target.md"), "x", "utf8");
    await symlink(join(ctx.dir, "target.md"), join(ctx.dir, "escape.md"));

    const cmdId = randomUUID();
    const first = await postVerify(
      ctx.host,
      ctx.handle,
      makeRequest(ctx, {
        commandId: cmdId,
        files: [
          { id: "m", path: "missing.md", allowEmpty: true },
          { id: "s", path: "escape.md", allowEmpty: true },
        ],
      }),
    );
    expect(first.status).toBe(200);
    expect(first.body.entries).toEqual([
      { id: "m", path: "missing.md", status: "missing" },
      { id: "s", path: "escape.md", status: "symlink_or_escape" },
    ]);

    const conflict = await postVerify(
      ctx.host,
      ctx.handle,
      makeRequest(ctx, {
        commandId: cmdId,
        files: [{ id: "m", path: "different.md", allowEmpty: true }],
      }),
    );
    expect(conflict.status).toBe(409);
    expect(conflict.body.details?.reason).toBe("command_digest_mismatch");
  });

  it("prefixes reserved runtime-object basenames so sealed declared outputs keep run retention and avoid internal name collisions", async () => {
    const ctx = await setupWorkspace();
    await mkdir(join(ctx.dir, "artifacts"), { recursive: true });
    await writeFile(join(ctx.dir, "artifacts/workspace-media-preview"), "preview-data", "utf8");
    await writeFile(join(ctx.dir, "artifacts/structured-ask-upload"), "ask-data", "utf8");
    await writeFile(join(ctx.dir, "artifacts/workspace-attachment"), "attach-data", "utf8");
    await writeFile(join(ctx.dir, "artifacts/scratch-upload-notes.txt"), "scratch-data", "utf8");

    const res = await postVerify(
      ctx.host,
      ctx.handle,
      makeRequest(ctx, {
        files: [
          { id: "media", path: "artifacts/workspace-media-preview", allowEmpty: false },
          { id: "ask", path: "artifacts/structured-ask-upload", allowEmpty: false },
          { id: "attach", path: "artifacts/workspace-attachment", allowEmpty: false },
          { id: "scratch", path: "artifacts/scratch-upload-notes.txt", allowEmpty: false },
        ],
      }),
    );
    expect(res.status).toBe(200);
    for (const entry of res.body.entries) {
      expect(entry.status).toBe("sealed");
      expect(entry.objectId).toBeTruthy();
      const obj = ctx.host.hostState.getRuntimeObject(entry.objectId!);
      expect(obj).toBeTruthy();
      expect(obj!.retentionClass).toBe("run");
      expect(obj!.logicalName.startsWith("output-")).toBe(true);
    }
  });
});
