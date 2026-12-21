import type { Page } from "@playwright/test";
import type { InstalledRunFixture } from "./stage-d-installed-run";
import type { StartedPostgresTestDb } from "../test-support/pg-container";

import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect } from "@playwright/test";
import { sql } from "drizzle-orm";
import sharp from "sharp";

import { reservedHostOccupancy } from "@/lib/execution-host/host-capacity-evidence";
import { DELIVERING_IN_FLIGHT_GRACE_MS } from "@/lib/execution-host/types";
import { SCRATCH_INPUT_PUBLICATION_LEASE_MS } from "@/lib/scratch-runs/input-publication";

import { readLaunchResult } from "../e2e/_seed/launch-stream";
import { WORKER_ADMIN } from "../test-support/durable-workers-seed";

type Peer = Readonly<{
  hostId: string;
  storeId: string;
  bootId: string;
  imageBarrier: string;
  mode: "wss" | "httpsPoll";
}>;

const prompt = "Stage D qualification: verify Scratch resources";
const fileName = "fixture-data.bin";
const repositoryFile = "stage-d-proof.txt";

function digest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function occupancy(database: StartedPostgresTestDb, hostId: string): Promise<number> {
  const { rows: [row] } = await database.db.execute<{ slots: number }>(
    sql`SELECT ${reservedHostOccupancy(hostId)}::int AS slots`,
  );

  return row.slots;
}

async function stopAndVerify(
  database: StartedPostgresTestDb,
  page: Page,
  origin: string,
  runId: string,
  hostId: string,
  expectedTurns: number,
  requestRecovery: () => Promise<void>,
): Promise<void> {
  const stopped = await page.request.post(`/api/scratch-runs/${runId}/stop`, { headers: { origin } });
  const body = await stopped.text();
  const pending = stopped.status() === 503;

  if (pending) {
    // The Stop is durable even when the request cannot yet prove host
    // quiescence. Require the specific pending response and its persisted intent.
    assert.equal(JSON.parse(body).details?.reason, "addressed_stop_pending", body);
    const { rows: [assignment] } = await database.pool.query<{ requested: boolean }>(
      `SELECT addressed_stop_requested_at IS NOT NULL AS requested
       FROM execution_assignments WHERE run_id=$1 AND execution_host_id=$2`,
      [runId, hostId],
    );
    assert.equal(assignment?.requested, true, `Scratch Stop was not retained for ${runId}`);
  } else {
    assert.equal(stopped.status(), 200, body);
  }
  // Sweeping cannot reconcile a recent command or reclaim a live input lease early.
  const assertionWindow = 30_000;
  const recoveryWindow = Math.max(DELIVERING_IN_FLIGHT_GRACE_MS, SCRATCH_INPUT_PUBLICATION_LEASE_MS);
  const timeout = pending ? recoveryWindow + assertionWindow : assertionWindow;

  try {
    await expect.poll(async () => {
      if (pending) await requestRecovery();
      const { rows } = await database.pool.query<{ state: string; users: number; replies: number }>(
        `SELECT a.state,
           count(m.id) FILTER (WHERE m.role='user')::int AS users,
           count(m.id) FILTER (WHERE m.role='assistant')::int AS replies
         FROM execution_assignments a LEFT JOIN run_messages m ON m.run_id=a.run_id
         WHERE a.run_id=$1 AND a.execution_host_id=$2 GROUP BY a.id`, [runId, hostId],
      );

      return { rows, slots: await occupancy(database, hostId) };
    }, { timeout, intervals: [1_000, 2_500, 5_000] }).toEqual({
      rows: [{ state: "released", users: expectedTurns, replies: expectedTurns }], slots: 0,
    });
  } catch (error) {
    const [{ rows: commands }, { rows: turnCaptures }, { rows: workspaceLeases }] = await Promise.all([
      database.pool.query<{ kind: string; state: string; transport_state: string; reason: string | null }>(
        `SELECT kind, state, transport_state, last_error->>'reason' AS reason FROM execution_commands
         WHERE run_id=$1 ORDER BY created_at, id`, [runId],
      ),
      database.pool.query<{ state: string; lease_active: boolean }>(
        `SELECT state, lease_expires_at > clock_timestamp() AS lease_active
         FROM scratch_turn_input_captures WHERE run_id=$1`, [runId],
      ),
      database.pool.query<{ lease_active: boolean }>(
        `SELECT l.expires_at > clock_timestamp() AS lease_active FROM workspace_input_publication_leases l
         JOIN workspaces w ON w.id=l.workspace_id WHERE w.run_id=$1`, [runId],
      ),
    ]);
    const state = JSON.stringify({ commands, turnCaptures, workspaceLeases });
    throw new Error(`Scratch Stop did not settle for ${runId} on ${hostId} after HTTP ${stopped.status()}. ${state}`, { cause: error });
  }
}

