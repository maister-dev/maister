// ADR-251 (T44) — Live-adapter remote operational qualification spec.
// Opt-in (never runs in standard CI). Explicitly pins an enrolled/independent
// remote supervisor and FAILS CLOSED on any ambient local fallback.
// Skipped live cases leave their live provider gates explicitly open.

import type { Page } from "@playwright/test";

import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

import {
  assertLiveRemoteHostNotAmbientLocal,
  resolveLiveRemoteOperationalConfig,
  type LiveRemoteHostCandidate,
} from "../lib/execution-host/live-remote-operational-guard";
import { singleValue } from "./_seed/db";
import { loadFixtures } from "./_seed/fixtures";

const LIVE_REMOTE_ENABLED = process.env.E2E_LIVE_REMOTE_OPERATIONAL === "1";

async function signInLiveOperator(page: Page, _baseURL: string): Promise<void> {
  let email = process.env.E2E_LIVE_USER_EMAIL?.trim();
  let password = process.env.E2E_LIVE_USER_PASSWORD;
  if (!email || !password) {
    const fixtures = loadFixtures();
    email = email || fixtures.users.admin.email;
    password = password || fixtures.users.admin.password;
  }
  await page.goto("/login");
  await page.locator('input[name="email"]').fill(email);
  await page.locator('input[name="password"]').fill(password);
  await page.locator('form button[type="submit"]').click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"), {
    timeout: 60_000,
  });
}

function buildClarificationResponse(
  schema: unknown,
  branchRef: string,
): Record<string, unknown> {
  const answerText = `Scope confirmed for disposable branch ${branchRef}. Include the repository fact token verbatim in your assessment and proceed with qualification.`;
  if (!schema || typeof schema !== "object") {
    return { answer: answerText };
  }
  const fields = (schema as { fields?: unknown[] }).fields;
  if (!Array.isArray(fields) || fields.length === 0) {
    return { answer: answerText };
  }
  const response: Record<string, unknown> = {};
  for (const rawField of fields) {
    if (!rawField || typeof rawField !== "object") continue;
    const field = rawField as {
      id?: string;
      name?: string;
      type?: string;
      recommended?: unknown;
      options?: Array<{ value?: unknown } | string>;
    };
    const key = field.id ?? field.name;
    if (!key) continue;
    if (field.recommended !== undefined) {
      response[key] = field.recommended;
      continue;
    }
    const firstOpt = field.options?.[0];
    const optVal =
      typeof firstOpt === "string"
        ? firstOpt
        : firstOpt && typeof firstOpt === "object" && "value" in firstOpt
          ? firstOpt.value
          : undefined;
    if (field.type === "multiselect" || field.type === "checkboxes") {
      response[key] = optVal !== undefined ? [optVal] : [];
    } else if (field.type === "select" || field.type === "radio") {
      response[key] = optVal ?? answerText;
    } else if (field.type === "boolean" || field.type === "checkbox") {
      response[key] = true;
    } else if (field.type === "number") {
      response[key] = 1;
    } else {
      response[key] = answerText;
    }
  }
  return Object.keys(response).length > 0 ? response : { answer: answerText };
}

async function resolveVerifiedLiveRemoteHost(
  remoteHostId: string,
): Promise<LiveRemoteHostCandidate> {
  const localHostKey = await singleValue<string>(
    `SELECT host_key AS value FROM execution_hosts WHERE kind = 'local_direct' AND retired_at IS NULL LIMIT 1`,
    [],
  );
  const targetHost = await singleValue<LiveRemoteHostCandidate>(
    `SELECT json_build_object(
       'id', id,
       'hostKey', host_key,
       'kind', kind,
       'readiness', readiness,
       'operationalWorkspaceVersion', (capabilities->'operationalWorkspace'->>'version')::int
     ) AS value
     FROM execution_hosts WHERE id = $1 AND retired_at IS NULL`,
    [remoteHostId],
  );
  return assertLiveRemoteHostNotAmbientLocal(targetHost, localHostKey, {
    allowAdditionalDirect: process.env.E2E_LIVE_ALLOW_ADDITIONAL_DIRECT === "1",
  });
}

