// M34 (ADR-089) — inbound webhook trigger route: `agents:trigger` scope, the
// 32 KB payload bound, X-Maister-Trigger-Event-Id validation, launch + the
// partial-unique dedup. Mirrors the ext-route + triggers harnesses.

import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { NextRequest } from "next/server";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { POST as memoryCommand } from "@/app/api/v1/ext/agent/memory/commands/route";
import { issueAgentRunToken } from "@/lib/agents/tokens";
import { issueToken } from "@/lib/tokens/issue";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let testDatabase: StartedPostgresTestDb;
let pool: Pool;
let db: NodePgDatabase;

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));

let EVENT: typeof import("@/app/api/agents/[agentId]/event/route").POST;

const SLUG = "ext-webhook";
const AGENT_ID = "test-pkg:notifier";

const fx = { projectId: "", triggerToken: "", noScopeToken: "" };

function request(opts: {
  token: string;
  body?: unknown;
  rawBody?: string;
  eventId?: string;
}): NextRequest {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    authorization: `Bearer ${opts.token}`,
  };

  if (opts.eventId !== undefined) {
    headers["x-maister-trigger-event-id"] = opts.eventId;
  }

  const body =
    opts.rawBody !== undefined
      ? opts.rawBody
      : opts.body !== undefined
        ? JSON.stringify(opts.body)
        : undefined;

  return new NextRequest("http://localhost/api/agents/x/event", {
    method: "POST",
    ...(body === undefined ? {} : { body }),
    headers,
  });
}

