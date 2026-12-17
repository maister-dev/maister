import type { SessionEvent } from "../types";
import type {
  WorkspacePrepareInput,
  WorkspacePrepareReceipt,
} from "../../../runtime/workspace-prepare";

import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rename,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { afterEach, describe, expect, it, vi } from "vitest";

import { EXECUTION_HOST_KEY_HEADER } from "../../../runtime/execution-host-address";
import { HOST_STATE_FILE, openHostState, type HostState } from "../host-state";
import {
  TurnWorkspaceViewStore,
  readConfinedWorkspaceFile,
} from "../prompt-confinement";
import { SESSION_EVENT_CHANNEL } from "../registry";
import { MAX_RUNTIME_OBJECT_BYTES } from "../runtime-objects";

import {
  adoptDirectory,
  bootHost,
  cleanupRuntimeRoot,
  completePrompt,
  createBody,
  envelope,
  postJson,
  silentLogger,
  waitFor,
  type BootedHost,
} from "./_fixtures/boot-host";

const exec = promisify(execFile);
const IMAGE_PROBE_FIXTURE = fileURLToPath(
  new URL("./_fixtures/mock-acp-image-probe.mjs", import.meta.url),
);

const booted: BootedHost[] = [];
const extraStates: HostState[] = [];
const tempDirs: string[] = [];

// Minimal valid 2x3 RGBA PNG generated deterministically (IHDR + IDAT + IEND)
const VALID_PNG_BYTES = Buffer.from(
  "89504e470d0a1a0a" +
    "0000000d494844520000000200000003080600000072b60d24" +
    "0000000c49444154789c63600002000000180001a2887d34" +
    "0000000049454e44ae426082",
  "hex",
);
const VALID_JPEG_BYTES = Buffer.from(
  "ffd8ffe000104a46494600010100000100010000ffd9",
  "hex",
);

