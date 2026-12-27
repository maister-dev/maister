import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { join } from "node:path";
import { promisify } from "node:util";

import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { expect, it, vi } from "vitest";

import { GET as readTasks } from "@/app/api/v1/ext/projects/[slug]/tasks/route";
import { POST as launch } from "@/app/api/task-launch-intents/route";
import { GET as options } from "@/app/api/task-launch-intents/options/route";
import {
  executionIsolationBindings,
  platformRuntimeSettings,
  workspaces,
} from "@/lib/db/schema";
import {
  TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE,
  TASK_LAUNCH_V2_MEDIA_TYPE,
  taskLaunchV2ReceiptSchema,
} from "@/lib/tasks/launch-v2-receipt";
import { seedProjectFacadeAgentProject } from "@/test-support/offline-agent-admission";

import { withNativeBoardHost } from "./board-host.mts";
import { verifyNativeRetirement } from "./retirement.mts";

const execute = promisify(execFile);
const session = vi.hoisted(() => ({ userId: "" }));

vi.mock("@/auth", () => ({
  auth: async () => ({ user: { id: session.userId } }),
}));

async function openFixtureWeb(root: string) {
  const keyPath = join(root, "web.key");
  const certificatePath = join(root, "web.pem");
  const config = join(root, "tls.cnf");
  await writeFile(config, `[req]
prompt = no
distinguished_name = name
x509_extensions = fixture
[name]
CN = MAIster project MCP fixture
[fixture]
basicConstraints = critical,CA:true
keyUsage = critical,digitalSignature,keyEncipherment,keyCertSign
extendedKeyUsage = serverAuth
subjectAltName = IP:127.0.0.1
`, { mode: 0o600 });
  await execute("/usr/bin/openssl", [
    "req", "-new", "-newkey", "rsa:2048", "-nodes", "-x509", "-days", "1",
    "-config", config, "-keyout", keyPath, "-out", certificatePath,
  ]);
  const [key, certificate] = await Promise.all([
    readFile(keyPath), readFile(certificatePath, "utf8"),
  ]);
  await unlink(keyPath);
  const gitRepository = join(root, "repository.git");
  const gitRequests: string[] = [];
  const calls: { path: string; status: number }[] = [];
  const errors: unknown[] = [];
  const server = createServer({ key, cert: certificate }, (request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "https://" + request.headers.host);
      const gitFile = /^\/repository\.git\/(HEAD|info\/refs|objects\/(?:[a-f0-9]{2}\/[a-f0-9]{38}|info\/packs|pack\/pack-[a-f0-9]{40}\.(?:pack|idx)))$/u.exec(url.pathname);
      if (request.method === "GET" && gitFile) {
        const file = await readFile(join(gitRepository, gitFile[1])).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (file === null) {
          response.writeHead(404).end();
          return;
        }
        gitRequests.push(gitFile[1]);
        response.writeHead(200, {
          "content-type": gitFile[1] === "info/refs" ? "text/plain" : "application/octet-stream",
        }).end(file);
        return;
      }
      const match = /^\/api\/v1\/ext\/projects\/([a-f0-9-]+)\/tasks$/u.exec(url.pathname);
      if (request.method !== "GET" || !match) {
        calls.push({ path: url.pathname, status: 404 });
        response.writeHead(404).end();
        return;
      }
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) {
        if (typeof value === "string") headers.set(name, value);
      }
      const result = await readTasks(new NextRequest(url, { headers }), {
        params: Promise.resolve({ slug: match[1] }),
      });
      calls.push({ path: url.pathname, status: result.status });
      response.writeHead(result.status, { "content-type": "application/json" })
        .end(await result.text());
    })().catch((error: unknown) => {
      errors.push(error);
      response.writeHead(500).end();
    });
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected fixture HTTPS port");
    const origin = `https://127.0.0.1:${address.port}`;
    return {
      origin,
      gitLocator: origin + "/repository.git",
      certificate, certificatePath, calls, errors, gitRequests,
      async publishRepository(repo: string) {
        await execute("git", ["clone", "--bare", "--", repo, gitRepository]);
        await execute("git", ["-C", gitRepository, "update-server-info"]);
      },
      async close() {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  } catch (error) {
    server.close();
    throw error;
  }
}

