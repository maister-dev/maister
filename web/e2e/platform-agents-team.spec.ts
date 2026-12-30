import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { expect, test } from "@playwright/test";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { parse as parseYaml } from "yaml";

import { maisterPackageManifestSchema } from "../lib/config.schema";
import { generateToken } from "../lib/tokens/secret";
import { insertAssignedTaskInTransaction } from "../test-support/assigned-task";
import { initRepo } from "../test-support/git-fixture";

import { withE2EDb } from "./_seed/db";
import { PLATFORM_DEFAULT_RUNNER_ID } from "./_seed/run-session";
import { readStubSessionRecords } from "./_seed/session-records";
import { launchAssignedTask } from "./_seed/task-launch";
import { E2E_HOLD_TURN_MARKER, STUB_SESSIONS_DIR } from "./_seed/stub-supervisor";
import { browserStatePath } from "./_seed/state";

// Phase 10 / T52 (E2E-DAC-12): connected team learning journey end-to-end
// through real production HTTP, Inbox proposal review UI, SSE refresh,
// agent-bound vault search/view/CAS routes, and per-attachment vault isolation.
test.describe.configure({ timeout: 120_000 });

test("E2E-DAC-12 approves a private correction proposal in Review and consults the approved note on a later relevant task with strict vault isolation and zero routine comments", async ({
  page,
  context,
  baseURL,
}) => {
  const projectId = randomUUID();
  const slug = `team-learn-${projectId.slice(0, 8)}`;
  const taskKey = `TL${projectId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
  const teamFixtureRoot = path.resolve("test-support/fixtures/project-team");
  const teamManifest = maisterPackageManifestSchema.parse(
    parseYaml(
      readFileSync(path.join(teamFixtureRoot, "maister-package.yaml"), "utf8"),
    ),
  );
  const repoPath = await initRepo(
    browserStatePath(`runtime/repos/${slug}`),
  );
  const pkgInstallId = randomUUID();
  const devId = "project-team:developer";
  const complexId = "project-team:developer-complex";
  const devLinkId = randomUUID();
  const complexLinkId = randomUUID();
  const task1Id = randomUUID();
  const task2Id = randomUUID();
  const run1Id = randomUUID();
  const run2Id = randomUUID();
  const complexRunId = randomUUID();
  const tok1 = generateToken();
  const tok2 = generateToken();
  const tokComplex = generateToken();

  await withE2EDb(async (pool) => {
    await pool.query(
      "INSERT INTO agent_memory_cutover(generation) VALUES (1) ON CONFLICT DO NOTHING",
    );
    await pool.query(
      `INSERT INTO projects (id, slug, name, repo_path, task_key)
       VALUES ($1, $2, 'Project Team Learning E2E', $3, $4)`,
      [projectId, slug, repoPath, taskKey],
    );

    const adminRow = (
      await pool.query<{ id: string }>(
        "SELECT id FROM users WHERE role = 'admin' ORDER BY created_at ASC LIMIT 1",
      )
    ).rows[0];

    if (adminRow) {
      await pool.query(
        `INSERT INTO project_members (id, project_id, user_id, role)
         VALUES ($1, $2, $3, 'owner')
         ON CONFLICT DO NOTHING`,
        [randomUUID(), projectId, adminRow.id],
      );
    }

    await pool.query(
      `INSERT INTO package_installs
         (id, source_url, name, version_label, resolved_revision, manifest,
          manifest_digest, installed_path, package_status, trust_status)
       VALUES ($1, 'github.com/maister/project-team', 'project-team', 'v1.0.0',
               $2, $3::jsonb, 'digest', $4, 'Installed', 'trusted')`,
      [
        pkgInstallId,
        `rev-team-${projectId.slice(0, 8)}`,
        JSON.stringify({
          spec: teamManifest,
          inventory: {
            skills: ["verified-corrections"],
            skillsByCapability: { "team-procedures": ["verified-corrections"] },
            agents: [],
            platformAgents: [
              "developer",
              "developer-complex",
              "designer",
              "ops",
              "github-feedback",
            ],
          },
        }),
        teamFixtureRoot,
      ],
    );
    await pool.query(
      `INSERT INTO project_package_attachments
         (id, project_id, package_install_id, package_name)
       VALUES ($1, $2, $3, 'project-team')`,
      [randomUUID(), projectId, pkgInstallId],
    );
    for (const capability of teamManifest.capabilities) {
      await pool.query(
        `INSERT INTO capability_imports
           (id, project_id, capability_ref_id, source, version_tag, resolved_revision,
            manifest_digest, manifest, installed_path, package_install_id,
            setup_status, package_status, trust_status)
         SELECT $1, $2, $3, source_url, version_label, resolved_revision,
                manifest_digest, '{}'::jsonb, $4, id, 'not_required', package_status, trust_status
         FROM package_installs WHERE id = $5`,
        [
          randomUUID(),
          projectId,
          capability.id,
          path.join(teamFixtureRoot, capability.path),
          pkgInstallId,
        ],
      );
    }

    for (const [id, name, desc, stem] of [
      [
        devId,
        "Project developer",
        "Scoped implementation and verified lessons",
        "developer",
      ],
      [
        complexId,
        "Project developer (complex)",
        "Architectural refactors and invariant checks",
        "developer-complex",
      ],
    ] as const) {
      await pool.query(
        `INSERT INTO agents
           (id, package_name, version_label, origin, name, description,
            workspace, mode, triggers, risk_tier, source_path)
         VALUES ($1, 'project-team', 'v1.0.0', 'git', $2, $3,
                 'worktree', 'session', '["manual"]'::jsonb, 'standard', $4)
         ON CONFLICT (id) DO UPDATE SET enabled = true, source_path = EXCLUDED.source_path`,
        [id, name, desc, path.join(teamFixtureRoot, "maister-agents", `${stem}.md`)],
      );
    }

    await pool.query(
      `INSERT INTO agent_project_links
         (id, project_id, agent_id, enabled, memory_enabled, memory_write_policy,
          task_participation, runner_override_id)
       VALUES ($1, $2, $3, true, true, 'review', 'manual', $6),
              ($4, $2, $5, true, true, 'review', 'manual', $6)`,
      [
        devLinkId,
        projectId,
        devId,
        complexLinkId,
        complexId,
        PLATFORM_DEFAULT_RUNNER_ID,
      ],
    );

    await drizzle(pool).transaction(async (tx) => {
      for (const task of [
        {
          id: task1Id,
          number: 1,
          title: "Fix empty cart discount",
          prompt: "Prevent discount on empty cart",
        },
        {
          id: task2Id,
          number: 2,
          title: "Add coupon stacking validation",
          prompt: `Validate cart discounts across empty and eligible carts. ${E2E_HOLD_TURN_MARKER}`,
        },
      ]) {
        await insertAssignedTaskInTransaction(tx, {
          ...task,
          projectId,
          status: task.id === task1Id ? "InFlight" : "Backlog",
          stage: task.id === task1Id ? sql`'InFlight'` : sql`'Backlog'`,
          assignedAgentLinkId: devLinkId,
          targetRevision: 1,
          targetSource: "explicit",
        });
      }
    });

    // The two vault readers are independent of the later task and own no launch reservation.
    await pool.query(
      `INSERT INTO runs
         (id, project_id, task_id, run_kind, agent_id, status, flow_version, started_at)
       VALUES ($1, $2, $3, 'agent', $4, 'Running', 'agent', now()),
              ($5, $2, $6, 'agent', $4, 'Running', 'agent', now()),
              ($7, $2, $6, 'agent', $8, 'Running', 'agent', now())`,
      [run1Id, projectId, task1Id, devId, run2Id, null, complexRunId, complexId],
    );

    for (const [runId, agentId, tok] of [
      [run1Id, devId, tok1],
      [run2Id, devId, tok2],
      [complexRunId, complexId, tokComplex],
    ] as const) {
      await pool.query(
        `INSERT INTO project_tokens
           (id, project_id, name, prefix, token_hash, token_kind, agent_id,
            bound_run_id, origin_kind, scopes)
         VALUES ($1, $2, $3, $4, $5, 'agent', $6, $7, 'agent_run',
                 '["agent_memory:read","agent_memory:write"]'::jsonb)`,
        [
          randomUUID(),
          projectId,
          `agent-run:${runId}`,
          tok.prefix,
          tok.hash,
          agentId,
          runId,
        ],
      );
    }
  });

  await context.addCookies([
    { name: "NEXT_LOCALE", value: "en", url: baseURL! },
  ]);

  const notePath = "/memories/notes/empty-cart-discount.md";
  const lessonMarkdown = [
    "---",
    "tags: [cart, discount]",
    "---",
    "# Empty cart discount guard",
    "",
    "- Condition: percentage discount evaluation on an empty cart.",
    "- Root cause: missing empty-items short-circuit before applying coupon.",
    "- Verified remedy: return zero discount when cart items are empty.",
    "- Regression check: run empty-cart and eligible-cart unit tests.",
    "- Provenance: PR #42 / thread T17.",
  ].join("\n");

  // (1) Task 1 / Run 1 submits a verified correction with strict CAS create (null revision/hash)
  // under review write policy -> returns 202 pending proposal, leaving approved head empty!
  const proposeResp = await page.request.post(
    "/api/v1/ext/agent/memory/commands",
    {
      headers: { Authorization: `Bearer ${tok1.secret}` },
      data: {
        command: "create",
        path: notePath,
        file_text: lessonMarkdown,
        ifRevisionId: null,
        ifHash: null,
        requestKey: "e2e-dac12-create-1",
      },
    },
  );

  expect(proposeResp.status(), await proposeResp.text()).toBe(202);
  const proposed = (await proposeResp.json()) as {
    status: string;
    proposalId: string;
    operationId: string;
  };

  expect(proposed.status).toBe("pending");
  expect(proposed.proposalId).toBeTruthy();
  expect(proposed.operationId).toBeTruthy();

  // While pending review, Run 2 on the second relevant task CANNOT see the unapproved note.
  const preSearchResp = await page.request.get(
    "/api/v1/ext/agent/memory/search?q=empty+cart+discount&mode=lexical",
    { headers: { Authorization: `Bearer ${tok2.secret}` } },
  );

  expect(preSearchResp.status(), await preSearchResp.text()).toBe(200);
  expect(((await preSearchResp.json()) as { hits: unknown[] }).hits).toEqual(
    [],
  );

  // (2) Keep an independent review open while the authorizing tab approves in `/knowledge/reviews`.
  const devMemoryHref = `/projects/${slug}/agents/${encodeURIComponent(devId)}?tab=memory`;
  const reviewHref = `/knowledge/reviews?${new URLSearchParams({
    kind: "vault",
    proposalKind: "vault",
    proposalId: proposed.proposalId,
  })}`;

  await page.goto(reviewHref);
  const main = page.getByRole("main").filter({ visible: true });

  await expect(main.getByRole("heading", { name: notePath })).toBeVisible();
  const decisionBar = main.getByTestId("knowledge-proposal-decision-bar");

  await expect(decisionBar.getByTestId("accept-btn")).toBeVisible();

  const observer = await context.newPage();
  const watch = observer.waitForResponse((response) => {
    const url = new URL(response.url());

    return (
      url.pathname === "/api/attention/stream" &&
      url.searchParams.get("reviewKind") === "vault" &&
      url.searchParams.get("reviewId") === proposed.proposalId
    );
  });

  await observer.goto(reviewHref);
  expect((await watch).ok()).toBe(true);
  const observerAccept = observer
    .getByTestId("knowledge-proposal-decision-bar")
    .getByTestId("accept-btn");

  await expect(observerAccept).toBeVisible();
  const decisionRespPromise = page.waitForResponse(
    (resp) =>
      resp
        .url()
        .endsWith(
          `/api/inbox/reviews/vault/${encodeURIComponent(proposed.proposalId)}/decision`,
        ) && resp.request().method() === "POST",
  );

  await decisionBar.getByTestId("accept-btn").click();
  const decisionResp = await decisionRespPromise;

  expect(decisionResp.status(), await decisionResp.text()).toBe(200);
  const receipt = (await decisionResp.json()) as {
    kind: string;
    id: string;
    reviewedVersion: string;
    receiptId: string;
    replayed: boolean;
  };

  expect(receipt.kind).toBe("vault");
  expect(receipt.id).toBe(proposed.proposalId);
  expect(receipt.receiptId).toBeTruthy();
  expect(receipt.replayed).toBe(false);

  await observer.bringToFront();
  await expect(
    observer.getByText("Applied vault operation", { exact: true }),
  ).toBeVisible({ timeout: 30_000 });
  await expect(observerAccept).toHaveCount(0);
  await observer.close();

  // (3) Stale replay decision with the already-settled version returns 409 CONFLICT refusal (WARN).
  const staleDecisionResp = await page.request.post(
    `/api/inbox/reviews/vault/${encodeURIComponent(proposed.proposalId)}/decision`,
    {
      data: {
        decision: "accept",
        expectedVersion: receipt.reviewedVersion,
        requestKey: "e2e-dac12-stale-decision",
      },
    },
  );

  expect(staleDecisionResp.status(), await staleDecisionResp.text()).toBe(409);
  expect(await staleDecisionResp.json()).toMatchObject({ code: "CONFLICT" });

  // (4) Approved note is now rendered in developer's Memory tab.
  await page.goto(
    `${devMemoryHref}&${new URLSearchParams({ memoryPath: notePath })}`,
  );
  const memoryRegion = page.getByRole("region", { name: "Memory vault" });

  await expect(memoryRegion).toBeVisible();
  await expect(
    memoryRegion.getByText("return zero discount when cart items are empty", {
      exact: false,
    }),
  ).toBeVisible();

  // (5) Second relevant task (Run 2) consults the approved note via real agent
  // search + view endpoints and receives exact revision/hash + CAS conflict protection.
  const postSearchResp = await page.request.get(
    "/api/v1/ext/agent/memory/search?q=empty+cart+discount&mode=lexical",
    { headers: { Authorization: `Bearer ${tok2.secret}` } },
  );

  expect(postSearchResp.status(), await postSearchResp.text()).toBe(200);
  const postSearchBody = (await postSearchResp.json()) as {
    hits: Array<{ path: string; revisionId: string; snippet: string }>;
  };

  expect(postSearchBody.hits).toHaveLength(1);
  expect(postSearchBody.hits[0]?.path).toBe(notePath);

  const viewResp = await page.request.post(
    "/api/v1/ext/agent/memory/commands",
    {
      headers: { Authorization: `Bearer ${tok2.secret}` },
      data: { command: "view", path: notePath },
    },
  );

  expect(viewResp.status(), await viewResp.text()).toBe(200);
  const viewed = (await viewResp.json()) as {
    kind: string;
    revisionId: string;
    hash: string;
    content: string;
  };

  expect(viewed.kind).toBe("note");
  expect(viewed.revisionId).toBe(postSearchBody.hits[0]?.revisionId);
  expect(viewed.content).toContain(
    "return zero discount when cart items are empty",
  );

  // Stale CAS edit from Run 2 is refused 409 CONFLICT with current revision/hash.
  const staleCasResp = await page.request.post(
    "/api/v1/ext/agent/memory/commands",
    {
      headers: { Authorization: `Bearer ${tok2.secret}` },
      data: {
        command: "str_replace",
        path: notePath,
        old_str: "return zero discount",
        new_str: "clobbered discount",
        ifRevisionId: randomUUID(),
        ifHash: "0".repeat(64),
        requestKey: "e2e-dac12-stale-cas",
      },
    },
  );

  expect(staleCasResp.status()).toBe(409);
  expect(await staleCasResp.json()).toMatchObject({
    code: "CONFLICT",
    current: { revisionId: viewed.revisionId, hash: viewed.hash, path: notePath },
  });

  // (5b) Real subsequent session launch for `project-team:developer` stages the
  // approved private-vault note into `agent_memory_injections` and delivers it
  // in the launched session's actual initial prompt on the execution host (F24).
  const launchedDevRunId = await launchAssignedTask(page, task2Id);
  let launchedDevSessionId: string | null = null;

  try {
    await expect
      .poll(
        async () => {
          const rec = readStubSessionRecords(STUB_SESSIONS_DIR).find(
            (record) => record.request.runId === launchedDevRunId,
          );

          if (rec?.sessionId) launchedDevSessionId = rec.sessionId;

          if (rec?.prompts[0]?.prompt.includes(notePath)) return true;

          // Report only lifecycle fields, never the prompt, session payload or vault text.
          return withE2EDb(async (pool) => {
            const { rows: [state] } = await pool.query(
              `SELECT r.status, i.state AS intent_state, i.reason AS intent_reason,
                      p.phase AS preparation_phase, p.failure->>'stage' AS failure_stage,
                      p.failure->>'code' AS failure_code, p.failure->>'reason' AS failure_reason,
                      c.kind AS command, c.state AS command_state,
                      c.last_error->>'code' AS command_error
               FROM runs r JOIN task_launch_intents i ON i.id=r.task_launch_intent_id
               LEFT JOIN agent_preparation_operations p ON p.run_id=r.id
               LEFT JOIN execution_commands c ON c.run_id=r.id
               WHERE r.id=$1 ORDER BY c.created_at DESC LIMIT 1`,
              [launchedDevRunId],
            );

            if (["Failed", "Crashed", "Cancelled", "Aborted"].includes(state?.status))
              throw new Error(`Developer prompt dispatch failed ${JSON.stringify(state)}`);

            return { ...state, sessionCreated: !!rec, promptCount: rec?.prompts.length ?? 0 };
          });
        },
        { timeout: 45_000 },
      )
      .toBe(true);

    await withE2EDb(async (pool) => {
      const staged = await pool.query<{
        tree: { paths?: string[]; references?: Array<{ revisionId?: string }> };
      }>(
        `SELECT i.tree FROM agent_memory_injections i JOIN runs r ON r.id = i.run_id
         WHERE r.id = $1 AND r.task_id = $2 AND r.agent_link_id = $3
           AND r.execution_role = 'primary'`,
        [launchedDevRunId, task2Id, devLinkId],
      );

      expect(staged.rows.length).toBeGreaterThanOrEqual(1);
      expect(staged.rows[0]?.tree?.paths ?? []).toContain(notePath);
      expect(
        (staged.rows[0]?.tree?.references ?? []).some(
          (ref) => ref.revisionId === viewed.revisionId,
        ),
      ).toBe(true);
    });
  } finally {
    if (launchedDevSessionId) {
      for (const marker of ["turn-release", "release"]) {
        writeFileSync(
          path.join(STUB_SESSIONS_DIR, `${launchedDevSessionId}.${marker}`),
          "go",
          "utf8",
        );
      }
    }
    const stopped = await page.request.post(`/api/runs/${launchedDevRunId}/abandon`, { data: {} });

    expect(stopped.status(), await stopped.text()).toBe(200);
  }

  // (6) Strict per-attachment vault isolation: developer-complex in the SAME project
  // sees ZERO notes from developer's vault via both agent API and browser Memory UI.
  const complexSearchResp = await page.request.get(
    "/api/v1/ext/agent/memory/search?q=empty+cart+discount&mode=lexical",
    { headers: { Authorization: `Bearer ${tokComplex.secret}` } },
  );

  expect(complexSearchResp.status()).toBe(200);
  expect(
    ((await complexSearchResp.json()) as { hits: unknown[] }).hits,
  ).toEqual([]);

  const complexViewResp = await page.request.post(
    "/api/v1/ext/agent/memory/commands",
    {
      headers: { Authorization: `Bearer ${tokComplex.secret}` },
      data: { command: "view", path: notePath },
    },
  );

  expect([404, 409]).toContain(complexViewResp.status());

  await page.goto(
    `/projects/${slug}/agents/${encodeURIComponent(complexId)}?tab=memory&${new URLSearchParams({ memoryPath: notePath })}`,
  );
  const complexMemoryRegion = page.getByRole("region", {
    name: "Memory vault",
  });

  await expect(complexMemoryRegion).toBeVisible();
  await expect(
    complexMemoryRegion.getByText(
      "return zero discount when cart items are empty",
      { exact: false },
    ),
  ).toHaveCount(0);

  // (7) Zero routine notification comments on either task, and zero unapproved Brain promotions.
  await withE2EDb(async (pool) => {
    const comments = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM task_comments WHERE task_id IN ($1, $2)",
      [task1Id, task2Id],
    );

    expect(comments.rows[0]?.n).toBe(0);

    const promotions = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n
       FROM agent_memory_promotions p
       JOIN agent_memory_vaults v ON v.id = p.vault_id
       WHERE v.project_id = $1`,
      [projectId],
    );

    expect(promotions.rows[0]?.n).toBe(0);
  });
});