async function checkImageAndQueue(
  database: StartedPostgresTestDb,
  page: Page,
  origin: string,
  runId: string,
  imageBarrier: string,
): Promise<void> {
  const headers = { origin };
  const endpoint = `/api/scratch-runs/${runId}/messages`;
  const png = await sharp(randomBytes(32 * 32 * 3), {
    raw: { width: 32, height: 32, channels: 3 },
  }).png().toBuffer();
  const form = new FormData();

  form.append("payload", JSON.stringify({ requestId: randomUUID(), content: "", attachments: [] }));
  form.append("files", new File([new Uint8Array(png)], "screenshot.png", { type: "image/png" }));
  const queueWhileBusy = async (): Promise<void> => {
    try {
      await expect.poll(async () => {
        const { rows: [row] } = await database.pool.query<{ dialog_status: string }>(
          "SELECT dialog_status FROM scratch_runs WHERE run_id=$1", [runId],
        );

        return row.dialog_status;
      }, { timeout: 30_000 }).toBe("Running");
      const queued = await page.request.post(endpoint, {
        headers, data: { requestId: randomUUID(), content: "Reply after the image.", attachments: [] },
      });

      assert.equal(queued.status(), 202);
      assert.equal((await queued.json()).delivery, "queued");
    } finally {
      await writeFile(imageBarrier, "release");
    }
  };
  const [sent] = await Promise.all([
    page.request.post(endpoint, { headers, multipart: form, timeout: 60_000 }),
    queueWhileBusy(),
  ]);

  assert.equal(sent.status(), 202);
  await expect.poll(async () => {
    const { rows } = await database.pool.query<{ reply: string }>(
      `SELECT m.content AS reply FROM run_messages m JOIN scratch_runs s ON s.run_id=m.run_id
       WHERE m.run_id=$1 AND s.dialog_status='WaitingForUser' AND m.role='assistant'
       ORDER BY m.sequence OFFSET 2`, [runId],
    );

    return rows;
  }, { timeout: 60_000 }).toEqual([{ reply: `Scratch resources ${digest(png)}` }, { reply: "MAISTER_RUNNER_READY" }]);
}