it("launches a protected assigned project Run with a native scoped MCP facade", async () => {
  const root = await realpath(await mkdtemp("/tmp/ms-project-mcp."));
  let server: Awaited<ReturnType<typeof openFixtureWeb>> | undefined;
  try {
    const web = await openFixtureWeb(root);
    server = web;
    await withNativeBoardHost("native_project_mcp", async (database, boardRoot) => {
      const fixture = await seedProjectFacadeAgentProject(database, boardRoot);
      await web.publishRepository(fixture.repo);
      const gitHome = join(boardRoot, "git-home");
      await mkdir(gitHome, { mode: 0o700 });
      await execute("git", ["config", "--file", join(gitHome, ".gitconfig"),
        "http.sslCAInfo", web.certificatePath]);
      vi.stubEnv("HOME", gitHome);
      await execute("git", ["ls-remote", "--refs", "--heads", "--", web.gitLocator, "refs/heads/main"]);
      web.gitRequests.length = 0;
      await database.db.update(platformRuntimeSettings).set({
        isolationRevision: 1n,
        isolationPolicy: { mcpIds: ["maister"] },
      }).where(eq(platformRuntimeSettings.id, "singleton"));
      return fixture;
    }, async ({ db, host, project, executionHostId, runUntilReview }) => {
      const [platform] = await db.select({ policy: platformRuntimeSettings.isolationPolicy })
        .from(platformRuntimeSettings).where(eq(platformRuntimeSettings.id, "singleton"));
      expect(platform?.policy).toMatchObject({ mcpIds: ["maister"] });
      session.userId = project.userId;
      const placement = { kind: "pinned", executionHostId };
      const url = "http://localhost/api/task-launch-intents";
      const query = new URLSearchParams({
        taskId: project.taskId, ...project.selection, placement: "pinned", executionHostId,
      });
      const previewResponse = await options(new Request(url + "/options?" + query, {
        headers: { Accept: TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE + ", application/json" },
      }));
      const preview = await previewResponse.json();
      expect({ status: previewResponse.status, preview }, JSON.stringify(preview.isolation)).toMatchObject({
        status: 200,
        preview: {
          placementV2: placement,
          isolation: { slots: [{ class: "isolated", eligible: true }] },
        },
      });
      const submitted = await launch(new Request(url, {
        method: "POST",
        headers: {
          Accept: TASK_LAUNCH_V2_MEDIA_TYPE,
          "Content-Type": TASK_LAUNCH_V2_MEDIA_TYPE,
          Origin: "http://localhost",
          "Idempotency-Key": randomUUID(),
        },
        body: JSON.stringify({
          taskId: project.taskId, ...project.selection, placement,
          expectedTaskRevision: preview.taskRevision,
          expectedSettingsToken: preview.settingsToken,
        }),
      }));
      const response = await submitted.json();
      expect({ status: submitted.status, response }).toMatchObject({ status: 202 });
      const { requestId } = taskLaunchV2ReceiptSchema.parse(response);
      const runId = await runUntilReview(requestId);
      expect(web.errors).toEqual([]);
      expect(web.gitRequests).toContain("info/refs");
      expect(web.calls).toEqual([
        { path: `/api/v1/ext/projects/${project.projectId}/tasks`, status: 200 },
      ]);
      const [workspace] = await db.select().from(workspaces).where(eq(workspaces.runId, runId));
      expect(workspace.executionHostId).toBe(executionHostId);
      if (!workspace.executionWorkspaceId) throw new Error("Expected selected native worktree");
      expect(await readFile(join(host.checkoutPath(workspace.executionWorkspaceId), host.offlineEditPath), "utf8"))
        .toBe(host.offlineEdit);

      const [binding] = await db.select().from(executionIsolationBindings)
        .where(eq(executionIsolationBindings.runId, runId));
      if (!binding.executionId) throw new Error("Expected applied isolated project owner");
      await verifyNativeRetirement(db, host, runId);
      const child = host.facadeScope(binding.executionId);
      expect(child).toMatchObject({
        executionId: expect.any(String), phase: "retired", retirementKind: "scope_empty",
      });
      expect(child?.executionId).not.toBe(binding.executionId);
    }, { projectMcp: { webOrigin: web.origin, certificate: web.certificate, gitLocator: web.gitLocator } });
  } finally {
    vi.unstubAllEnvs();
    await server?.close();
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
