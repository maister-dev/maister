import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  adoptDirectory,
  bootHost,
  cleanupRuntimeRoot,
  completePrompt,
  envelope,
  postJson,
  type BootedHost,
} from "./_fixtures/boot-host";

const booted: BootedHost[] = [];
const tempDirs: string[] = [];

// Minimal valid 2x3 RGBA PNG generated deterministically (IHDR + IDAT + IEND)
const VALID_PNG_BYTES = Buffer.from(
  "89504e470d0a1a0a" +
    "0000000d494844520000000200000003080600000072b60d24" +
    "0000000c49444154789c63600002000000180001a2887d34" +
    "0000000049454e44ae426082",
  "hex",
);

afterEach(async () => {
  delete process.env.MAISTER_ACP_INVOCATION_LOG;
  for (const host of booted.splice(0)) await host.stop();
  for (const dir of tempDirs.splice(0)) {
    await chmod(dir, 0o700).catch(() => {});
    await cleanupRuntimeRoot(dir);
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));

  tempDirs.push(dir);

  return dir;
}

async function uploadAttachmentObject(input: {
  host: BootedHost;
  fence: {
    hostKey: string;
    assignmentId: string;
    assignmentEpoch: number;
    runId: string;
  };
  logicalName: string;
  mimeType: string;
  bytes: Buffer;
}): Promise<{ objectId: string; sha256: string }> {
  const objectId = randomUUID();
  const sha256 = createHash("sha256").update(input.bytes).digest("hex");

  const reserved = await postJson(
    `${input.host.url}/runtime-objects`,
    envelope("runtime_object.reserve", input.fence, {
      objectId,
      kind: "attachment",
      logicalName: input.logicalName,
      mimeType: input.mimeType,
      sizeBytes: input.bytes.byteLength,
      sha256,
      generation: 1,
      retentionClass: "run",
    }),
  );

  expect(reserved.status).toBe(201);

  const uploaded = await fetch(
    `${input.host.url}/runtime-objects/${objectId}/content`,
    {
      method: "PUT",
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(input.bytes.byteLength),
        "content-digest": `sha-256=:${Buffer.from(sha256, "hex").toString("base64")}:`,
        "x-maister-command-id": randomUUID(),
        "x-maister-command-issued-at": new Date().toISOString(),
        "x-maister-host-key": input.fence.hostKey,
        "x-maister-assignment-id": input.fence.assignmentId,
        "x-maister-assignment-epoch": String(input.fence.assignmentEpoch),
        "x-maister-run-id": input.fence.runId,
        "x-maister-object-generation": "1",
        "x-maister-sha256": sha256,
      },
      body: input.bytes,
    },
  );

  expect(uploaded.status).toBe(200);

  return { objectId, sha256 };
}

async function createReaderSession(input: {
  host: BootedHost;
  workspaceDir: string;
  runId: string;
  assignmentId: string;
  assignmentEpoch?: number;
}) {
  const fence = {
    hostKey: input.host.hostState.hostKey,
    assignmentId: input.assignmentId,
    assignmentEpoch: input.assignmentEpoch ?? 1,
    runId: input.runId,
  };
  const executionWorkspaceId = await adoptDirectory(input.host, fence, {
    dir: input.workspaceDir,
  });
  const created = await postJson(
    `${input.host.url}/sessions`,
    envelope("session.create", fence, {
      executionWorkspaceId,
      stepId: "scratch-dialog",
      executor: { agent: "claude", model: "test" },
    }),
  );

  expect(created.status).toBe(201);

  return {
    fence,
    executionWorkspaceId,
    sessionId: (created.body as { sessionId: string }).sessionId,
  };
}

