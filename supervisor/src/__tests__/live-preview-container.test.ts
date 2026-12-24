import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer, type RequestListener, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  isLivePreviewStatReadableByContainer,
  requestUnixHttp,
} from "../live-preview-container";
import { grantLinuxPreviewReadAccess } from "../prepare-owned-workspace";

const tempDirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function listenUnix(handler: RequestListener): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "maister-lp-http-"));

  tempDirs.push(dir);
  const socketPath = join(dir, "relay.sock");
  const server = createServer(handler);

  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });

  return socketPath;
}

describe("requestUnixHttp (F15 live preview readiness & buffering)", () => {
  it("resolves headersOnly readiness probes immediately on streaming responses without waiting for EOF", async () => {
    let serverClosedResolve!: () => void;
    const serverClosed = new Promise<void>((resolve) => {
      serverClosedResolve = resolve;
    });

    const socketPath = await listenUnix((_req, res) => {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "transfer-encoding": "chunked",
      });
      res.write("<!doctype html><html><body>streaming...");
      // Deliberately never call res.end() to model SSR streaming / SSE / slow body
      res.once("close", () => serverClosedResolve());
    });

    const started = performance.now();
    const response = await requestUnixHttp({
      socketPath,
      path: "/",
      method: "GET",
      headersOnly: true,
      signal: AbortSignal.timeout(400),
    });
    const elapsedMs = performance.now() - started;

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(response.body.byteLength).toBe(0);
    expect(elapsedMs).toBeLessThan(350);
    await expect(
      Promise.race([
        serverClosed,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("server socket did not close")), 500),
        ),
      ]),
    ).resolves.toBeUndefined();
  });

  it("buffers full bodies, enforces maxResponseBytes, and rejects prematurely truncated responses", async () => {
    const socketPath = await listenUnix((req, res) => {
      if (req.url === "/ok") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("hello-preview");

        return;
      }
      if (req.url === "/oversize") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("x".repeat(256));

        return;
      }
      // /truncated: claim 100 bytes then destroy the connection early
      res.writeHead(200, {
        "content-type": "text/plain",
        "content-length": "100",
      });
      res.write("partial");
      setTimeout(() => res.socket?.destroy(), 10);
    });

    const ok = await requestUnixHttp({
      socketPath,
      path: "/ok",
      method: "GET",
      maxResponseBytes: 64,
      signal: AbortSignal.timeout(1_000),
    });

    expect(ok.status).toBe(200);
    expect(Buffer.from(ok.body).toString("utf8")).toBe("hello-preview");

    await expect(
      requestUnixHttp({
        socketPath,
        path: "/oversize",
        method: "GET",
        maxResponseBytes: 64,
        signal: AbortSignal.timeout(1_000),
      }),
    ).rejects.toThrow(/exceeded its budget/);

    await expect(
      requestUnixHttp({
        socketPath,
        path: "/truncated",
        method: "GET",
        maxResponseBytes: 256,
        signal: AbortSignal.timeout(1_000),
      }),
    ).rejects.toThrow(/prematurely|socket hang up|aborted/i);
  });
});