async function checkScratchPeer(
  database: StartedPostgresTestDb,
  page: Page,
  member: Page,
  origin: string,
  fixture: InstalledRunFixture["fixture"],
  host: Peer,
  requestRecovery: () => Promise<void>,
) {
  const { projectId, runnerId } = fixture;
  const { pool } = database;
  const { request } = page;
  const headers = { origin };
  const size = (host.mode === "wss" ? 9 : 25) * 1024 * 1024;
  const bytes = randomBytes(size);
  const source = await readFile(join(fixture.repo, repositoryFile));
  const requestId = randomUUID();
  const form = new FormData();

  form.append("payload", JSON.stringify({
    projectId, runnerId, requestId, baseBranch: "main", prompt, visibility: "private",
    placement: { kind: "pinned", executionHostId: host.hostId },
    attachments: [
      { kind: "file_path", value: repositoryFile },
      { kind: "text_note", value: "Review both resources in order." },
      { kind: "issue_url", value: "https://example.test/issue/1" },
    ],
  }));
  form.append("files", new File([new Uint8Array(bytes)], fileName, { type: "application/octet-stream" }));
  const launch = await request.post("/api/scratch-runs", { headers, multipart: form, timeout: 90_000 });

  assert.equal(launch.status(), 200, `Scratch launch refused on ${host.mode} (HTTP ${launch.status()})`);
  const { runId } = await readLaunchResult(launch);
  const waitForReply = async (expected: string): Promise<void> => {
    await expect.poll(async () => {
      const { rows: [state] } = await pool.query<{ status: string; replies: number }>(
        `SELECT s.dialog_status AS status, count(m.id)::int AS replies
         FROM scratch_runs s LEFT JOIN run_messages m ON m.run_id=s.run_id
           AND m.role='assistant' AND m.content=$2
         WHERE s.run_id=$1 GROUP BY s.dialog_status`, [runId, expected]);

      return state;
    }, { timeout: 90_000, message: `Waiting for ordered Scratch inputs on ${host.mode}` })
      .toEqual({ status: "WaitingForUser", replies: 1 });
  };

  await waitForReply(`Scratch resources ${digest(source)} ${digest(bytes)}`);
  const { rows: [proof] } = await pool.query<{
    attachment_id: string; assignment_id: string; epoch: number; workspace_generation: number;
  }>(
    `SELECT file.id AS attachment_id, a.id AS assignment_id, a.epoch, w.workspace_generation
     FROM runs r JOIN execution_assignments a ON a.id=r.execution_assignment_id AND a.run_id=r.id
     JOIN workspaces w ON w.run_id=r.id AND w.execution_host_id=a.execution_host_id
     JOIN execution_host_delivery d ON d.host_id=a.execution_host_id AND d.closed_at IS NULL
     JOIN scratch_attachments file ON file.run_id=r.id AND file.file_name=$5
     JOIN execution_runtime_objects o ON o.id=file.runtime_object_id AND o.run_id=r.id
     WHERE r.id=$1 AND a.execution_host_id=$2 AND a.state='active' AND d.mode=$3 AND d.boot_id=$4
       AND w.ownership_kind='host_owned' AND w.worktree_path IS NULL AND w.workspace_generation>0
       AND o.execution_assignment_id=a.id AND o.assignment_epoch=a.epoch AND o.state='available'
       AND file.storage_path IS NULL AND file.ordinal=3 AND o.sha256=$6
       AND NOT EXISTS(SELECT 1 FROM scratch_turn_input_bytes WHERE run_id=r.id)`,
    [runId, host.hostId, host.mode, host.bootId, fileName, digest(bytes)],
  );

  assert(proof, "Missing Scratch host, workspace, upload or staging proof");
  // Setup assets have their own upload commands. Count every attempt for
  // this unique payload, including a duplicate bound to a different object.
  const { rows: uploads } = await pool.query<{ state: string; attempts: number; bound: boolean }>(
    `SELECT c.state, c.attempts, c.target_session_id=file.runtime_object_id AS bound
     FROM execution_commands c JOIN scratch_attachments file ON file.run_id=c.run_id AND file.id=$2
     WHERE c.run_id=$1 AND c.kind='runtime_object.upload' AND c.payload->>'sha256'=$3`,
    [runId, proof.attachment_id, digest(bytes)],
  );

  assert.equal(uploads.length, 1, "A retry must retain the original upload command");
  assert(uploads[0].bound, "Upload must target the committed Scratch object");
  assert.equal(uploads[0].state, "succeeded");
  if (host.mode === "wss") assert(uploads[0].attempts > 1, "The interrupted upload did not retry");
  assert.equal(await occupancy(database, host.hostId), 1);
  const download = `/api/scratch-runs/${runId}/attachments/${proof.attachment_id}/preview?view=original`;
  const original = await request.get(download);

  assert.equal(original.status(), 200);
  assert((await original.body()).equals(bytes), "Retained Scratch bytes changed");

  assert.equal((await member.request.get(download)).status(), 404);
  const shared = await request.patch(`/api/scratch-runs/${runId}/visibility`, {
    headers, data: { visibility: "project" },
  });

  assert.equal(shared.status(), 200);
  const projectRead = await member.request.get(download);

  assert.equal(projectRead.status(), 200);
  assert((await projectRead.body()).equals(bytes), "Project reader received different Scratch bytes");

  const data = { content: prompt, requestId: randomUUID(), attachments: [{ kind: "file_path", value: repositoryFile }] };

  for (let attempt = 0; attempt < 2; attempt++) {
    const sent = await request.post(`/api/scratch-runs/${runId}/messages`, { headers, data });

    assert.equal(sent.status(), 202);
  }
  await waitForReply(`Scratch resources ${digest(source)}`);
  const revoked = await request.patch(`/api/scratch-runs/${runId}/visibility`, {
    headers, data: { visibility: "private" },
  });

  assert.equal(revoked.status(), 200);
  assert.equal((await member.request.get(download)).status(), 404);
  await checkImageAndQueue(database, page, origin, runId, host.imageBarrier);
  await stopAndVerify(database, page, origin, runId, host.hostId, 4, requestRecovery);

  const { hostId, bootId, storeId, mode } = host;

  return {
    hostId, bootId, storeId, mode, runId, epoch: proof.epoch, workspaceGeneration: proof.workspace_generation,
    size, uploadAttempts: uploads[0].attempts, orderedChildRead: true, originalMatches: true, privateDenied: true, projectReadMatches: true,
    revokedReadDenied: true, followUpReplayedOnce: true, imageAndQueueOrdered: true, released: true,
  };
}