test.describe("T44 live-adapter remote operational qualification", () => {
  test("fails closed instead of falling back to ambient local host when misconfigured", async () => {
    const localHostKey = await singleValue<string>(
      `SELECT host_key AS value FROM execution_hosts WHERE kind = 'local_direct' AND retired_at IS NULL LIMIT 1`,
      [],
    );
    expect(() => resolveLiveRemoteOperationalConfig({})).toThrow(
      /ambient local fallback is forbidden/,
    );
    expect(() =>
      assertLiveRemoteHostNotAmbientLocal(
        {
          id: "ambient-local",
          hostKey: localHostKey ?? "eh_e2e_live_supervisor",
          kind: "local_direct",
          readiness: "ready",
          operationalWorkspaceVersion: 1,
        },
        localHostKey ?? "eh_e2e_live_supervisor",
      ),
    ).toThrow(/refusing local fallback/);
  });

  test("QL-ROC-10 live Triager qualification, ask_human checkpoint/resume, triage_set publication, and downstream Flow start on pinned remote host", async ({
    page,
    baseURL,
  }) => {
    test.skip(
      !LIVE_REMOTE_ENABLED,
      "Live provider qualification skipped (set E2E_LIVE_REMOTE_OPERATIONAL=1 with approved disposable repo and remote host); live gate remains explicitly open.",
    );

    const cfg = resolveLiveRemoteOperationalConfig(process.env);
    test.setTimeout(cfg.timeoutMs);
    await signInLiveOperator(page, baseURL!);
    const verifiedHost = await resolveVerifiedLiveRemoteHost(cfg.remoteHostId);

    const branchRef = process.env.E2E_LIVE_REMOTE_BRANCH ?? "main";
    const expectedFactToken = process.env.E2E_LIVE_HIDDEN_FACT_TOKEN?.trim();
    expect(
      expectedFactToken,
      "Set E2E_LIVE_HIDDEN_FACT_TOKEN matching the unique non-secret fact on the disposable remote branch",
    ).toBeTruthy();

    // Create an underspecified task and set baseBranch via PATCH
    const createResp = await page.request.post(
      `/api/projects/${encodeURIComponent(cfg.projectSlug)}/tasks`,
      {
        headers: { origin: baseURL! },
        data: {
          title: `Live Remote Triager Qualification ${randomUUID().slice(0, 8)}`,
          prompt:
            "Inspect the target branch repository fact file, cite the exact repository fact token in your qualification summary, clarify the intended deployment scope with the user via ask_human before finalizing, and qualify this task.",
        },
      },
    );
    expect([200, 201]).toContain(createResp.status());
    const createdTask = (await createResp.json()) as {
      taskId: string;
      number: number;
    };
    expect(createdTask.taskId).toBeTruthy();
    expect(createdTask.number).toBeGreaterThan(0);

    const patchBranchResp = await page.request.patch(
      `/api/projects/${encodeURIComponent(cfg.projectSlug)}/tasks/${createdTask.number}`,
      {
        headers: { origin: baseURL! },
        data: { baseBranch: branchRef },
      },
    );
    expect(
      patchBranchResp.ok(),
      `Failed setting task baseBranch=${branchRef} (${patchBranchResp.status()})`,
    ).toBe(true);

    // Launch core:triager explicitly pinned to verifiedHost.id via canonical /launch route
    const launchResp = await page.request.post(
      `/api/projects/${encodeURIComponent(cfg.projectSlug)}/agents/core:triager/launch`,
      {
        headers: { origin: baseURL! },
        data: {
          taskId: createdTask.taskId,
          placement: { kind: "pinned", executionHostId: verifiedHost.id },
        },
      },
    );
    expect(launchResp.status()).toBe(202);
    const { runId } = (await launchResp.json()) as { runId: string };
    expect(runId).toBeTruthy();

    // Verify placement stayed on verifiedHost.id (never ambient local)
    await expect
      .poll(
        () =>
          singleValue<string>(
            `SELECT execution_host_id AS value FROM execution_assignments WHERE run_id = $1 ORDER BY epoch DESC LIMIT 1`,
            [runId],
          ),
        { timeout: 60_000 },
      )
      .toBe(verifiedHost.id);

    // Poll until terminal, answering any NeedsInput / NeedsInputIdle clarifications on the same run & host
    const answeredHitlIds = new Set<string>();
    const deadline = Date.now() + Math.max(60_000, cfg.timeoutMs - 60_000);
    let finalStatus = "";
    while (Date.now() < deadline) {
      const status = await singleValue<string>(
        `SELECT status AS value FROM runs WHERE id = $1`,
        [runId],
      );
      finalStatus = status ?? "";
      if (
        finalStatus === "Done" ||
        finalStatus === "Failed" ||
        finalStatus === "Crashed" ||
        finalStatus === "Abandoned"
      ) {
        break;
      }
      if (finalStatus === "NeedsInput" || finalStatus === "NeedsInputIdle") {
        const hitlRow = await singleValue<{ id: string; schema: unknown }>(
          `SELECT json_build_object('id', id, 'schema', schema) AS value
           FROM hitl_requests
           WHERE run_id = $1 AND kind = 'agent_question' AND responded_at IS NULL
           ORDER BY created_at DESC LIMIT 1`,
          [runId],
        );
        if (hitlRow?.id && !answeredHitlIds.has(hitlRow.id)) {
          answeredHitlIds.add(hitlRow.id);
          const epochBeforeAnswer =
            (await singleValue<number>(
              `SELECT max(epoch)::int AS value FROM execution_assignments WHERE run_id = $1`,
              [runId],
            )) ?? 1;
          const answerResp = await page.request.post(
            `/api/runs/${encodeURIComponent(runId)}/hitl/${encodeURIComponent(hitlRow.id)}/respond`,
            {
              headers: { origin: baseURL! },
              data: {
                response: buildClarificationResponse(hitlRow.schema, branchRef),
              },
            },
          );
          expect([200, 202]).toContain(answerResp.status());
          // Poll until continuation advances assignment epoch on the original verifiedHost.id
          await expect
            .poll(
              async () =>
                singleValue<{ hostId: string; epoch: number }>(
                  `SELECT json_build_object('hostId', execution_host_id, 'epoch', epoch) AS value
                   FROM execution_assignments
                   WHERE run_id = $1
                   ORDER BY epoch DESC LIMIT 1`,
                  [runId],
                ),
              {
                timeout: 60_000,
                message: "Expected clarification resume to advance epoch on original host",
              },
            )
            .toEqual({
              hostId: verifiedHost.id,
              epoch: expect.any(Number),
            });
          const resumed = await singleValue<{ hostId: string; epoch: number }>(
            `SELECT json_build_object('hostId', execution_host_id, 'epoch', epoch) AS value
             FROM execution_assignments
             WHERE run_id = $1
             ORDER BY epoch DESC LIMIT 1`,
            [runId],
          );
          expect(resumed?.hostId).toBe(verifiedHost.id);
          expect(resumed?.epoch ?? 0).toBeGreaterThan(epochBeforeAnswer);
        }
      }
      await page.waitForTimeout(1000);
    }
    expect(finalStatus).toBe("Done");
    expect(
      answeredHitlIds.size,
      "Expected at least one ask_human clarification roundtrip on the same operational Run",
    ).toBeGreaterThanOrEqual(1);

    // Verify clean integrity observation
    const integrityVerdict = await singleValue<string>(
      `SELECT verdict AS value FROM operational_integrity_observations WHERE run_id = $1 AND stage = 'verify' ORDER BY outbox_sequence DESC LIMIT 1`,
      [runId],
    );
    expect(integrityVerdict).toBe("clean");

    // Verify accepted qualification AND that Triager actually observed expectedFactToken from the remote repository
    const qualificationRecord = await singleValue<{
      publicationState: string;
      assessmentText: string;
    }>(
      `SELECT json_build_object(
         'publicationState', publication_state,
         'assessmentText', coalesce(value::text, '') || ' ' || coalesce(
           (SELECT string_agg(value::text, ' ') FROM run_results WHERE run_id = $2),
           ''
         )
       ) AS value
       FROM task_qualifications WHERE task_id = $1 ORDER BY revision DESC LIMIT 1`,
      [createdTask.taskId, runId],
    );
    expect(qualificationRecord?.publicationState).toBe("accepted");
    expect(qualificationRecord?.assessmentText).toContain(expectedFactToken!);

    // Verify physical workspace disposal on the remote supervisor
    await expect
      .poll(
        () =>
          singleValue<boolean>(
            `SELECT (removed_at IS NOT NULL) AS value FROM workspaces WHERE run_id = $1 ORDER BY created_at DESC LIMIT 1`,
            [runId],
          ),
        { timeout: 60_000, message: "Expected Triager remote workspace to be physically disposed" },
      )
      .toBe(true);

    // Verify downstream Flow launch & independent placement when auto_enqueue produced a downstream Flow
    let downstreamFlow: { runId: string; hostId: string; status: string } | null = null;
    await expect
      .poll(
        async () => {
          downstreamFlow = await singleValue<{
            runId: string;
            hostId: string;
            status: string;
          }>(
            `SELECT json_build_object(
               'runId', r.id,
               'hostId', ea.execution_host_id,
               'status', r.status
             ) AS value
             FROM runs r
             JOIN execution_assignments ea ON ea.run_id = r.id
             WHERE r.task_id = $1 AND r.run_kind = 'flow'
             ORDER BY r.created_at DESC, ea.epoch DESC LIMIT 1`,
            [createdTask.taskId],
          );
          return downstreamFlow;
        },
        { timeout: 60_000, message: "Expected downstream Flow run with independent host placement after Triager acceptance" },
      )
      .not.toBeNull();
    expect(downstreamFlow!.runId).not.toBe(runId);
    const expectedDownstreamHost = process.env.E2E_LIVE_DOWNSTREAM_HOST_ID?.trim();
    if (expectedDownstreamHost) {
      expect(downstreamFlow!.hostId).toBe(expectedDownstreamHost);
    }

    // Redacted qualification correlation log (zero prompts, secrets, or source bodies)
    console.log(
      JSON.stringify({
        evidence: "live-remote-operational-triager",
        adapter: cfg.adapter,
        hostId: verifiedHost.id,
        runId,
        taskId: createdTask.taskId,
        branchRef,
        clarificationsAnswered: answeredHitlIds.size,
        factTokenObserved: true,
        integrityVerdict,
        publicationState: qualificationRecord?.publicationState,
        downstreamFlowRunId: downstreamFlow!.runId,
        downstreamFlowHostId: downstreamFlow!.hostId,
      }),
    );
  });

  test("optional live core:github-intake-gh and core:github-intake-mcp on disposable repository", async ({
    page,
    baseURL,
  }) => {
    test.skip(
      !LIVE_REMOTE_ENABLED || process.env.E2E_LIVE_GITHUB_INTAKE !== "1",
      "Optional live GitHub Intake qualification skipped (set E2E_LIVE_REMOTE_OPERATIONAL=1 and E2E_LIVE_GITHUB_INTAKE=1); live gate remains open.",
    );
    const cfg = resolveLiveRemoteOperationalConfig(process.env);
    test.setTimeout(cfg.timeoutMs);
    await signInLiveOperator(page, baseURL!);
    const verifiedHost = await resolveVerifiedLiveRemoteHost(cfg.remoteHostId);

    const executed: Array<{ agentId: string; runId: string; verdict: string }> = [];
    for (const agentId of ["core:github-intake-gh", "core:github-intake-mcp"] as const) {
      const launchResp = await page.request.post(
        `/api/projects/${encodeURIComponent(cfg.projectSlug)}/agents/${encodeURIComponent(agentId)}/launch`,
        {
          headers: { origin: baseURL! },
          data: {
            placement: { kind: "pinned", executionHostId: verifiedHost.id },
          },
        },
      );
      expect(
        launchResp.status(),
        `Expected 202 launching ${agentId} on ${verifiedHost.id} (got ${launchResp.status()})`,
      ).toBe(202);
      const { runId } = (await launchResp.json()) as { runId: string };
      expect(runId).toBeTruthy();

      await expect
        .poll(
          () =>
            singleValue<string>(
              `SELECT status AS value FROM runs WHERE id = $1`,
              [runId],
            ),
          { timeout: Math.max(60_000, Math.floor(cfg.timeoutMs / 2) - 30_000) },
        )
        .toBe("Done");

      const hostId = await singleValue<string>(
        `SELECT execution_host_id AS value FROM execution_assignments WHERE run_id = $1 ORDER BY epoch DESC LIMIT 1`,
        [runId],
      );
      expect(hostId).toBe(verifiedHost.id);

      const verdict = await singleValue<string>(
        `SELECT verdict AS value FROM operational_integrity_observations WHERE run_id = $1 AND stage = 'verify' ORDER BY outbox_sequence DESC LIMIT 1`,
        [runId],
      );
      expect(verdict).toBe("clean");

      await expect
        .poll(
          () =>
            singleValue<boolean>(
              `SELECT (removed_at IS NOT NULL) AS value FROM workspaces WHERE run_id = $1 ORDER BY created_at DESC LIMIT 1`,
              [runId],
            ),
          { timeout: 60_000 },
        )
        .toBe(true);

      executed.push({ agentId, runId, verdict: verdict! });
    }
    console.log(
      JSON.stringify({
        evidence: "live-remote-operational-github-intake",
        adapter: cfg.adapter,
        hostId: verifiedHost.id,
        executed,
      }),
    );
  });

  test("optional live stand-operations specialist on disposable target", async ({
    page,
    baseURL,
  }) => {
    test.skip(
      !LIVE_REMOTE_ENABLED || process.env.E2E_LIVE_STAND_OPS !== "1",
      "Optional live stand-operations qualification skipped (set E2E_LIVE_REMOTE_OPERATIONAL=1 and E2E_LIVE_STAND_OPS=1); live gate remains open.",
    );
    const cfg = resolveLiveRemoteOperationalConfig(process.env);
    test.setTimeout(cfg.timeoutMs);
    await signInLiveOperator(page, baseURL!);
    const verifiedHost = await resolveVerifiedLiveRemoteHost(cfg.remoteHostId);

    const companyId = process.env.E2E_LIVE_STAND_OPS_COMPANY_ID?.trim();
    const bindingId = process.env.E2E_LIVE_STAND_OPS_BINDING_ID?.trim();
    const targetId = process.env.E2E_LIVE_STAND_OPS_TARGET_ID?.trim();
    expect(
      companyId && bindingId && targetId,
      "Set E2E_LIVE_STAND_OPS_COMPANY_ID, E2E_LIVE_STAND_OPS_BINDING_ID, and E2E_LIVE_STAND_OPS_TARGET_ID for live stand-operations qualification",
    ).toBeTruthy();

    const submitResp = await page.request.post("/api/specialist-assignments", {
      headers: { origin: baseURL! },
      data: {
        owner: { kind: "company", companyId },
        specialistBindingId: bindingId,
        objective: "Live remote stand-operations read-only health diagnostic",
        expectedOutcome: "Return verified stand health observation without restarting",
        input: `Inspect configured stand target ${targetId} in read-only mode.`,
        targetIds: [targetId!],
        inputRefs: [],
        constraints: ["Read-only inspection only; do not request restarts."],
        verification: [{ kind: "result", referenceId: null, required: true }],
        idempotencyKey: randomUUID(),
        placement: { kind: "pinned", executionHostId: verifiedHost.id },
      },
    });
    expect([200, 201, 202]).toContain(submitResp.status());
    const submitted = (await submitResp.json()) as {
      id?: string;
      assignment?: { id?: string };
    };
    const assignmentId = submitted.id ?? submitted.assignment?.id;
    expect(assignmentId).toBeTruthy();

    let runId: string | null = null;
    await expect
      .poll(
        async () => {
          runId = await singleValue<string>(
            `SELECT run_id AS value FROM specialist_run_links WHERE assignment_id = $1 ORDER BY linked_at DESC LIMIT 1`,
            [assignmentId!],
          );
          return runId;
        },
        { timeout: 60_000 },
      )
      .not.toBeNull();

    await expect
      .poll(
        () =>
          singleValue<string>(
            `SELECT status AS value FROM runs WHERE id = $1`,
            [runId!],
          ),
        { timeout: Math.max(60_000, cfg.timeoutMs - 90_000) },
      )
      .toBe("Done");

    const hostId = await singleValue<string>(
      `SELECT execution_host_id AS value FROM execution_assignments WHERE run_id = $1 ORDER BY epoch DESC LIMIT 1`,
      [runId!],
    );
    expect(hostId).toBe(verifiedHost.id);

    const stages = await singleValue<string[]>(
      `SELECT json_agg(DISTINCT stage) AS value FROM operational_integrity_observations WHERE run_id = $1`,
      [runId!],
    );
    expect(stages ?? []).toEqual(
      expect.arrayContaining(["capture", "advance", "verify"]),
    );

    const verdict = await singleValue<string>(
      `SELECT verdict AS value FROM operational_integrity_observations WHERE run_id = $1 AND stage = 'verify' ORDER BY outbox_sequence DESC LIMIT 1`,
      [runId!],
    );
    expect(verdict).toBe("clean");

    await expect
      .poll(
        () =>
          singleValue<boolean>(
            `SELECT (removed_at IS NOT NULL) AS value FROM workspaces WHERE run_id = $1 ORDER BY created_at DESC LIMIT 1`,
            [runId!],
          ),
        { timeout: 60_000, message: "Expected company specialist remote workspace to be physically disposed" },
      )
      .toBe(true);

    console.log(
      JSON.stringify({
        evidence: "live-remote-operational-stand-ops",
        adapter: cfg.adapter,
        hostId: verifiedHost.id,
        companyId,
        assignmentId,
        runId,
        verdict,
      }),
    );
  });
});
