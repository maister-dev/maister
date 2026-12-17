import type { Page } from "@playwright/test";
import type { StartedPostgresTestDb } from "../test-support/pg-container";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:https";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { approveInstalledHost } from "./stage-d-installed-run";

/** The installed supervisor fetches a fresh disposable repository via TLS. */
export async function registrationSource(
  root: string,
  repo: string,
  home: string,
  cert: string,
  key: string,
  mode: "wss" | "httpsPoll",
) {
  const remote = `registration-${mode}.git`;
  execFileSync("git", ["clone", "--bare", "--quiet", repo, join(root, remote)]);
  const head = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  const server = createServer(
    { cert: await readFile(cert), key: await readFile(key) },
    async (req, res) => {
      const url = new URL(req.url ?? "/", "https://127.0.0.1");
      if (!(
        (req.method === "GET" &&
          url.pathname === `/${remote}/info/refs` &&
          url.search === "?service=git-upload-pack") ||
        (req.method === "POST" && url.pathname === `/${remote}/git-upload-pack`)
      )) {
        res.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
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
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const locator = "https://127.0.0.1:" + address.port + "/" + remote;
  execFileSync("git", [
    "config",
    "--file",
    join(home, ".gitconfig"),
    "http." + locator + ".sslCAInfo",
    cert,
  ]);
  return { locator, head, server, mode };
}

export async function verifyRegistration(
  page: Page,
  database: StartedPostgresTestDb,
  hostId: string,
  origin: string,
  source: { locator: string; head: string; mode: "wss" | "httpsPoll" },
) {
  const headers = { origin };
  const base = "/api/projects/registrations";
  const created = await page.request.post(base, {
    headers,
    data: { locator: source.locator, hostId, idempotencyKey: randomUUID() },
  });
  assert.equal(created.status(), 202, await created.text());
  const { intentId } = await created.json();
  const read = async () => {
    const response = await page.request.get(base + "/" + intentId);
    assert.equal(response.status(), 200, await response.text());
    return response.json();
  };
  await expect
    .poll(read, { timeout: 60000 })
    .toMatchObject({ state: "reviewed", hostId, consentRequired: false });
  const { previewRevision, preview } = await read();
  assert.equal(preview.commit, source.head);
  const data = {
    mode: "remote",
    intentId,
    previewRevision,
    previewDigest: preview.previewDigest,
    name: `Remote Qualification ${source.mode.toLowerCase()}`,
    slug: `remote-qualification-${source.mode.toLowerCase()}`,
    taskKey: source.mode === "wss" ? "RQ" : "RH",
    manifestDecision: "defaults",
  };
  const confirm = () => page.request.post("/api/projects", { headers, data });
  const result = await confirm();
  assert.equal(result.status(), 201, await result.text());
  const { projectId, binding } = await result.json();
  assert(projectId);
  assert.equal(binding, "pending");
  await approveInstalledHost(page, projectId, hostId, origin, data.slug);
  await expect
    .poll(async () => (await confirm()).json(), { timeout: 60000 })
    .toEqual({ projectId, binding: "applied" });
  const { rows } = await database.pool.query(
    `SELECT p.source_kind, p.repo_path, g.host_id FROM projects p JOIN execution_host_project_grants g ON g.project_id=p.id
 WHERE p.id=$1 AND g.binding_ack_action='install' AND g.revoked_at IS NULL AND g.applied_at IS NOT NULL`,
    [projectId],
  );
  assert.deepEqual(rows, [
    { source_kind: "remote", repo_path: null, host_id: hostId },
  ]);
  return {
    projectId,
    hostId,
    mode: source.mode,
    commit: source.head,
    binding: "applied",
  };
}