/** Race two allocations for two one-slot hosts, keeping both debits until the first reply on each. */
async function checkScratchPlacement(
  database: StartedPostgresTestDb,
  page: Page,
  origin: string,
  fixture: InstalledRunFixture["fixture"],
  hosts: readonly Peer[],
  requestRecovery: () => Promise<void>,
) {
  const headers = { origin };
  const launch = async (input: { prompt: string; placement?: { kind: "anyEligible" } }) => {
    const form = new FormData();

    form.append("payload", JSON.stringify({
      projectId: fixture.projectId, runnerId: fixture.runnerId, requestId: randomUUID(),
      baseBranch: "main", visibility: "private", attachments: [], ...input,
    }));
    const response = await page.request.post("/api/scratch-runs", { headers, multipart: form, timeout: 90_000 });

    assert.equal(response.status(), 200);
    const { runId } = await readLaunchResult(response);

    return runId;
  };
  const [auto, inherited] = await Promise.all([
    launch({ prompt: "Reply to this text-only launch.", placement: { kind: "anyEligible" } }),
    launch({ prompt: "" }),
  ]);
  const ready = async (runId: string, turns: number): Promise<string> => {
    const state = async () => {
      const { rows: [row] } = await database.pool.query<{
        host: string; status: string; replies: number; prompts: number;
      }>(
        `SELECT a.execution_host_id AS host, s.dialog_status AS status,
           (SELECT count(*)::int FROM run_messages WHERE run_id=s.run_id AND role='assistant') AS replies,
           (SELECT count(*)::int FROM execution_commands WHERE run_id=s.run_id AND kind='session.prompt') AS prompts
         FROM scratch_runs s JOIN execution_assignments a ON a.run_id=s.run_id AND a.state='active'
         WHERE s.run_id=$1`, [runId],
      );

      return row;
    };

    await expect.poll(state, { timeout: 60_000 }).toMatchObject({
      status: "WaitingForUser", replies: turns, prompts: turns,
    });

    return (await state()).host;
  };

  const [autoHost, inheritedHost] = await Promise.all([ready(auto, 1), ready(inherited, 0)]);

  assert.deepEqual([autoHost, inheritedHost].sort(), hosts.map((host) => host.hostId).sort());
  const firstMessage = await page.request.post(`/api/scratch-runs/${inherited}/messages`, {
    headers, data: { requestId: randomUUID(), content: "This is the first message.", attachments: [] },
  });

  assert.equal(firstMessage.status(), 202);
  assert.equal(await ready(inherited, 1), inheritedHost);
  await Promise.all([
    stopAndVerify(database, page, origin, auto, autoHost, 1, requestRecovery),
    stopAndVerify(database, page, origin, inherited, inheritedHost, 1, requestRecovery),
  ]);

  return { auto, autoHost, inherited, inheritedHost, idleFirstMessage: true, released: true };
}

/** Exercise two separate installed workloads through real Scratch HTTP requests. */
export async function qualifyInstalledScratch(
  database: StartedPostgresTestDb,
  page: Page,
  member: Page,
  origin: string,
  fixture: InstalledRunFixture["fixture"],
  hosts: readonly Peer[],
  requestRecovery: () => Promise<void>,
) {
  await database.pool.query(
    `INSERT INTO project_members(id,project_id,user_id,role)
     SELECT $1,$2,id,'owner' FROM users WHERE email=$3`,
    [randomUUID(), fixture.projectId, WORKER_ADMIN.email],
  );
  for (const { hostId } of hosts) {
    await expect.poll(async () => {
      const options = await page.request.get("/api/scratch-runs/launch-options", {
        params: { projectId: fixture.projectId, executionHostId: hostId },
      });

      if (options.status() !== 200) return options.status();
      const { runners }: { runners: { id: string; ready: boolean }[] } = await options.json();

      return runners.some((runner) => runner.id === fixture.runnerId && runner.ready);
    }, { timeout: 30_000 }).toBe(true);
  }

  const pinned = await Promise.all(hosts.map((host) => checkScratchPeer(database, page, member, origin, fixture, host, requestRecovery)));
  const placement = await checkScratchPlacement(database, page, origin, fixture, hosts, requestRecovery);

  return { pinned, placement };
}
