import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it, vi } from "vitest";

import {
  EXECUTION_HOST_KEY_HEADER,
  WORKLOAD_WEB_ORIGIN_HEADER,
} from "../../../runtime/execution-host-address";
import { readWssCommand, readWssReply } from "../../../runtime/execution-host-control";
import { executeWorkloadControl } from "../connector/read-dispatch";
import { bootHost, cleanupRuntimeRoot } from "./_fixtures/boot-host";

it("resolves the approved repository with workload-local Git config and stops after withdrawal", async () => {
  const root = await mkdtemp(join(tmpdir(), "maister-workload-binding-"));
  const repository = join(root, "fixture");
  execFileSync("git", ["init", "-q", "-b", "main", repository]);
  execFileSync("git", [
    "-C", repository, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
    "commit", "--allow-empty", "-qm", "initial revision",
  ]);
  const expectedCommit = execFileSync("git", ["-C", repository, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  execFileSync("git", ["-C", repository, "update-ref", "--stdin"], {
    input: Array.from(
      { length: 100 },
      (_, index) => `create refs/heads/fixture-${index} ${expectedCommit}\n`,
    ).join(""),
  });
  const locator = "git@git.example.test:example/project.git";
  await writeFile(join(root, ".gitconfig"), `[url "file://${repository}"]\n    insteadOf = ${locator}\n`);
  vi.stubEnv("HOME", root);
  vi.stubEnv("MAISTER_WORKSPACE_REPOSITORIES", JSON.stringify({ stale: repository }));
  const host = await bootHost({ runtimeRoot: root, enrolledWorkload: true });
  const socketPath = join(root, "workload.sock");
  const ipc = createServer((socket) => host.app.server.emit("connection", socket));
  await new Promise<void>((resolve, reject) => {
    ipc.once("error", reject);
    ipc.listen(socketPath, resolve);
  });
  vi.stubEnv("MAISTER_WORKLOAD_SOCKET", socketPath);
  const headers = { [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey };
  const scope = {
    projectId: "project",
    repositoryId: "project",
    revision: "1",
    digest: "a".repeat(64),
  };
  function frame() {
    return readWssCommand({
      kind: "command",
      sessionId: randomUUID(),
      generation: "1",
      correlationId: randomUUID(),
      payload: { operation: "applyProjectBinding", arguments: [binding] },
    });
  }
  const binding = {
    kind: "install",
    ...scope,
    sourceRevision: "0",
    locator,
    ref: "refs/heads/main",
  };
  const mutate = (payload: unknown, addressed = true) =>
    host.app.inject({
      method: "POST",
      url: "/_workload/project-bindings",
      headers: {
        ...(addressed ? headers : {}),
        "content-type": "application/json",
      },
      payload: JSON.stringify(payload),
    });
  const resolve = (repositoryId: string) =>
    host.app.inject({
      method: "POST",
      url: "/v1/repositories/resolve-revision",
      headers,
      payload: { repositoryId, ref: binding.ref },
    });
  try {
    expect((await resolve("stale")).statusCode).toBe(404);
    expect((await mutate(binding, false)).statusCode).toBe(403);
    expect((await mutate({ ...binding, locator: repository })).statusCode).toBe(400);
    const command = frame();
    if (command.payload.operation !== "applyProjectBinding")
      throw new Error("The decoded frame must carry a binding");
    const result = await executeWorkloadControl(
      command.payload,
      AbortSignal.timeout(2000),
      host.hostState.hostKey,
    );
    const reply = readWssReply({
      sessionId: command.sessionId,
      generation: command.generation,
      correlationId: command.correlationId,
      kind: "reply",
      payload: { operation: command.payload.operation, result },
    });
    expect(reply.payload.result).toEqual({
      status: 200,
      body: { action: "install", outcome: "applied", ...scope },
    });
    expect((await resolve(scope.repositoryId)).json()).toEqual({
      repositoryId: scope.repositoryId,
      ref: binding.ref,
      commit: expectedCommit,
    });
    const facade = await host.app.inject({
      method: "GET",
      url: `/_workload/project-facade/${scope.repositoryId}`,
      headers: { ...headers, [WORKLOAD_WEB_ORIGIN_HEADER]: "https://maister.test" },
    });
    expect(facade.statusCode).toBe(200);
    expect(facade.json()).toEqual({ state: "unready", reason: "facade_https_proof_required" });
    const refs = `/v1/repositories/${scope.repositoryId}/refs`;
    const firstPage = await host.app.inject({ method: "GET", url: refs, headers });
    const { nextCursor } = firstPage.json<{ nextCursor: string | null }>();
    if (!nextCursor) throw new Error("The approved Git source should have a second branch page");
    const newer = { ...binding, revision: "2" };
    expect((await mutate(newer)).statusCode).toBe(200);
    expect((await host.app.inject({
      method: "GET",
      url: `${refs}?cursor=${encodeURIComponent(nextCursor)}`,
      headers,
    })).statusCode).toBe(409);
    const sibling = { ...binding, projectId: "sibling", repositoryId: "sibling" };
    expect((await resolve(sibling.repositoryId)).statusCode).toBe(404);
    expect((await mutate(sibling)).statusCode).toBe(200);
    expect((await mutate({ kind: "remove", ...scope, revision: "2" })).statusCode).toBe(200);
    expect((await resolve(scope.repositoryId)).statusCode).toBe(404);
    expect((await resolve(sibling.repositoryId)).json()).toEqual({
      repositoryId: sibling.repositoryId,
      ref: sibling.ref,
      commit: expectedCommit,
    });
    expect((await mutate(binding)).statusCode).toBe(409);
  } finally {
    const closed = once(ipc, "close");
    ipc.close();
    await closed;
    await host.stop();
    vi.unstubAllEnvs();
    await cleanupRuntimeRoot(root);
  }
});