describe("R2-07 Linux live preview container readability under UMask=0077", () => {
  it("accepts UID 65532, GID 65532 group-readable, and world-readable entries while rejecting private 0700 dirs", () => {
    expect(
      isLivePreviewStatReadableByContainer({
        isDirectory: () => true,
        uid: 65532,
        gid: 65532,
        mode: 0o700,
      }),
    ).toBe(true);
    expect(
      isLivePreviewStatReadableByContainer({
        isDirectory: () => true,
        uid: 1000,
        gid: 65532,
        mode: 0o750,
      }),
    ).toBe(true);
    expect(
      isLivePreviewStatReadableByContainer({
        isDirectory: () => false,
        uid: 1000,
        gid: 65532,
        mode: 0o640,
      }),
    ).toBe(true);
    expect(
      isLivePreviewStatReadableByContainer({
        isDirectory: () => true,
        uid: 1000,
        gid: 1000,
        mode: 0o755,
      }),
    ).toBe(true);
    expect(
      isLivePreviewStatReadableByContainer({
        isDirectory: () => true,
        uid: 1000,
        gid: 1000,
        mode: 0o700,
      }),
    ).toBe(false);
    expect(
      isLivePreviewStatReadableByContainer({
        isDirectory: () => true,
        uid: 1000,
        gid: 65532,
        mode: 0o700,
      }),
    ).toBe(false);
    // Linux POSIX DAC: when gid matches 65532 (and uid does not), kernel checks
    // only group bits and never falls through to world/other bits.
    expect(
      isLivePreviewStatReadableByContainer({
        isDirectory: () => true,
        uid: 1000,
        gid: 65532,
        mode: 0o705,
      }),
    ).toBe(false);
    expect(
      isLivePreviewStatReadableByContainer({
        isDirectory: () => false,
        uid: 1000,
        gid: 65532,
        mode: 0o604,
      }),
    ).toBe(false);
  });

  it("normalizes nested UMask=0077 worktree files and directories for UID 65532 while keeping .git private and skipping symlinks", async () => {
    const root = await mkdtemp(join(tmpdir(), "maister-lp-umask-"));

    tempDirs.push(root);
    const externalTarget = join(root, "outside-secret.txt");

    await writeFile(externalTarget, "secret\n", { mode: 0o600 });
    await chmod(externalTarget, 0o600);

    const worktree = join(root, "worktree");
    const nested = join(worktree, "src", "app");

    await mkdir(nested, { recursive: true, mode: 0o700 });
    await chmod(worktree, 0o700);
    await chmod(join(worktree, "src"), 0o700);
    await chmod(nested, 0o700);

    const gitFile = join(worktree, ".git");
    const sourceFile = join(nested, "index.html");
    const scriptFile = join(nested, "start.sh");
    const linkPath = join(nested, "escape.link");

    await writeFile(gitFile, "gitdir: /private/repo\n", { mode: 0o600 });
    await chmod(gitFile, 0o600);
    await writeFile(sourceFile, "<h1>hi</h1>\n", { mode: 0o600 });
    await chmod(sourceFile, 0o600);
    await writeFile(scriptFile, "#!/bin/sh\necho ok\n", { mode: 0o700 });
    await chmod(scriptFile, 0o700);
    await symlink(externalTarget, linkPath);

    const grant = await grantLinuxPreviewReadAccess(worktree, { force: true });
    expect(grant).toEqual({ granted: true, truncated: false });

    expect((await stat(worktree)).mode & 0o777).toBe(0o755);
    expect((await stat(join(worktree, "src"))).mode & 0o777).toBe(0o755);
    expect((await stat(nested)).mode & 0o777).toBe(0o755);
    expect((await stat(sourceFile)).mode & 0o777).toBe(0o644);
    expect((await stat(scriptFile)).mode & 0o777).toBe(0o755);
    expect((await stat(gitFile)).mode & 0o777).toBe(0o600);
    expect((await lstat(externalTarget)).mode & 0o777).toBe(0o600);
    expect(isLivePreviewStatReadableByContainer(await stat(worktree))).toBe(
      true,
    );
    expect(isLivePreviewStatReadableByContainer(await stat(sourceFile))).toBe(
      true,
    );
  });

  it("R3-03: refuses to chmod unmanaged directories outside a 0700 parent and reports truncation cleanly", async () => {
    const root = await mkdtemp(join(tmpdir(), "maister-lp-r303-"));

    tempDirs.push(root);
    // Unmanaged parent with 0755 must not be broadened.
    const unmanagedParent = join(root, "public-parent");
    const unmanagedDir = join(unmanagedParent, "private-dir");
    const secretFile = join(unmanagedDir, "secret.env");

    await mkdir(unmanagedDir, { recursive: true, mode: 0o700 });
    await chmod(unmanagedParent, 0o755);
    await chmod(unmanagedDir, 0o700);
    await writeFile(secretFile, "TOKEN=1\n", { mode: 0o600 });
    await chmod(secretFile, 0o600);

    const refused = await grantLinuxPreviewReadAccess(unmanagedDir, {
      force: true,
    });
    expect(refused).toEqual({ granted: false, truncated: false });
    expect((await stat(unmanagedDir)).mode & 0o777).toBe(0o700);
    expect((await stat(secretFile)).mode & 0o777).toBe(0o600);

    // Managed 0700 parent reports truncation when entry limit is reached.
    const managedWorktree = join(root, "bounded-wt");
    await mkdir(join(managedWorktree, "a", "b"), { recursive: true, mode: 0o700 });
    await writeFile(join(managedWorktree, "top.txt"), "top", { mode: 0o600 });
    await writeFile(join(managedWorktree, "a", "b", "deep.txt"), "deep", {
      mode: 0o600,
    });
    const bounded = await grantLinuxPreviewReadAccess(managedWorktree, {
      force: true,
      maxEntries: 2,
    });
    expect(bounded).toEqual({ granted: true, truncated: true });
    // BFS visited the top-level entries before hitting the cap.
    expect((await stat(join(managedWorktree, "top.txt"))).mode & 0o777).toBe(
      0o644,
    );
  });
});