function routeParams(agentId: string) {
  return { params: Promise.resolve({ agentId }) };
}

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "ext_webhook_test",
  });
  pool = testDatabase.pool;
  db = testDatabase.db;
  // ADR-166: every launch places the run on the local execution host.
  await fakeExecutionHosts(db);

  fx.projectId = randomUUID();

  // Effective chain: an installed package revision whose dir carries the
  // agent's .md, an Enabled/trusted pinned project flow, a ready default runner.
  const agentsRoot = await mkdtemp(path.join(os.tmpdir(), "maister-webhook-"));

  await mkdir(path.join(agentsRoot, "maister-agents"), { recursive: true });
  await writeFile(
    path.join(agentsRoot, "maister-agents", "notifier.md"),
    `---
name: notifier
description: d
workspace: none
mode: session
triggers:
  - webhook
risk_tier: read_only
---
Do the thing.
`,
    "utf8",
  );

  await pool.query(
    `INSERT INTO "projects" ("id", "slug", "name", "repo_path", "main_branch", "branch_prefix", "maister_yaml_path", "task_key")
     VALUES ($1, $2, 'P', $3, 'main', 'maister/', '/tmp/maister.yaml', 'WHK')`,
    [fx.projectId, SLUG, `/repos/${fx.projectId}`],
  );

  const revisionId = randomUUID();

  await pool.query(
    `INSERT INTO "flow_revisions"
       ("id", "flow_ref_id", "source", "version_label", "resolved_revision",
        "manifest_digest", "manifest", "schema_version", "installed_path", "package_status")
     VALUES ($1, 'test-pkg', 'github.com/acme/test-pkg', 'v1.0.0', 'rev-1',
             'digest', '{}'::jsonb, 1, $2, 'Installed')`,
    [revisionId, agentsRoot],
  );
  await pool.query(
    `INSERT INTO "flows"
       ("id", "project_id", "flow_ref_id", "source", "version", "installed_path",
        "manifest", "schema_version", "enabled_revision_id", "enablement_state",
        "trust_status", "version_binding")
     VALUES ($1, $2, 'test-pkg', 'github.com/acme/test-pkg', 'v1.0.0', $3,
             '{}'::jsonb, 1, $4, 'Enabled', 'trusted', 'pinned')`,
    [randomUUID(), fx.projectId, agentsRoot, revisionId],
  );

  // (ADR-106) The package-anchored chain the webhook launch resolves through:
  // an attached, trusted, Installed package_install at agentsRoot.
  const packageInstallId = randomUUID();

  await pool.query(
    `INSERT INTO "package_installs"
       ("id", "source_url", "name", "version_label", "resolved_revision",
        "manifest", "manifest_digest", "installed_path", "package_status", "trust_status")
     VALUES ($1, 'github.com/acme/test-pkg', 'test-pkg', 'v1.0.0', 'rev-pkg-1',
             '{}'::jsonb, 'digest', $2, 'Installed', 'trusted')`,
    [packageInstallId, agentsRoot],
  );
  await pool.query(
    `INSERT INTO "project_package_attachments"
       ("id", "project_id", "package_install_id", "package_name")
     VALUES ($1, $2, $3, 'test-pkg')`,
    [randomUUID(), fx.projectId, packageInstallId],
  );
  await pool.query(
    `INSERT INTO "platform_acp_runners" ("id", "adapter", "capability_agent", "model", "provider", "readiness_status")
     VALUES ('whk-runner', 'claude', 'claude', 'claude-sonnet-4-6', '{"kind":"anthropic"}'::jsonb, 'Ready')`,
  );
  await pool.query(
    `INSERT INTO "platform_runtime_settings" ("id", "default_runner_id")
     VALUES ('singleton', 'whk-runner')
     ON CONFLICT (id) DO UPDATE SET "default_runner_id" = 'whk-runner'`,
  );
  await pool.query(
    `INSERT INTO "agents" ("id", "package_name", "version_label", "origin", "name", "description", "workspace", "mode", "triggers", "risk_tier", "source_path")
     VALUES ($1, 'test-pkg', 'v1.0.0', 'git', 'notifier', 'd', 'none', 'session', '["webhook"]'::jsonb, 'read_only', $2)`,
    [AGENT_ID, path.join(agentsRoot, "maister-agents", "notifier.md")],
  );
  await pool.query(
    `INSERT INTO "agent_project_links" ("id", "agent_id", "project_id", "memory_enabled") VALUES ($1, $2, $3, true)`,
    [randomUUID(), AGENT_ID, fx.projectId],
  );
  await pool.query("INSERT INTO agent_memory_cutover(generation) VALUES(1)");

  const triggerToken = await issueToken(
    {
      projectId: fx.projectId,
      name: "wh",
      tokenKind: "project",
      scopes: ["agents:trigger"],
    },
    db,
  );

  fx.triggerToken = triggerToken.secret;

  const noScope = await issueToken(
    {
      projectId: fx.projectId,
      name: "noscope",
      tokenKind: "project",
      scopes: ["tasks:read"],
    },
    db,
  );

  fx.noScopeToken = noScope.secret;

  EVENT = (await import("@/app/api/agents/[agentId]/event/route")).POST;
}, 180_000);

async function waitForWebhookRunsToSettle(): Promise<void> {
  // The HTTP acknowledgement precedes asynchronous host event ingestion.
  await vi.waitFor(
    async () => {
      const { rows } = await pool.query<{ id: string }>(`SELECT id FROM runs r
      WHERE r.trigger_source='webhook' AND (r.status IN ('Pending','Running') OR NOT EXISTS (
        SELECT 1 FROM execution_commands c WHERE c.run_id=r.id AND c.kind='session.prompt'
          AND c.terminal_evidence_sha256 IS NOT NULL))`);

      expect(rows).toEqual([]);
    },
    { timeout: 15_000 },
  );
}

afterAll(async () => {
  try {
    if (pool) await waitForWebhookRunsToSettle();
  } finally {
    await testDatabase?.stop();
  }
});

