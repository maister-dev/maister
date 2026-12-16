import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { expect, it, vi } from "vitest";

import {
  projectOperationDigest,
  projectReceiptDigest,
  projectRemoteTargetDigest,
  type ProjectFetch,
} from "../../../runtime/execution-host-project-operation";
import { HOST_STATE_FILE, openHostState } from "../host-state";
import { acquireManagedCheckout } from "../managed-project-checkout";

const binding = {
  kind: "install",
  projectId: "project-a",
  repositoryId: "project-a",
  sourceRevision: "2",
  revision: "1",
  digest: "a".repeat(64),
  locator: "https://git.example.test/team/main.git",
  ref: "refs/heads/main",
} as const;

it("IT-RPS-07 installs independent receipts on fresh and populated v27 stores without changing the binding or Run fence", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "maister-project-upgrade-"));
  try {
    const original = openHostState({ stateDir });
    const storeId = original.storeId;
    original.setFence("retained", "assignment", 7);
    original.applyProjectBinding(binding);
    original.close();
    using db = new DatabaseSync(join(stateDir, HOST_STATE_FILE));
    const inventory = () =>
      db
        .prepare(
          "SELECT name FROM sqlite_schema WHERE name IN ('managed_project_checkouts','non_run_command_receipts') ORDER BY name",
        )
        .all();
    const expected = [
      { name: "managed_project_checkouts" },
      { name: "non_run_command_receipts" },
    ];
    expect.soft(inventory()).toEqual(expected);
    db.exec(
      "DROP TABLE IF EXISTS managed_project_checkouts; DROP TABLE IF EXISTS non_run_command_receipts; PRAGMA user_version=27",
    );
    const current = openHostState({ stateDir });
    try {
      expect(current.storeId).toBe(storeId);
      expect(current.getProjectRepository("project-a")).toBe(binding.locator);
      expect(current.getFence("retained")).toMatchObject({ epoch: 7 });
      expect(inventory()).toEqual(expected);
      expect(db.prepare("PRAGMA user_version").get()).toMatchObject({
        user_version: 28,
      });
    } finally {
      current.close();
    }
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

function fetchClaim(storeId: string): ProjectFetch {
  const claim = {
    operationId: randomUUID(),
    hostId: "machine-b",
    storeId,
    projectId: binding.projectId,
    authorityDigest: "f".repeat(64),
    deadline: new Date(Date.now() + 60_000).toISOString(),
    decisionId: randomUUID(),
    action: "fetch",
    remoteId: "origin",
    branch: binding.ref,
    targetDigest: projectRemoteTargetDigest(binding.locator, binding.ref),
    expectedHead: "b".repeat(40),
    checkoutGeneration: 1,
    fence: 1,
    grantRevision: binding.revision,
    sourceRevision: binding.sourceRevision,
  } as const;
  return { ...claim, requestDigest: projectOperationDigest(claim) };
}

it("IT-EDGE-RPS-07 retains a single acceptance across workload restart, grant withdrawal, lost replies and retirement", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "maister-non-run-"));
  try {
    const host = openHostState({ stateDir });
    const claim = fetchClaim(host.storeId);
    const lookup = {
      operationId: claim.operationId,
      hostId: claim.hostId,
      storeId: claim.storeId,
      requestDigest: claim.requestDigest,
    };
    try {
      expect(() => host.projectOperations.acceptFetch(claim)).toThrow(
        /binding/,
      );
      host.applyProjectBinding(binding);
      const expired = {
        ...claim,
        deadline: new Date(Date.now() - 10_000).toISOString(),
      };
      expect(() =>
        host.projectOperations.acceptFetch({
          ...expired,
          requestDigest: projectOperationDigest(expired),
        }),
      ).toThrow(/expired/);
      expect(host.projectOperations.acceptFetch(claim).kind).toBe("execute");
      const newer = { ...claim, operationId: randomUUID(), fence: 2 };
      expect(() =>
        host.projectOperations.acceptFetch({
          ...newer,
          requestDigest: projectOperationDigest(newer),
        }),
      ).toThrow(/conflict/);
      expect(host.projectOperations.requireWriter(claim).locator).toBe(
        binding.locator,
      );
      expect(host.getReceipt(claim.operationId)).toBeNull();
      expect(host.projectOperations.acceptFetch(claim)).toMatchObject({
        kind: "replay",
        receipt: { ...lookup, phase: "accepted" },
      });
      expect(() =>
        host.projectOperations.acceptFetch({ ...claim, checkoutGeneration: 2 }),
      ).toThrow(/digest/);
      const other = { ...claim, projectId: "other" };
      expect(() =>
        host.projectOperations.acceptFetch({
          ...other,
          requestDigest: projectOperationDigest(other),
        }),
      ).toThrow(/conflict/);
      expect(() =>
        host.projectOperations.lookup({ ...lookup, storeId: randomUUID() }),
      ).toThrow(/store/);
      expect(() =>
        host.projectOperations.lookup({
          ...lookup,
          requestDigest: "e".repeat(64),
        }),
      ).toThrow(/conflict/);
    } finally {
      host.close();
    }
    const resumed = openHostState({ stateDir });
    try {
      expect(resumed.projectOperations.acceptFetch(claim).kind).toBe("replay");
      const result = {
        objectId: randomUUID(),
        sha256: "a".repeat(64),
        byteLength: 42,
      };
      const receipt = resumed.projectOperations.complete(lookup, result);
      expect(receipt).toEqual({ ...lookup, phase: "completed", result });
      expect(() =>
        resumed.projectOperations.complete(lookup, {
          ...result,
          byteLength: 43,
        }),
      ).toThrow(/conflict/);
      resumed.applyProjectBinding({
        kind: "remove",
        projectId: binding.projectId,
        repositoryId: binding.repositoryId,
        revision: "2",
        digest: "b".repeat(64),
      });
      expect(() =>
        resumed.projectOperations.acceptFetch(fetchClaim(resumed.storeId)),
      ).toThrow(/binding/);
      expect(resumed.projectOperations.lookup(lookup)).toEqual(receipt);
      expect(() =>
        resumed.projectOperations.retire({
          ...lookup,
          appliedDigest: "c".repeat(64),
        }),
      ).toThrow(/acknowledgement/);
      const ack = { ...lookup, appliedDigest: projectReceiptDigest(receipt) };
      expect(resumed.projectOperations.retire(ack)).toEqual({
        ...lookup,
        phase: "retired",
      });
      expect(resumed.projectOperations.retire(ack)).toEqual({
        ...lookup,
        phase: "retired",
      });
      expect(resumed.projectOperations.acceptFetch(claim)).toEqual({
        kind: "replay",
        receipt: { ...lookup, phase: "retired" },
      });
    } finally {
      resumed.close();
    }
    const replaced = openHostState({ inMemory: true });
    try {
      expect(() => replaced.projectOperations.acceptFetch(claim)).toThrow(
        /store/,
      );
    } finally {
      replaced.close();
    }
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

it("IT-RPS-07 acquires a pinned checkout exactly once from a TLS Git server and refuses changed destinations", async () => {
  const root = await mkdtemp(join(tmpdir(), "maister-acquire-"));
  const key = join(root, "tls.key");
  const cert = join(root, "tls.crt");
  const git = (...args: string[]): string =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const host = openHostState({ stateDir: join(root, "host") });
  const repo = join(root, "source.git");
  git("init", "-q", "-b", "main", repo);
  await writeFile(join(repo, "manifest"), "verified");
  git("-C", repo, "add", "manifest");
  git(
    "-C",
    repo,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=test@example.test",
    "commit",
    "-qm",
    "fixture",
  );
  const expectedHead = git("-C", repo, "rev-parse", "HEAD");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-keyout",
      key,
      "-out",
      cert,
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
    ],
    { stdio: "ignore" },
  );
  let posts = 0;
  let fetches = 0;
  const server = createServer(
    { key: await readFile(key), cert: await readFile(cert) },
    async (req, res) => {
      const url = new URL(req.url ?? "/", "https://127.0.0.1");
      if (req.method === "POST") posts++;
      if (url.pathname.endsWith("/info/refs")) fetches++;
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const response = execFileSync("git", ["http-backend"], {
        input: Buffer.concat(chunks),
        env: {
          ...process.env,
          GIT_HTTP_EXPORT_ALL: "1",
          GIT_PROJECT_ROOT: root,
          PATH_INFO: url.pathname,
          REQUEST_METHOD: req.method,
          QUERY_STRING: url.search.slice(1),
          CONTENT_TYPE: req.headers["content-type"],
          CONTENT_LENGTH: req.headers["content-length"],
        },
      });
      const end = response.indexOf("\r\n\r\n");
      for (const line of response.subarray(0, end).toString().split("\r\n")) {
        const i = line.indexOf(":");
        res.setHeader(line.slice(0, i), line.slice(i + 1).trim());
      }
      res.end(response.subarray(end + 4));
    },
  );
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Expected local TLS listener");
    const locator = "https://127.0.0.1:" + address.port + "/source.git";
    vi.stubEnv("HOME", root);
    git("config", "--file", join(root, ".gitconfig"), "http.sslCAInfo", cert);
    host.applyProjectBinding({ ...binding, locator });
    const input = {
      ...fetchClaim(host.storeId),
      expectedHead,
      targetDigest: projectRemoteTargetDigest(locator, binding.ref),
    };
    const claim = { ...input, requestDigest: projectOperationDigest(input) };
    const reply = await acquireManagedCheckout(host, claim);
    expect(reply.phase).toBe("completed");
    expect(fetches).toBe(1);
    expect(posts).toBeGreaterThan(0);
    const roundTrips = posts;
    expect(await acquireManagedCheckout(host, claim)).toEqual(reply);
    expect(fetches).toBe(1);
    expect(posts).toBe(roundTrips);
    using db = new DatabaseSync(join(root, "host", HOST_STATE_FILE));
    const path = db
      .prepare("SELECT real_path FROM managed_project_checkouts")
      .get()?.real_path;
    if (typeof path !== "string") throw new Error("Missing checkout");
    expect(await readFile(join(path, "manifest"), "utf8")).toBe("verified");
    expect(git("-C", path, "rev-parse", "HEAD")).toBe(expectedHead);
    git(
      "config",
      "--file",
      join(root, ".gitconfig"),
      "url.file:///unapproved/.insteadOf",
      locator,
    );
    const next = { ...claim, operationId: randomUUID(), fence: 2 };
    const changed = await acquireManagedCheckout(host, {
      ...next,
      requestDigest: projectOperationDigest(next),
    });
    expect(changed).toMatchObject({
      phase: "rejected",
      error: { reason: "source_locator_unapproved" },
    });
    expect(fetches).toBe(1);
    expect(posts).toBe(roundTrips);
  } finally {
    vi.unstubAllEnvs();
    server.close();
    host.close();
    await rm(root, { recursive: true, force: true });
  }
});