afterEach(async () => {
  delete process.env.MAISTER_ACP_INVOCATION_LOG;
  for (const host of booted.splice(0)) await host.stop();
  for (const state of extraStates.splice(0)) state.close();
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
    const capsRes = await fetch(`${host.url}/capabilities`, {
      headers: { "x-maister-capability-profile": "2" },
    });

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

    const scratchImage = await uploadAttachmentObject({
      host,
      fence: sessA.fence,
      logicalName: "scratch-upload-0123456789abcdef-screenshot.png",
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
          {
            type: "runtime_object",
            objectId: scratchImage.objectId,
            name: "screenshot.png",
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

    // The generic PNG stays a link. The verified Scratch image reaches
    // an image-capable child in its original position without a file URI.
    expect(reportA.blocks).toHaveLength(5);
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

    expect(reportA.blocks[4]).toEqual({
      type: "image",
      mimeType: "image/png",
      byteSize: VALID_PNG_BYTES.byteLength,
      sha256: scratchImage.sha256,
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

  it("validates path-only idle launches before spawn without prompting ACP", async () => {
    const root = await makeTempDir("idle-refs-");
    const workspace = join(root, "ws");
    const logFile = join(root, "acp.jsonl");

    process.env.MAISTER_ACP_INVOCATION_LOG = logFile;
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
      runId: "idle",
    };
    const id = await adoptDirectory(host, fence, { dir: workspace });
    const create = (files: string[]) =>
      postJson(
        `${host.url}/sessions`,
        envelope(
          "session.create",
          fence,
          createBody(id, {
            validateWorkspaceFiles: files,
          }),
        ),
      );

    await writeFile(join(workspace, "good.txt"), "local");
    const rejected = await create(["good.txt", "missing.txt"]);

    expect(rejected.status).toBe(409);
    expect(rejected.body.details).toMatchObject({
      reason: "invalid_file_reference",
      sessionCreateQuiescence: { version: 1, process: "not_started" },
    });
    expect(host.registry.list()).toHaveLength(0);
    expect((await create(["good.txt"])).status).toBe(201);
    expect(existsSync(logFile)).toBe(false);
  });

  it("retains adopted identity across restarts without inventing witnesses for old handles", async () => {
    const root = await makeTempDir("upgrade-refs-");
    const workspace = join(root, "ws");
    const options = {
      runtimeRoot: join(root, "runtime"),
      workspaceRoots: [root],
      fixture: "mock-acp-resource-reader.mjs",
    };
    const initial = await bootHost(options);
    const fence = {
      hostKey: initial.hostState.hostKey,
      assignmentId: randomUUID(),
      assignmentEpoch: 1,
      runId: "upgrade",
    };
    const id = await adoptDirectory(initial, fence, { dir: workspace });

    await initial.stop();
    await rename(workspace, join(root, "original"));
    await mkdir(workspace);
    await writeFile(join(workspace, "note.txt"), "replacement");
    const restart = await bootHost(options);
    const create = (host: BootedHost, extra: Record<string, unknown>) =>
      postJson(
        `${host.url}/sessions`,
        envelope("session.create", fence, createBody(id, extra)),
      );

    try {
      expect(
        (await create(restart, { validateWorkspaceFiles: ["note.txt"] }))
          .status,
      ).toBe(409);
    } finally {
      await restart.stop();
    }

    // Simulate a host upgraded from the last schema without file identity.
    const db = new DatabaseSync(join(initial.stateDir, HOST_STATE_FILE));

    try {
      db.exec(
        "ALTER TABLE workspaces DROP COLUMN file_roots; PRAGMA user_version = 28;",
      );
    } finally {
      db.close();
    }
    const upgraded = await bootHost(options);

    booted.push(upgraded);
    expect(upgraded.hostState.getWorkspace(id)?.fileRoots).toBeUndefined();
    expect(
      (await create(upgraded, { validateWorkspaceFiles: ["note.txt"] })).status,
    ).toBe(409);
    expect((await create(upgraded, {})).status).toBe(201);
  });

  it("pins local file links and refuses replaced roots for both wire formats", async () => {
    const root = await makeTempDir("root-binding-");
    const workspace = join(root, "ws");
    const file = join(workspace, "note.txt");
    const logFile = join(root, "acp.jsonl");

    process.env.MAISTER_ACP_INVOCATION_LOG = logFile;
    const host = await bootHost({
      runtimeRoot: join(root, "runtime"),
      workspaceRoots: [root],
      fixture: "mock-acp-resource-reader.mjs",
    });

    booted.push(host);
    const session = await createReaderSession({
      host,
      workspaceDir: workspace,
      runId: "root-binding",
      assignmentId: randomUUID(),
    });
    const local = {
      type: "resource_link",
      uri: pathToFileURL(file).href,
      name: "note.txt",
    };
    const relative = {
      type: "workspace_file_ref",
      relativePath: "note.txt",
      ordinal: 0,
    };
    const send = (block: typeof local | typeof relative) =>
      completePrompt(
        host,
        session.sessionId,
        envelope("session.prompt", session.fence, {
          stepId: "scratch-dialog",
          prompt: "read note",
          contentBlocks: [block],
        }),
      );

    await writeFile(file, "original");
    expect((await send(local)).status).toBe(200);
    const initial = await readFile(logFile, "utf8");

    expect(JSON.parse(initial).blocks[1].fsPath).not.toBe(file);
    await rename(workspace, join(root, "original"));
    await mkdir(workspace);
    await writeFile(file, "replacement");
    for (const block of [relative, local]) {
      expect((await send(block)).status).toBe(409);
    }
    await rename(workspace, join(root, "replacement"));
    await symlink(join(root, "replacement"), workspace);
    for (const block of [relative, local]) {
      expect((await send(block)).status).toBe(409);
    }
    expect(await readFile(logFile, "utf8")).toEqual(initial);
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
      "long-component".repeat(40),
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
      expect(bodyStr).not.toContain("long-component");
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
    const fileRoot = host.hostState.getWorkspace(sess.executionWorkspaceId)!
      .fileRoots!.workspace;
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
      root: fileRoot,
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
      root: fileRoot,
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
        root: fileRoot,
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
        root: fileRoot,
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

  it("rejects FIFO, intra-workspace symlinks, and >25 MiB sparse files without reading or invoking ACP, and accepts ..env", async () => {
    const root = await makeTempDir("sid10-confined-");
    const ws = join(root, "ws");

    await mkdir(join(ws, "inside-dir"), { recursive: true });
    await writeFile(join(ws, "inside-target.txt"), "inside-only");
    await writeFile(join(ws, "inside-dir", "leaf.txt"), "nested-inside");
    await symlink("inside-target.txt", join(ws, "intra-sym-file.txt"));
    await symlink(join(ws, "inside-target.txt"), join(ws, "intra-abs-sym.txt"));
    await symlink(join(ws, "inside-dir"), join(ws, "intra-sym-dir"));
    const dotDotEnvBytes = Buffer.from("DOTDOT_ENV=accepted\n", "utf8");

    await writeFile(join(ws, "..env"), dotDotEnvBytes);

    const oversizedPath = join(ws, "too-big.bin");
    const oversizedSize = MAX_RUNTIME_OBJECT_BYTES + 1;
    const fh = await open(oversizedPath, "w");

    try {
      await fh.truncate(oversizedSize);
    } finally {
      await fh.close();
    }

    const rejectedPaths = [
      "intra-sym-file.txt",
      "intra-abs-sym.txt",
      "intra-sym-dir/leaf.txt",
      "too-big.bin",
    ];

    if (process.platform !== "win32") {
      await exec("mkfifo", [join(ws, "pipe.fifo")]);
      rejectedPaths.push("pipe.fifo");
    }

    const logFile = join(root, "acp.jsonl");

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
      runId: `run-confined-${randomUUID().slice(0, 8)}`,
      assignmentId: randomUUID(),
    });

    const fileRoot = host.hostState.getWorkspace(sess.executionWorkspaceId)!
      .fileRoots!.workspace;
    let chunksRead = 0;

    await expect(
      readConfinedWorkspaceFile({
        root: fileRoot,
        relativePath: "too-big.bin",
        onChunk: () => {
          chunksRead += 1;
        },
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "invalid_file_reference" },
    });
    expect(chunksRead).toBe(0);

    for (const relativePath of rejectedPaths) {
      const res = await completePrompt(
        host,
        sess.sessionId,
        envelope("session.prompt", sess.fence, {
          stepId: "scratch-dialog",
          prompt: "reject bad file",
          contentBlocks: [
            { type: "workspace_file_ref", relativePath, ordinal: 0 },
          ],
        }),
      );

      expect(res.status, `expected 409 for ${relativePath}`).toBe(409);
      expect(res.body.details).toMatchObject({
        reason: "invalid_file_reference",
      });
    }
    expect(existsSync(logFile)).toBe(false);

    // `..env` is a valid filename (not `..`) for both workspace_file_ref and file:// link.
    const dotDotRef = await completePrompt(
      host,
      sess.sessionId,
      envelope("session.prompt", sess.fence, {
        stepId: "scratch-dialog",
        prompt: "read ..env",
        contentBlocks: [
          {
            type: "workspace_file_ref",
            relativePath: "..env",
            ordinal: 0,
            name: "..env",
          },
          {
            type: "resource_link",
            uri: pathToFileURL(join(ws, "..env")).href,
            name: "..env",
          },
        ],
      }),
    );

    expect(dotDotRef.status).toBe(200);
    const lines = (await readFile(logFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { blocks: Array<Record<string, unknown>> });

    expect(lines).toHaveLength(1);
    const expectedSha = createHash("sha256").update(dotDotEnvBytes).digest("hex");

    expect(lines[0]!.blocks[1]).toMatchObject({
      type: "resource_link",
      name: "..env",
      byteSize: dotDotEnvBytes.byteLength,
      sha256: expectedSha,
      readOnly: true,
    });
    expect(lines[0]!.blocks[2]).toMatchObject({
      type: "resource_link",
      name: "..env",
      byteSize: dotDotEnvBytes.byteLength,
      sha256: expectedSha,
      readOnly: true,
    });
  });

  it("enforces forbidCallerFileLinks on host-owned workspaces while still allowing workspace_file_ref", async () => {
    const root = await makeTempDir("sid10-host-owned-");
    const logFile = join(root, "acp.jsonl");

    process.env.MAISTER_ACP_INVOCATION_LOG = logFile;
    const host = await bootHost({
      runtimeRoot: join(root, "runtime"),
      workspaceRoots: [root],
      fixture: "mock-acp-resource-reader.mjs",
    });

    booted.push(host);
    const owner = {
      kind: "assignment" as const,
      hostKey: host.hostState.hostKey,
      runId: randomUUID(),
      assignmentId: randomUUID(),
      assignmentEpoch: 1,
    };
    const addressed = (path: string, body?: unknown) =>
      fetch(`${host.url}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const waitWsReceipt = (id: string) =>
      vi.waitFor(
        async () => {
          const res = await addressed(`/v1/commands/${id}`);

          expect(res.status).toBe(200);
          const json = (await res.json()) as { phase: string };

          expect(json.phase).not.toBe("accepted");

          return json;
        },
        { timeout: 10_000 },
      );

    const inputDigest = "a".repeat(64);
    const prepareId = randomUUID();
    const prepareRes = await addressed("/v1/workspaces/prepare", {
      workspaceProtocol: 1,
      command: {
        id: prepareId,
        kind: "workspace.prepare",
        issuedAt: new Date().toISOString(),
      },
      owner,
      payload: {
        mode: "emptyDirectory",
        inputDigest,
      } satisfies WorkspacePrepareInput,
    });

    expect(prepareRes.status).toBe(202);
    const prepared = (await waitWsReceipt(prepareId)) as WorkspacePrepareReceipt;

    if (prepared.phase !== "completed") {
      throw new Error(`prepare failed: ${JSON.stringify(prepared)}`);
    }
    const { handle, generation } = prepared.result.workspace;
    const fence = {
      hostKey: owner.hostKey,
      runId: owner.runId,
      assignmentId: owner.assignmentId,
      assignmentEpoch: owner.assignmentEpoch,
    };
    const seal = async (
      kind: "capability_profile" | "capability_instructions",
      logicalName: string,
      content: string,
    ) => {
      const objectId = randomUUID();
      const sha256 = createHash("sha256").update(content).digest("hex");
      const reserved = await postJson(
        `${host.url}/runtime-objects`,
        envelope("runtime_object.reserve", fence, {
          objectId,
          kind,
          logicalName,
          mimeType:
            kind === "capability_profile" ? "application/json" : "text/markdown",
          sizeBytes: Buffer.byteLength(content),
          sha256,
          generation: 1,
          retentionClass: "run",
        }),
      );

      expect(reserved.status).toBe(201);
      const uploaded = await fetch(
        `${host.url}/runtime-objects/${objectId}/content`,
        {
          method: "PUT",
          headers: {
            "content-type": "application/octet-stream",
            "content-length": String(Buffer.byteLength(content)),
            "content-digest": `sha-256=:${Buffer.from(sha256, "hex").toString("base64")}:`,
            "x-maister-command-id": randomUUID(),
            "x-maister-command-issued-at": new Date().toISOString(),
            "x-maister-assignment-id": owner.assignmentId,
            "x-maister-assignment-epoch": String(owner.assignmentEpoch),
            "x-maister-object-generation": "1",
            "x-maister-sha256": sha256,
          },
          body: content,
        },
      );

      expect(uploaded.status).toBe(200);
      await uploaded.body?.cancel();

      return { objectId, sha256 };
    };
    const workload = await seal(
      "capability_instructions",
      "workload-declarations.json",
      "[]",
    );
    const manifest = await seal(
      "capability_profile",
      "workspace-inputs.json",
      JSON.stringify({
        version: 1,
        workspaceInputDigest: inputDigest,
        files: [{ path: "workload-declarations.json", ...workload }],
      }),
    );
    const matId = randomUUID();
    const matRes = await addressed(`/v1/workspaces/${handle}/materialization`, {
      workspaceProtocol: 1,
      command: {
        id: matId,
        kind: "workspace.materialize",
        issuedAt: new Date().toISOString(),
      },
      owner,
      payload: {
        generation,
        manifestDigest: manifest.sha256,
        objects: [manifest, workload],
      },
    });

    expect(matRes.status).toBe(202);
    expect(await waitWsReceipt(matId)).toMatchObject({ phase: "completed" });

    const owned = host.hostState.getWorkspace(handle)!;
    const noteBytes = Buffer.from("host-owned-file-content\n", "utf8");
    const notePath = join(owned.realPath, "note.txt");

    await writeFile(notePath, noteBytes);

    const created = await postJson(
      `${host.url}/sessions`,
      envelope("session.create", fence, {
        executionWorkspaceId: handle,
        stepId: "scratch-dialog",
        executor: { agent: "claude", model: "test" },
      }),
    );

    expect(created.status).toBe(201);
    const sessionId = (created.body as { sessionId: string }).sessionId;
    const entry = host.registry.get(sessionId)!;

    expect(entry.record.workspaceOwnershipKind).toBe("host_owned");
    const readerChunks: string[] = [];

    entry.emitter.on(SESSION_EVENT_CHANNEL, (event: SessionEvent) => {
      if (event.type !== "session.update") return;
      const update = event.update as {
        sessionUpdate?: string;
        content?: { type?: string; text?: string };
      } | null;

      if (
        update?.sessionUpdate === "agent_message_chunk" &&
        update.content?.type === "text" &&
        typeof update.content.text === "string"
      ) {
        readerChunks.push(update.content.text);
      }
    });

    for (const block of [
      {
        type: "resource_link",
        uri: pathToFileURL(notePath).href,
        name: "note.txt",
      },
      {
        type: "resource",
        resource: {
          uri: pathToFileURL(notePath).href,
          text: "inline",
        },
      },
    ]) {
      const rejected = await completePrompt(
        host,
        sessionId,
        envelope("session.prompt", fence, {
          stepId: "scratch-dialog",
          prompt: "raw link forbidden",
          contentBlocks: [block],
        }),
      );

      expect(rejected.status).toBe(409);
      expect(rejected.body.details).toMatchObject({
        reason: "invalid_file_reference",
      });
    }
    expect(existsSync(logFile)).toBe(false);
    expect(readerChunks).toEqual([]);

    const allowed = await completePrompt(
      host,
      sessionId,
      envelope("session.prompt", fence, {
        stepId: "scratch-dialog",
        prompt: "negotiated ref allowed",
        contentBlocks: [
          {
            type: "workspace_file_ref",
            relativePath: "note.txt",
            ordinal: 0,
            name: "note.txt",
          },
        ],
      }),
    );

    expect(allowed.status).toBe(200);
    expect(allowed.body).toMatchObject({ stopReason: "end_turn" });
    expect(readerChunks).toHaveLength(1);
    const report = JSON.parse(readerChunks[0]!) as {
      blocks: Array<Record<string, unknown>>;
    };

    expect(report.blocks[1]).toMatchObject({
      type: "resource_link",
      name: "note.txt",
      byteSize: noteBytes.byteLength,
      sha256: createHash("sha256").update(noteBytes).digest("hex"),
    });
  });

  it("refuses adopting <stateDir>/turn-views and in-memory <runtimeRoot>/turn-views", async () => {
    const root = await makeTempDir("sid10-turn-views-adopt-");
    const runtimeRoot = join(root, "runtime");
    const stateDir = join(root, "state");

    await mkdir(runtimeRoot, { recursive: true });
    await mkdir(stateDir, { recursive: true });
    const host = await bootHost({
      runtimeRoot,
      stateDir,
      workspaceRoots: [root],
    });

    booted.push(host);
    const stateTurnViews = join(stateDir, "turn-views");
    const stateTurnViewsNested = join(stateTurnViews, "nested");

    await mkdir(stateTurnViewsNested, { recursive: true });
    const fence = {
      hostKey: host.hostState.hostKey,
      runId: "adopt-turn-views-disk",
      assignmentId: randomUUID(),
      assignmentEpoch: 1,
    };

    for (const candidate of [stateTurnViews, stateTurnViewsNested]) {
      const res = await postJson(
        `${host.url}/workspaces/adopt`,
        envelope("workspace.adopt", fence, {
          runId: fence.runId,
          projectSlug: "demo",
          kind: "directory",
          path: candidate,
        }),
      );

      expect(res.status).toBe(409);
      expect(res.body.details).toMatchObject({
        reason: "workspace_rejected",
        rule: "inside_state_dir",
      });
    }

    const memRuntime = join(root, "mem-runtime");

    await mkdir(memRuntime, { recursive: true });
    const memState = openHostState({ inMemory: true, logger: silentLogger });

    extraStates.push(memState);
    const memHost = await bootHost({
      runtimeRoot: memRuntime,
      hostState: memState,
      workspaceRoots: [root, memRuntime],
    });

    booted.push(memHost);
    const memTurnViews = join(memRuntime, "turn-views");
    const memTurnViewsNested = join(memTurnViews, "nested");

    await mkdir(memTurnViewsNested, { recursive: true });
    const memFence = {
      hostKey: memHost.hostState.hostKey,
      runId: "adopt-turn-views-mem",
      assignmentId: randomUUID(),
      assignmentEpoch: 1,
    };

    for (const candidate of [memTurnViews, memTurnViewsNested]) {
      const res = await postJson(
        `${memHost.url}/workspaces/adopt`,
        envelope("workspace.adopt", memFence, {
          runId: memFence.runId,
          projectSlug: "demo",
          kind: "directory",
          path: candidate,
        }),
      );

      expect(res.status).toBe(409);
      expect(res.body.details).toMatchObject({
        reason: "workspace_rejected",
        rule: "inside_state_dir",
      });
    }
  });

  it("isolates turn views across sibling sessions and workspaces, and tracks turn-view: spool reservations", async () => {
    const root = await makeTempDir("sid10-isolation-");
    const wsA = join(root, "ws-a");
    const wsB = join(root, "ws-b");
    const wsC = join(root, "ws-c");

    await Promise.all([
      mkdir(wsA, { recursive: true }),
      mkdir(wsB, { recursive: true }),
      mkdir(wsC, { recursive: true }),
    ]);
    const bytesA = Buffer.alloc(4_096, 0x61);
    const bytesB = Buffer.alloc(8_192, 0x62);
    const bytesC = Buffer.alloc(12_288, 0x63);

    await Promise.all([
      writeFile(join(wsA, "a.txt"), bytesA),
      writeFile(join(wsB, "b.txt"), bytesB),
      writeFile(join(wsC, "c.txt"), bytesC),
    ]);

    const logFile = join(root, "probe.jsonl");

    process.env.MAISTER_ACP_INVOCATION_LOG = logFile;
    const host = await bootHost({
      runtimeRoot: join(root, "runtime"),
      workspaceRoots: [root],
      spawnOverrides: {
        binary: process.execPath,
        preArgs: [IMAGE_PROBE_FIXTURE, "--controlled-prompt"],
      },
    });

    booted.push(host);
    const runId = `run-iso-${randomUUID().slice(0, 8)}`;
    const fence = {
      hostKey: host.hostState.hostKey,
      runId,
      assignmentId: randomUUID(),
      assignmentEpoch: 1,
    };
    const adoptFresh = async (dir: string) => {
      const res = await postJson(
        `${host.url}/workspaces/adopt`,
        envelope("workspace.adopt", fence, {
          runId,
          projectSlug: "demo",
          kind: "directory",
          path: dir,
        }),
      );

      expect(res.status).toBe(200);

      return (res.body as { executionWorkspaceId: string }).executionWorkspaceId;
    };
    const wsAId = await adoptFresh(wsA);
    const wsBId = await adoptFresh(wsB);
    const wsCId = await adoptFresh(wsC);

    const openProbeSession = async (executionWorkspaceId: string) => {
      const res = await postJson(
        `${host.url}/sessions`,
        envelope("session.create", fence, {
          executionWorkspaceId,
          stepId: "scratch-dialog",
          executor: { agent: "claude", model: "test" },
        }),
      );

      expect(res.status).toBe(201);

      return (res.body as { sessionId: string }).sessionId;
    };
    const readProbeRows = async () => {
      try {
        return (await readFile(logFile, "utf8"))
          .trim()
          .split("\n")
          .filter(Boolean)
          .map(
            (line) =>
              JSON.parse(line) as {
                method: string;
                blocks: Array<{ type: string; fsPath?: string; name?: string }>;
              },
          );
      } catch {
        return [];
      }
    };
    const turnViewSpools = () => {
      const db = new DatabaseSync(join(host.stateDir, HOST_STATE_FILE), {
        readOnly: true,
      });

      try {
        return db
          .prepare(
            "SELECT file_id, kind, capacity_bytes, written_bytes, sealed FROM runtime_files WHERE file_id LIKE 'turn-view:%' ORDER BY written_bytes ASC",
          )
          .all() as Array<{
          file_id: string;
          kind: string;
          capacity_bytes: number;
          written_bytes: number;
          sealed: number;
        }>;
      } finally {
        db.close();
      }
    };
    const startRefPrompt = async (sessionId: string, relativePath: string) => {
      const body = envelope("session.prompt", fence, {
        stepId: "scratch-dialog",
        prompt: `hold ${relativePath}`,
        contentBlocks: [{ type: "workspace_file_ref", relativePath, ordinal: 0 }],
      });
      const res = await postJson(
        `${host.url}/sessions/${sessionId}/prompts`,
        body,
      );

      expect(res.status).toBe(202);

      return body.command.id;
    };

    const sessA = await openProbeSession(wsAId);
    const sessB = await openProbeSession(wsBId);
    const sessC = await openProbeSession(wsCId);
    const budgetBefore = host.hostState.runtimeFileBudget().chargedBytes;

    expect(turnViewSpools()).toEqual([]);

    const cmdA = await startRefPrompt(sessA, "a.txt");
    const cmdB = await startRefPrompt(sessB, "b.txt");
    const cmdC = await startRefPrompt(sessC, "c.txt");

    await vi.waitFor(async () => {
      expect(await readProbeRows()).toHaveLength(3);
    });
    const rows = await readProbeRows();
    const viewPathFor = (name: string) => {
      const row = rows.find((r) => r.blocks.some((b) => b.name === name));
      const block = row?.blocks.find((b) => b.name === name);

      if (!block?.fsPath) throw new Error(`Missing view path for ${name}`);

      return block.fsPath;
    };
    const viewA = viewPathFor("a.txt");
    const viewB = viewPathFor("b.txt");
    const viewC = viewPathFor("c.txt");

    expect(existsSync(viewA)).toBe(true);
    expect(existsSync(viewB)).toBe(true);
    expect(existsSync(viewC)).toBe(true);
    expect(turnViewSpools()).toEqual([
      expect.objectContaining({
        kind: "spool",
        capacity_bytes: bytesA.byteLength,
        written_bytes: bytesA.byteLength,
        sealed: 1,
      }),
      expect.objectContaining({
        kind: "spool",
        capacity_bytes: bytesB.byteLength,
        written_bytes: bytesB.byteLength,
        sealed: 1,
      }),
      expect.objectContaining({
        kind: "spool",
        capacity_bytes: bytesC.byteLength,
        written_bytes: bytesC.byteLength,
        sealed: 1,
      }),
    ]);
    expect(host.hostState.runtimeFileBudget().chargedBytes).toBeGreaterThanOrEqual(
      budgetBefore + bytesA.byteLength + bytesB.byteLength + bytesC.byteLength,
    );

    // Deleting session A releases only session A's pinned view & spool.
    const delSessA = await postJson(
      `${host.url}/sessions/${sessA}`,
      envelope("session.delete", fence, {}),
      "DELETE",
    );

    expect(delSessA.status).toBe(204);
    expect(existsSync(viewA)).toBe(false);
    expect(existsSync(viewB)).toBe(true);
    expect(existsSync(viewC)).toBe(true);
    expect(turnViewSpools()).toHaveLength(2);
    expect(cmdA).toBeTruthy();

    // Deleting workspace B releases only workspace B's pinned view & spool (workspace C survives).
    const delWsB = await postJson(
      `${host.url}/workspaces/${wsBId}`,
      envelope("workspace.release", fence, {}),
      "DELETE",
    );

    expect(delWsB.status).toBe(200);
    expect(existsSync(viewB)).toBe(false);
    expect(existsSync(viewC)).toBe(true);
    expect(turnViewSpools()).toHaveLength(1);
    expect(turnViewSpools()[0]!.written_bytes).toBe(bytesC.byteLength);
    const budgetWithC = host.hostState.runtimeFileBudget().chargedBytes;

    // Completing session C's prompt releases the final turn view & spool reservation.
    const pidC = host.registry.get(sessC)!.record.adapterPid!;

    process.kill(pidC, "SIGUSR1");
    await waitFor(
      () => host.hostState.getReceipt(cmdC)?.phase === "completed",
      10_000,
    );
    await waitFor(() => !existsSync(viewC) && turnViewSpools().length === 0, 5_000);
    expect(host.hostState.runtimeFileBudget().chargedBytes).toBe(
      budgetWithC - bytesC.byteLength,
    );

    // Finish session B cleanly.
    const pidB = host.registry.get(sessB)!.record.adapterPid!;

    process.kill(pidB, "SIGUSR1");
    await waitFor(
      () => host.hostState.getReceipt(cmdB)?.phase === "completed",
      10_000,
    );
  });

  it("enforces native ACP image boundaries (393_216 vs 393_217, JPEG, MIME/magic mismatch, non-image child, and steer image)", async () => {
    const root = await makeTempDir("sid10-images-");
    const ws = join(root, "ws");

    await mkdir(ws, { recursive: true });
    const exactBytes = Buffer.alloc(393_216, 0x00);

    VALID_PNG_BYTES.copy(exactBytes, 0);
    const overBytes = Buffer.alloc(393_217, 0x00);

    VALID_PNG_BYTES.copy(overBytes, 0);
    const fakePngBytes = Buffer.from("not-really-a-png-payload", "utf8");

    // 1. Image-capable mock-acp-resource-reader.mjs
    const readerLog = join(root, "reader.jsonl");

    process.env.MAISTER_ACP_INVOCATION_LOG = readerLog;
    const readerHost = await bootHost({
      runtimeRoot: join(root, "rt-reader"),
      workspaceRoots: [root],
      fixture: "mock-acp-resource-reader.mjs",
    });

    booted.push(readerHost);
    const readerSess = await createReaderSession({
      host: readerHost,
      workspaceDir: ws,
      runId: `run-img-${randomUUID().slice(0, 8)}`,
      assignmentId: randomUUID(),
    });
    const exactPng = await uploadAttachmentObject({
      host: readerHost,
      fence: readerSess.fence,
      logicalName: "scratch-upload-exact.png",
      mimeType: "image/png",
      bytes: exactBytes,
    });
    const overPng = await uploadAttachmentObject({
      host: readerHost,
      fence: readerSess.fence,
      logicalName: "scratch-upload-over.png",
      mimeType: "image/png",
      bytes: overBytes,
    });
    const jpegImg = await uploadAttachmentObject({
      host: readerHost,
      fence: readerSess.fence,
      logicalName: "scratch-upload-photo.jpg",
      mimeType: "image/jpeg",
      bytes: VALID_JPEG_BYTES,
    });
    const spoofedPng = await uploadAttachmentObject({
      host: readerHost,
      fence: readerSess.fence,
      logicalName: "scratch-upload-spoof.png",
      mimeType: "image/png",
      bytes: fakePngBytes,
    });
    const wrongBlockMime = await uploadAttachmentObject({
      host: readerHost,
      fence: readerSess.fence,
      logicalName: "scratch-upload-mismatch.png",
      mimeType: "image/png",
      bytes: VALID_PNG_BYTES,
    });

    const runReaderTurn = async (blocks: Array<Record<string, unknown>>) => {
      const res = await completePrompt(
        readerHost,
        readerSess.sessionId,
        envelope("session.prompt", readerSess.fence, {
          stepId: "scratch-dialog",
          prompt: "inspect image",
          contentBlocks: blocks,
        }),
      );

      expect(res.status).toBe(200);
    };

    // Exact 393_216 bytes -> inline image
    await runReaderTurn([
      {
        type: "runtime_object",
        objectId: exactPng.objectId,
        name: "exact.png",
        mimeType: "image/png",
      },
    ]);
    // 393_217 bytes -> stays resource_link
    await runReaderTurn([
      {
        type: "runtime_object",
        objectId: overPng.objectId,
        name: "over.png",
        mimeType: "image/png",
      },
    ]);
    // Valid JPEG -> inline image; magic mismatch & block MIME mismatch -> stay resource_link
    await runReaderTurn([
      {
        type: "runtime_object",
        objectId: jpegImg.objectId,
        name: "photo.jpg",
        mimeType: "image/jpeg",
      },
      {
        type: "runtime_object",
        objectId: spoofedPng.objectId,
        name: "spoof.png",
        mimeType: "image/png",
      },
      {
        type: "runtime_object",
        objectId: wrongBlockMime.objectId,
        name: "mismatch.jpg",
        mimeType: "image/jpeg",
      },
    ]);

    const readerReports = (await readFile(readerLog, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { blocks: Array<Record<string, unknown>> });

    expect(readerReports).toHaveLength(3);
    expect(readerReports[0]!.blocks[1]).toMatchObject({
      type: "image",
      mimeType: "image/png",
      byteSize: 393_216,
      sha256: exactPng.sha256,
    });
    expect(readerReports[1]!.blocks[1]).toMatchObject({
      type: "resource_link",
      name: "over.png",
      byteSize: 393_217,
      sha256: overPng.sha256,
    });
    expect(readerReports[2]!.blocks[1]).toMatchObject({
      type: "image",
      mimeType: "image/jpeg",
      byteSize: VALID_JPEG_BYTES.byteLength,
      sha256: jpegImg.sha256,
    });
    expect(readerReports[2]!.blocks[2]).toMatchObject({
      type: "resource_link",
      name: "spoof.png",
      sha256: spoofedPng.sha256,
    });
    expect(readerReports[2]!.blocks[3]).toMatchObject({
      type: "resource_link",
      name: "mismatch.jpg",
      sha256: wrongBlockMime.sha256,
    });

    // 2. Non-image-capable child -> eligible Scratch PNG stays resource_link
    const noImgLog = join(root, "no-img.jsonl");

    process.env.MAISTER_ACP_INVOCATION_LOG = noImgLog;
    const noImgHost = await bootHost({
      runtimeRoot: join(root, "rt-no-img"),
      workspaceRoots: [root],
      spawnOverrides: {
        binary: process.execPath,
        preArgs: [IMAGE_PROBE_FIXTURE, "--no-image"],
      },
    });

    booted.push(noImgHost);
    const noImgSess = await createReaderSession({
      host: noImgHost,
      workspaceDir: ws,
      runId: `run-noimg-${randomUUID().slice(0, 8)}`,
      assignmentId: randomUUID(),
    });
    const smallPng = await uploadAttachmentObject({
      host: noImgHost,
      fence: noImgSess.fence,
      logicalName: "scratch-upload-small.png",
      mimeType: "image/png",
      bytes: VALID_PNG_BYTES,
    });
    const noImgRes = await completePrompt(
      noImgHost,
      noImgSess.sessionId,
      envelope("session.prompt", noImgSess.fence, {
        stepId: "scratch-dialog",
        prompt: "no image support",
        contentBlocks: [
          {
            type: "runtime_object",
            objectId: smallPng.objectId,
            name: "small.png",
            mimeType: "image/png",
          },
        ],
      }),
    );

    expect(noImgRes.status).toBe(200);
    const noImgReport = JSON.parse((await readFile(noImgLog, "utf8")).trim()) as {
      blocks: Array<Record<string, unknown>>;
    };

    expect(noImgReport.blocks[1]).toMatchObject({
      type: "resource_link",
      name: "small.png",
      sha256: smallPng.sha256,
    });

    // 3. Steer image on an image-capable steering child
    const steerLog = join(root, "steer.jsonl");

    process.env.MAISTER_ACP_INVOCATION_LOG = steerLog;
    const steerHost = await bootHost({
      runtimeRoot: join(root, "rt-steer"),
      workspaceRoots: [root],
      spawnOverrides: {
        binary: process.execPath,
        preArgs: [IMAGE_PROBE_FIXTURE, "--steering", "--controlled-prompt"],
      },
    });

    booted.push(steerHost);
    const steerSess = await createReaderSession({
      host: steerHost,
      workspaceDir: ws,
      runId: `run-steer-${randomUUID().slice(0, 8)}`,
      assignmentId: randomUUID(),
    });
    const steerJpeg = await uploadAttachmentObject({
      host: steerHost,
      fence: steerSess.fence,
      logicalName: "scratch-upload-steer.jpg",
      mimeType: "image/jpeg",
      bytes: VALID_JPEG_BYTES,
    });
    const steerOver = await uploadAttachmentObject({
      host: steerHost,
      fence: steerSess.fence,
      logicalName: "scratch-upload-steer-over.png",
      mimeType: "image/png",
      bytes: overBytes,
    });
    const parentBody = envelope("session.prompt", steerSess.fence, {
      stepId: "scratch-dialog",
      prompt: "hold for steer",
    });
    const admitted = await postJson(
      `${steerHost.url}/sessions/${steerSess.sessionId}/prompts`,
      parentBody,
    );

    expect(admitted.status).toBe(202);
    await vi.waitFor(async () => {
      const content = await readFile(steerLog, "utf8").catch(() => "");

      expect(content.trim().split("\n").filter(Boolean)).toHaveLength(1);
    });
    const steered = await postJson(
      `${steerHost.url}/sessions/${steerSess.sessionId}/steer`,
      envelope("session.steer", steerSess.fence, {
        parentCommandId: parentBody.command.id,
        contentBlocks: [
          { type: "text", text: "check this screenshot" },
          {
            type: "runtime_object",
            objectId: steerJpeg.objectId,
            name: "steer.jpg",
            mimeType: "image/jpeg",
          },
          {
            type: "runtime_object",
            objectId: steerOver.objectId,
            name: "steer-over.png",
            mimeType: "image/png",
          },
        ],
      }),
    );

    expect(steered.status).toBe(200);
    process.kill(
      steerHost.registry.get(steerSess.sessionId)!.record.adapterPid!,
      "SIGUSR1",
    );
    await waitFor(
      () => steerHost.hostState.getReceipt(parentBody.command.id)?.phase === "completed",
      10_000,
    );
    const steerRows = (await readFile(steerLog, "utf8"))
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as {
            method: string;
            blocks: Array<Record<string, unknown>>;
          },
      );
    const steerRow = steerRows.find((r) => r.method === "_session/steering");

    expect(steerRow?.blocks).toEqual([
      { type: "text", text: "check this screenshot" },
      {
        type: "image",
        mimeType: "image/jpeg",
        byteSize: VALID_JPEG_BYTES.byteLength,
        sha256: steerJpeg.sha256,
      },
      expect.objectContaining({
        type: "resource_link",
        name: "steer-over.png",
        byteSize: 393_217,
        sha256: steerOver.sha256,
      }),
    ]);
  });
});