describe("POST /api/agents/[agentId]/event — webhook trigger", () => {
  it("IT-EXSG-01 discovers only a declared project source and recovers its original Run", async () => {
    const { GET } = await import("@/app/api/v1/ext/agent-event-sources/route");
    const discover = (token: string, variant: string, projectId?: string) =>
      GET(
        new NextRequest(
          "http://localhost/api/v1/ext/agent-event-sources?" +
            new URLSearchParams({
              agentId: AGENT_ID,
              variant,
              ...(projectId ? { projectId } : {}),
            }),
          { headers: { authorization: `Bearer ${token}` } },
        ),
      );
    const variant = "legacy_project_webhook";

    expect(
      await (await discover(fx.triggerToken, variant, fx.projectId)).json(),
    ).toMatchObject({
      sources: [
        { sourceId: expect.any(String), inputSchema: { type: "object" } },
      ],
    });
    expect(
      (await discover(fx.noScopeToken, variant, fx.projectId)).status,
    ).toBe(403);
    expect(
      (await discover(fx.triggerToken, "project_assignment", fx.projectId))
        .status,
    ).toBe(403);
    expect((await discover(fx.triggerToken, "company_assignment")).status).toBe(
      403,
    );
    expect(
      (await discover(fx.triggerToken, variant, randomUUID())).status,
    ).toBe(404);
    expect((await discover(fx.triggerToken, variant)).status).toBe(400);
    expect((await discover(fx.triggerToken, "invalid")).status).toBe(400);
    const submit = () =>
      EVENT(
        request({ token: fx.triggerToken, body: {}, eventId: "9100" }),
        routeParams(AGENT_ID),
      );

    expect((await submit()).status).toBe(202);
    const duplicate = await submit();

    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toMatchObject({
      outcome: "duplicate",
      runId: expect.any(String),
    });
  });

  it("rejects a token without the agents:trigger scope (403)", async () => {
    const res = await EVENT(
      request({ token: fx.noScopeToken, body: {} }),
      routeParams(AGENT_ID),
    );

    expect(res.status).toBe(403);
  });

  it("refuses a project token on company specialist intake before accepting a caller identity", async () => {
    const incoming = request({ token: fx.triggerToken, body: {} });

    incoming.headers.set("x-maister-owner-kind", "company");
    const response = await EVENT(incoming, routeParams(AGENT_ID));

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      code: "UNAUTHORIZED",
      details: { reason: "personal_assignment_token_required" },
    });
  });

  it("refuses an unknown owner negotiation instead of launching legacy project work", async () => {
    const incoming = request({ token: fx.triggerToken, body: {} });

    incoming.headers.set("x-maister-owner-kind", "unknown-owner");
    expect((await EVENT(incoming, routeParams(AGENT_ID))).status).toBe(422);
  });

  it("rejects an oversized payload (413)", async () => {
    const big = JSON.stringify({ blob: "x".repeat(33 * 1024) });
    const res = await EVENT(
      request({ token: fx.triggerToken, rawBody: big }),
      routeParams(AGENT_ID),
    );

    expect(res.status).toBe(413);
  });

  it("rejects a non-object JSON payload (422)", async () => {
    const res = await EVENT(
      request({ token: fx.triggerToken, rawBody: "[1,2,3]" }),
      routeParams(AGENT_ID),
    );

    expect(res.status).toBe(422);
  });

  it("rejects a malformed X-Maister-Trigger-Event-Id (422)", async () => {
    const res = await EVENT(
      request({ token: fx.triggerToken, body: {}, eventId: "not-a-number" }),
      routeParams(AGENT_ID),
    );

    expect(res.status).toBe(422);
  });

  it("AV-04 reserves a webhook Run with its input and queues the Run's vault write for review", async () => {
    const res = await EVENT(
      request({
        token: fx.triggerToken,
        body: { branch: "feature/x" },
        eventId: "7999",
      }),
      routeParams(AGENT_ID),
    );

    expect(res.status).toBe(202);

    const json = (await res.json()) as { runId: string };

    expect(typeof json.runId).toBe("string");

    const row = await pool.query(
      `SELECT trigger_source, trigger_event_id, trigger_payload FROM runs WHERE id = $1`,
      [json.runId],
    );

    expect(row.rows[0].trigger_source).toBe("webhook");
    expect(Number(row.rows[0].trigger_event_id)).toBe(7999);
    expect(row.rows[0].trigger_payload).toMatchObject({ branch: "feature/x" });

    const credential = await issueAgentRunToken({
      db,
      runId: json.runId,
      projectId: fx.projectId,
      agentId: AGENT_ID,
    });
    const response = await memoryCommand(
      new NextRequest("http://localhost/api/v1/ext/agent/memory/commands", {
        method: "POST",
        headers: {
          authorization: `Bearer ${credential.secret}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          command: "create",
          path: "/memories/index.md",
          file_text: "Imported webhook observation",
          ifHash: null,
          ifRevisionId: null,
          requestKey: "inbound-webhook-memory",
        }),
      }),
    );
    const proposal = await response.json();

    expect(response.status, JSON.stringify(proposal)).toBe(202);
    expect(proposal).toMatchObject({
      status: "pending",
      proposalId: expect.any(String),
    });
    const persisted = await pool.query(
      `SELECT proposal.state, proposal.author->>'runId' AS run_id,
        (SELECT count(*)::int FROM agent_memory_notes WHERE vault_id=proposal.vault_id) AS notes
      FROM agent_memory_proposals proposal WHERE proposal.id=$1`,
      [proposal.proposalId],
    );

    expect(persisted.rows).toEqual([
      { state: "pending", run_id: json.runId, notes: 0 },
    ]);
  });

  it("IT-EXTI-01 isolates a webhook event number across projects", async () => {
    const second = randomUUID();

    await pool.query(
      `INSERT INTO projects (id, slug, name, repo_path, main_branch, branch_prefix, maister_yaml_path, task_key)
       VALUES ($1, 'whk-second', 'Second', $2, 'main', 'maister/', '/tmp/maister.yaml', 'WHS')`,
      [second, `/repos/${second}`],
    );
    await pool.query(
      `INSERT INTO project_package_attachments (id, project_id, package_install_id, package_name)
       SELECT $1, $2, package_install_id, package_name
       FROM project_package_attachments WHERE project_id = $3`,
      [randomUUID(), second, fx.projectId],
    );
    await pool.query(
      "INSERT INTO agent_project_links (id, agent_id, project_id) VALUES ($1, $2, $3)",
      [randomUUID(), AGENT_ID, second],
    );
    const credential = await issueToken(
      {
        projectId: second,
        name: "second-webhook",
        tokenKind: "project",
        scopes: ["agents:trigger"],
      },
      db,
    );
    const submit = (token: string, eventId: string) =>
      EVENT(
        request({ token, eventId, body: { branch: "feature/x" } }),
        routeParams(AGENT_ID),
      );
    const original = await submit(fx.triggerToken, "8000");

    expect(original.status, await original.clone().text()).toBe(202);
    const control = await submit(credential.secret, "8001");

    expect(control.status, await control.clone().text()).toBe(202);
    const independent = await submit(credential.secret, "8000");

    expect(independent.status, await independent.clone().text()).toBe(202);
    const claims = await pool.query<{ project_id: string }>(
      "SELECT project_id FROM runs WHERE agent_id = $1 AND trigger_event_id = 8000",
      [AGENT_ID],
    );

    expect(claims.rows.map((row) => row.project_id).sort()).toEqual(
      [fx.projectId, second].sort(),
    );
  });

  it("IT-EXTI-02 two simultaneous standalone submissions allocate one initial Run", async () => {
    const submit = () =>
      EVENT(
        request({
          token: fx.triggerToken,
          eventId: "8010",
          body: { branch: "stable" },
        }),
        routeParams(AGENT_ID),
      );
    const pair = await Promise.all([submit(), submit()]);

    expect(pair.map((r) => r.status).sort()).toEqual([202, 409]);
    const rows = await pool.query(
      `SELECT r.id FROM runs r JOIN agent_event_claims c ON r.agent_event_claim_id=c.id
      WHERE c.run_id=r.id AND c.external_event_id=8010 AND c.project_id=$1`,
      [fx.projectId],
    );

    expect(rows.rowCount).toBe(1);
  });

  it("IT-EXTI-03 keeps one authorized locator per issuer across retries and current grants", async () => {
    const ownerUserId = randomUUID();
    const projectId = fx.projectId;

    await pool.query(
      "INSERT INTO users(id,name,email,role,account_status) VALUES ($1,'Operator','hook@example.org','member','active')",
      [ownerUserId],
    );
    await pool.query(
      "INSERT INTO project_members(id,project_id,user_id,role) VALUES (gen_random_uuid()::text,$1,$2,'member')",
      [projectId, ownerUserId],
    );
    const user = await issueToken(
      {
        projectId,
        tokenKind: "user",
        ownerUserId,
        name: "automation",
        scopes: ["agents:trigger"],
      },
      db,
    );
    const service = await issueToken(
      {
        projectId,
        tokenKind: "project",
        name: "other",
        scopes: ["agents:trigger"],
      },
      db,
    );
    const send = (
      token: string,
      body: unknown = { a: 1, b: "never-echo-this" },
    ) =>
      EVENT(request({ token, body, eventId: "8050" }), routeParams(AGENT_ID));
    const originals = new Set<string>();

    for (const token of [user.secret, service.secret, fx.triggerToken]) {
      const initial = await send(token);

      expect(initial.status, await initial.clone().text()).toBe(202);
      const first = await initial.json();

      originals.add(first.runId);
      const retry = await send(token, { b: "never-echo-this", a: 1 });

      expect(retry.status).toBe(409);
      expect(await retry.json()).toEqual({
        code: "CONFLICT",
        message: expect.any(String),
        outcome: "duplicate",
        runId: first.runId,
      });
      const mismatch = await send(token, { a: 1 });

      expect(mismatch.status).toBe(409);
      expect(await mismatch.json()).toEqual({
        code: "CONFLICT",
        message: expect.any(String),
        outcome: "mismatch",
      });
    }
    expect(originals.size).toBe(3);
    // Revoking the link here must only affect the replay checks below.
    await waitForWebhookRunsToSettle();
    await pool.query(
      "UPDATE agent_project_links SET enabled=false WHERE project_id=$1",
      [projectId],
    );
    try {
      expect(await (await send(user.secret)).json()).toMatchObject({
        outcome: "duplicate",
        runId: [...originals][0],
      });
      expect(await (await send(user.secret, {})).json()).toMatchObject({
        outcome: "mismatch",
      });
    } finally {
      await pool.query(
        "UPDATE agent_project_links SET enabled=true WHERE project_id=$1",
        [projectId],
      );
    }
    await pool.query(
      "UPDATE project_members SET role='viewer' WHERE user_id=$1",
      [ownerUserId],
    );
    expect((await send(user.secret)).status).toBe(404);
    await pool.query("DELETE FROM project_members WHERE user_id=$1", [
      ownerUserId,
    ]);
    expect((await send(user.secret)).status).toBe(404);
    await pool.query("UPDATE project_tokens SET revoked_at=now() WHERE id=$1", [
      service.tokenId,
    ]);
    expect((await send(service.secret)).status).toBe(401);
    expect(
      (await pool.query("SELECT id FROM runs WHERE trigger_event_id=8050"))
        .rowCount,
    ).toBe(3);
  });

  it.each(["8051", null])(
    "IT-EXTI-03 rechecks revocation while reading a slow webhook %s",
    async (eventId) => {
      const { secret, tokenId } = await issueToken(
        {
          projectId: fx.projectId,
          tokenKind: "project",
          name: "slow",
          scopes: ["agents:trigger"],
        },
        db,
      );
      const body = new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            await pool.query(
              "UPDATE project_tokens SET revoked_at=now() WHERE id=$1",
              [tokenId],
            );
            controller.enqueue(new TextEncoder().encode('{"slow":true}'));
            controller.close();
          },
        },
        { highWaterMark: 0 },
      );
      const incoming = new NextRequest("http://localhost/api/agents/x/event", {
        method: "POST",
        body,
        headers: {
          authorization: `Bearer ${secret}`,
          ...(eventId ? { "x-maister-trigger-event-id": eventId } : {}),
        },
      });
      const res = await EVENT(incoming, routeParams(AGENT_ID));

      expect(res.status).toBe(404);
      expect(
        (await pool.query("SELECT id FROM runs WHERE trigger_payload ? 'slow'"))
          .rowCount,
      ).toBe(0);
    },
  );

  it("IT-EXTI-03 bounds legacy JSON without a declared length and never exposes parser input", async () => {
    const send = (rawBody: string) =>
      EVENT(
        request({ token: fx.triggerToken, rawBody }),
        routeParams(AGENT_ID),
      );
    const invalid = await send('{"hidden-value":oops}');

    expect(invalid.status).toBe(422);
    expect(await invalid.text()).not.toContain("hidden-value");
    expect((await send(" ".repeat(32769))).status).toBe(413);
    for (const body of ["", "  ", "{}"])
      expect((await send(body)).status).toBe(202);
    expect(
      (
        await pool.query(
          "SELECT id FROM runs WHERE agent_id=$1 AND trigger_event_id IS NULL AND trigger_payload='{}'::jsonb",
          [AGENT_ID],
        )
      ).rowCount,
    ).toBe(3);
  });

  it("IT-EDGE-EXTI-02 drains new numeric submissions but preserves authorized receipts", async () => {
    const send = (eventId: string) =>
      EVENT(
        request({ token: fx.triggerToken, eventId }),
        routeParams(AGENT_ID),
      );
    const initial = await send("8100");

    expect(initial.status).toBe(202);
    const { runId } = await initial.json();

    vi.stubEnv("MAISTER_AGENT_EVENT_ADMISSION", "drain");
    try {
      const denied = await send("8101");

      expect(denied.status).toBe(503);
      expect(
        (
          await pool.query(
            "SELECT id FROM agent_event_claims WHERE external_event_id=8101",
          )
        ).rowCount,
      ).toBe(0);
      const receipt = await send("8100");

      expect(receipt.status).toBe(409);
      expect(await receipt.json()).toMatchObject({
        outcome: "duplicate",
        runId,
      });
    } finally {
      vi.unstubAllEnvs();
    }
    const counts = async () =>
      (
        await pool.query(
          "SELECT (SELECT count(*) FROM tasks) tasks, (SELECT count(*) FROM runs) runs",
        )
      ).rows;
    const before = await counts();

    try {
      for (const setting of ["signals", "all"]) {
        vi.stubEnv("MAISTER_EXTERNAL_WRITE_DRAIN", setting);
        expect((await send("8100")).status).toBe(409);
        expect((await send("8101")).status).toBe(503);
        expect(
          (
            await EVENT(
              request({ token: fx.triggerToken }),
              routeParams(AGENT_ID),
            )
          ).status,
        ).toBe(503);
        expect(await counts()).toEqual(before);
      }
    } finally {
      vi.unstubAllEnvs();
    }
    expect((await send("8101")).status).toBe(202);
    expect(
      (
        await pool.query(
          "SELECT id FROM runs WHERE trigger_event_id IN(8100,8101)",
        )
      ).rowCount,
    ).toBe(2);
  });

  it("dedups a redelivery of the same trigger-event-id (409)", async () => {
    const res = await EVENT(
      request({
        token: fx.triggerToken,
        body: { branch: "feature/x" },
        eventId: "7999",
      }),
      routeParams(AGENT_ID),
    );

    expect(res.status).toBe(409);
  });
});
