import type { Page } from "@playwright/test";
import type { StartedPostgresTestDb } from "../test-support/pg-container";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { approveInstalledHost } from "./stage-d-installed-run";

export { registrationSource } from "../../scripts/test-git-source";

export async function verifyRegistration(
  page: Page,
  database: StartedPostgresTestDb,
  hostId: string,
  origin: string,
  source: { locator: string; head: string; mode: "wss" | "httpsPoll" },
  requestRecovery: () => Promise<void>,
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
    .poll(async () => {
      const registration = await read();

      // Inspection may need separate sweeps to send the command and read its result.
      if (registration.state === "inspecting") await requestRecovery();
      return registration;
    }, { timeout: 60_000, intervals: [1_000, 2_500, 5_000] })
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