describe("T24 — Host-confined workspace_file_ref & ordered ACP resource verification", () => {
  it("IT-SID-10(c) checks every idle path on the owner before session creation without a prompt", async () => {
    const root = await makeTempDir("sid10-idle-");
    const ws = join(root, "workspace");
    await mkdir(ws);
    await writeFile(join(ws, "notes.txt"), "verified");
    await symlink("notes.txt", join(ws, "alias.txt"));
    const log = join(root, "acp-invocations.jsonl");
    process.env.MAISTER_ACP_INVOCATION_LOG = log;
    const host = await bootHost({
      runtimeRoot: join(root, "runtime"),
      workspaceRoots: [root],
      fixture: "mock-acp-resource-reader.mjs",
    });
    booted.push(host);
    const fence = {
      hostKey: host.hostState.hostKey,
      assignmentId: randomUUID(),
      assignmentEpoch: 1,
      runId: randomUUID(),
    };
    const executionWorkspaceId = await adoptDirectory(host, fence, { dir: ws });
    const start = (paths: string[]) => postJson(
      `${host.url}/sessions`,
      envelope("session.create", fence, {
        executionWorkspaceId,
        stepId: "scratch-dialog",
        executor: { agent: "claude", model: "test" },
        workspaceFileChecks: paths,
      }),
    );
    for (const path of ["missing.txt", "alias.txt", "../secret", "/tmp/private"]) {
      const failed = await start(["notes.txt", path]);
      expect(JSON.stringify(failed.body)).toContain("invalid_file_reference");
      expect(JSON.stringify(failed.body)).not.toContain(path);
    }
    const created = await start(["notes.txt"]);
    expect(created.status).toBe(201);
    expect(existsSync(log)).toBe(false);
  });

  it("IT-SID-10(a): real ACP child opens, hashes, and decodes ordered uploads, pasted PNG, and workspace_file_ref with full authored text included once and per-Run same-name isolation", async () => {
    const root = await makeTempDir("sid10-root-");
    const wsA = join(root, "ws-a");
    const wsB = join(root, "ws-b");

    await mkdir(join(wsA, "docs"), { recursive: true });
    await mkdir(join(wsB, "docs"), { recursive: true });

    const remoteFileABytes = Buffer.from(
      "run-A-workspace-spec-contents\n",
      "utf8",
    );
    const remoteFileBBytes = Buffer.from(
      "run-B-DIFFERENT-spec-contents\n",
      "utf8",
    );

    await writeFile(join(wsA, "docs", "notes.txt"), remoteFileABytes);
    await writeFile(join(wsB, "docs", "notes.txt"), remoteFileBBytes);

    const logFile = join(root, "acp-invocations.jsonl");

    process.env.MAISTER_ACP_INVOCATION_LOG = logFile;

    const host = await bootHost({
      runtimeRoot: join(root, "runtime"),
      workspaceRoots: [root],
      fixture: "mock-acp-resource-reader.mjs",
    });

    booted.push(host);

    // Capabilities must advertise workspaceFileRefV1: true
    const capsRes = await fetch(`${host.url}/capabilities`);

    expect(capsRes.status).toBe(200);
    const caps = (await capsRes.json()) as Record<string, unknown>;

    expect(caps.workspaceFileRefV1).toBe(true);

    // Run A: mixed turn with authored text (NOT duplicated in contentBlocks),
    // uploaded text file, workspace_file_ref, and pasted PNG image.
    const sessA = await createReaderSession({
      host,
      workspaceDir: wsA,
      runId: "run-a",
      assignmentId: randomUUID(),
    });
    const uploadTextBytes = Buffer.from("uploaded-doc-payload-123", "utf8");
    const uploadDoc = await uploadAttachmentObject({
      host,
      fence: sessA.fence,
      logicalName: "brief.txt",
      mimeType: "text/plain",
      bytes: uploadTextBytes,
    });
    const uploadImg = await uploadAttachmentObject({
      host,
      fence: sessA.fence,
      logicalName: "pasted.png",
      mimeType: "image/png",
      bytes: VALID_PNG_BYTES,
    });

    const promptA = await completePrompt(
      host,
      sessA.sessionId,
      envelope("session.prompt", sessA.fence, {
        stepId: "scratch-dialog",
        prompt: "Full authored prompt text must survive intact",
        contentBlocks: [
          {
            type: "runtime_object",
            objectId: uploadDoc.objectId,
            name: "brief.txt",
            mimeType: "text/plain",
          },
          {
            type: "workspace_file_ref",
            relativePath: "docs/notes.txt",
            ordinal: 1,
            name: "notes.txt",
          },
          {
            type: "runtime_object",
            objectId: uploadImg.objectId,
            name: "pasted.png",
            mimeType: "image/png",
          },
        ],
      }),
    );

    expect(promptA.status).toBe(200);
    expect(promptA.body.stopReason).toBe("end_turn");

    // Run B: same relative path `docs/notes.txt` with different bytes -> isolated private view
    const sessB = await createReaderSession({
      host,
      workspaceDir: wsB,
      runId: "run-b",
      assignmentId: randomUUID(),
    });
    const promptB = await completePrompt(
      host,
      sessB.sessionId,
      envelope("session.prompt", sessB.fence, {
        stepId: "scratch-dialog",
        prompt: "Inspect Run B notes",
        contentBlocks: [
          { type: "text", text: "Inspect Run B notes" },
          {
            type: "workspace_file_ref",
            relativePath: "docs/notes.txt",
            ordinal: 0,
            name: "notes.txt",
          },
        ],
      }),
    );

    expect(promptB.status).toBe(200);
    expect(promptB.body.stopReason).toBe("end_turn");

    const lines = (await readFile(logFile, "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { blocks: Array<Record<string, unknown>> });

    expect(lines).toHaveLength(2);

    const reportA = lines[0]!;

    // Block 0 = full authored text prepended ONCE; then exact ordinal order: brief.txt, notes.txt, pasted.png
    expect(reportA.blocks).toHaveLength(4);
    expect(reportA.blocks[0]).toEqual({
      type: "text",
      text: "Full authored prompt text must survive intact",
    });
    expect(reportA.blocks[1]).toMatchObject({
      type: "resource_link",
      name: "brief.txt",
      byteSize: uploadTextBytes.byteLength,
      sha256: uploadDoc.sha256,
    });
    expect(reportA.blocks[2]).toMatchObject({
      type: "resource_link",
      name: "notes.txt",
      byteSize: remoteFileABytes.byteLength,
      sha256: createHash("sha256").update(remoteFileABytes).digest("hex"),
      readOnly: true,
    });
    expect(reportA.blocks[3]).toMatchObject({
      type: "resource_link",
      name: "pasted.png",
      byteSize: VALID_PNG_BYTES.byteLength,
      sha256: uploadImg.sha256,
      png: { width: 2, height: 3, bitDepth: 8, colorType: 6 },
    });

    // Run B saw its OWN text ONCE (not duplicated) and its OWN distinct private view + SHA-256
    const reportB = lines[1]!;

    expect(reportB.blocks).toHaveLength(2);
    expect(reportB.blocks[0]).toEqual({
      type: "text",
      text: "Inspect Run B notes",
    });
    expect(reportB.blocks[1]).toMatchObject({
      type: "resource_link",
      name: "notes.txt",
      byteSize: remoteFileBBytes.byteLength,
      sha256: createHash("sha256").update(remoteFileBBytes).digest("hex"),
      readOnly: true,
    });
    expect(reportB.blocks[1]!.fsPath).not.toBe(reportA.blocks[2]!.fsPath);
  });

  it("IT-EDGE-SID-08: blocks every workspace_file_ref confinement escape, symlink/hard-link/non-regular/unreadable/corrupt-object, and bad last item in mixed turn with ZERO ACP invocations", async () => {
    const root = await makeTempDir("sid10-edge-");
    const ws = join(root, "ws");
    const outsideDir = join(root, "outside");

    await mkdir(join(ws, "sub"), { recursive: true });
    await mkdir(join(ws, ".git"), { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    await writeFile(join(ws, "good.txt"), "good-content");
    await writeFile(
      join(ws, ".git", "config"),
      "[core]\n\trepositoryformatversion = 0\n",
    );
    await writeFile(join(outsideDir, "secret.txt"), "top-secret-outside");
    await symlink(join(outsideDir, "secret.txt"), join(ws, "sym-file.txt"));
    await symlink(outsideDir, join(ws, "sym-dir"));
    await link(join(outsideDir, "secret.txt"), join(ws, "hardlink.txt"));
    await writeFile(join(ws, "unreadable.txt"), "cannot-read");
    await chmod(join(ws, "unreadable.txt"), 0o000);

    const logFile = join(root, "acp-edge-invocations.jsonl");

    process.env.MAISTER_ACP_INVOCATION_LOG = logFile;

    const host = await bootHost({
      runtimeRoot: join(root, "runtime"),
      workspaceRoots: [root],
      fixture: "mock-acp-resource-reader.mjs",
    });

    booted.push(host);

    const sess = await createReaderSession({
      host,
      workspaceDir: ws,
      runId: "run-edge",
      assignmentId: randomUUID(),
    });

    const validUpload = await uploadAttachmentObject({
      host,
      fence: sess.fence,
      logicalName: "valid.txt",
      mimeType: "text/plain",
      bytes: Buffer.from("valid-upload-bytes"),
    });

    const badPaths = [
      "/etc/passwd",
      "../outside/secret.txt",
      "sub/../../outside/secret.txt",
      "sub\\good.txt",
      "sub//good.txt",
      "sub/",
      "C:/Windows/win.ini",
      "\\\\server\\share\\file.txt",
      "good.txt:ads",
      ".git/config",
      ".GIT/config",
      "sym-file.txt",
      "sym-dir/secret.txt",
      "hardlink.txt",
      "sub", // directory (non-regular)
      "unreadable.txt",
      "does-not-exist.txt",
    ];

    for (const badPath of badPaths) {
      const res = await completePrompt(
        host,
        sess.sessionId,
        envelope("session.prompt", sess.fence, {
          stepId: "scratch-dialog",
          prompt: "Should never invoke ACP",
          contentBlocks: [
            {
              type: "runtime_object",
              objectId: validUpload.objectId,
              name: "valid.txt",
              mimeType: "text/plain",
            },
            {
              type: "workspace_file_ref",
              relativePath: "good.txt",
              ordinal: 1,
              name: "good.txt",
            },
            {
              type: "workspace_file_ref",
              relativePath: badPath,
              ordinal: 2,
              name: "bad",
            },
          ],
        }),
      );

      expect(
        res.status,
        `expected 409/400 rejection for bad path: ${badPath}`,
      ).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
      // Error body must NEVER echo raw bad path
      const bodyStr = JSON.stringify(res.body);

      expect(bodyStr).not.toContain("secret.txt");
      expect(bodyStr).not.toContain("win.ini");
      expect(bodyStr).not.toContain("/etc/passwd");
    }

    // Corrupt sealed runtime_object on disk -> fresh byte verification must reject with ZERO ACP invocations
    const objRow = host.hostState.getRuntimeObject(validUpload.objectId);

    expect(objRow).toBeDefined();
    await chmod(objRow!.privatePath, 0o600);
    await writeFile(objRow!.privatePath, "CORRUPTED-BYTES!!");

    const corruptRes = await completePrompt(
      host,
      sess.sessionId,
      envelope("session.prompt", sess.fence, {
        stepId: "scratch-dialog",
        prompt: "Corrupted upload must fail before ACP",
        contentBlocks: [
          {
            type: "runtime_object",
            objectId: validUpload.objectId,
            name: "valid.txt",
            mimeType: "text/plain",
          },
        ],
      }),
    );

    expect(corruptRes.status).toBe(409);

    // Zero ACP invocations across ALL negative attempts!
    expect(existsSync(logFile)).toBe(false);

    // Also verify parent swap / mutation detection via TurnWorkspaceViewStore directly
    const { TurnWorkspaceViewStore } = await import("../prompt-confinement");
    const store = new TurnWorkspaceViewStore(join(root, "runtime"));
    const swapDir = join(ws, "swap-dir");

    await mkdir(swapDir, { recursive: true });
    await writeFile(join(swapDir, "target.txt"), "original-v1");

    const cmdId = randomUUID();
    const pinned1 = await store.pinWorkspaceFileRef({
      runId: "run-edge",
      commandId: cmdId,
      workspaceId: sess.executionWorkspaceId,
      workspaceGeneration: null,
      rootRealPath: ws,
      relativePath: "swap-dir/target.txt",
      ordinal: 0,
      name: "target.txt",
    });
    // Identical retry reuses pinned view cleanly
    const pinned2 = await store.pinWorkspaceFileRef({
      runId: "run-edge",
      commandId: cmdId,
      workspaceId: sess.executionWorkspaceId,
      workspaceGeneration: null,
      rootRealPath: ws,
      relativePath: "swap-dir/target.txt",
      ordinal: 0,
      name: "target.txt",
    });

    expect(pinned2.viewPath).toBe(pinned1.viewPath);
    expect(pinned2.sha256).toBe(pinned1.sha256);

    // Mutate file before retry -> rejected!
    await writeFile(join(swapDir, "target.txt"), "mutated-v2!!");
    await expect(
      store.pinWorkspaceFileRef({
        runId: "run-edge",
        commandId: cmdId,
        workspaceId: sess.executionWorkspaceId,
        workspaceGeneration: null,
        rootRealPath: ws,
        relativePath: "swap-dir/target.txt",
        ordinal: 0,
        name: "target.txt",
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "invalid_file_reference" },
    });

    // Swap parent directory with symlink -> rejected!
    await rename(swapDir, join(root, "moved-swap-dir"));
    await symlink(outsideDir, swapDir);
    await expect(
      store.pinWorkspaceFileRef({
        runId: "run-edge",
        commandId: randomUUID(),
        workspaceId: sess.executionWorkspaceId,
        workspaceGeneration: null,
        rootRealPath: ws,
        relativePath: "swap-dir/secret.txt",
        ordinal: 0,
        name: "secret.txt",
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "invalid_file_reference" },
    });

    await store.releaseTurnViews("run-edge");
  });
});
