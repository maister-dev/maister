import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { attachPackage, installPackageRevision } from "@/lib/packages/attach";
import { observeInstalledRun } from "./stage-d-run-proof";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect, type Page } from "@playwright/test";

import { MAX_LOGICAL_OBJECT_BYTES, MAX_OBJECT_RESPONSE_BYTES } from "../../runtime/object-integrity";
import type { SupervisorRelease } from "../../supervisor/src/release-manifest";
import { TASK_LAUNCH_V2_MEDIA_TYPE, taskLaunchV2ReceiptSchema, type TaskLaunchV2Receipt } from "@/lib/tasks/launch-v2-receipt";
import { seedTaskLaunchFixture, type TaskLaunchFixture } from "../test-support/task-launch-admission";
import { bugfixEntryRetry } from "../test-support/aif-bugfix-retry";
import { git } from "../test-support/git-fixture";
import type { StartedPostgresTestDb } from "../test-support/pg-container";
import { seedTaskAgentFlowFacadeFixture } from "../test-support/task-agent-flow-facade";

const exec = promisify(execFile);
export const taskTitle = "Queued before enrollment";
export const pollingTaskTitle = "Run after HTTPS fallback";
export const waitingPinnedTitle = "Wait for the pinned supervisor";
export const questionTaskTitle = "Answer the enrolled supervisor";
export const checkpointGateTaskTitle = "Wait for a supervisor with session checkpoints";
export const bulkAssetTaskTitle = "Publish the qualification transfer object";
export const controlProbePrompt = "Stage D qualification: exercise permission and cancellation";
export const activateWorkload = fileURLToPath(new URL(
  "../../supervisor/test/fixtures/activate-workload.py",
  import.meta.url,
));
const proofFile = "stage-d-proof.txt";
const proofOutput = "Written by the enrolled supervisor";
const approvedLocator = "https://maister-stage-d.example.test/qualified.git";

export async function prepareInstalledRun(
  database: StartedPostgresTestDb,
  root: string,
  releaseDir: string,
  hostKey: string,
) {
  const fixtureRoot = join(root, "source");
  await mkdir(fixtureRoot);
  const fixture = await seedTaskLaunchFixture(database, fixtureRoot, `printf '%s\\n' '${proofOutput}' >> ${proofFile}`);
  await writeFile(join(fixture.repo, proofFile), "Before the Run\n");
  await git(fixture.repo, "add", proofFile);
  await git(fixture.repo, "commit", "-qm", "Record initial tracked fixture");
  await database.pool.query(
    "UPDATE projects SET repo_url=$1,repo_path=$2,execution_host_auto_placement=true WHERE id=$3",
    [approvedLocator, join(root, "absent-web-checkout"), fixture.projectId],
  );
  await database.pool.query(
    `INSERT INTO tasks(id,project_id,number,title,prompt,flow_id)
     VALUES ($1,$3,1,$4,'Run the checked-in Flow',$6), ($2,$3,2,$5,'Run the checked-in Flow',$6)`,
    [randomUUID(), randomUUID(), fixture.projectId, taskTitle, pollingTaskTitle, fixture.flowId],
  );
  await database.pool.query(
    "UPDATE platform_acp_runners SET adapter='opencode',capability_agent='opencode',model='observed-model',provider=$1,env='{}' WHERE id=$2",
    [{ kind: "agent_native" }, fixture.runnerId],
  );
  const host = await prepareInstalledHost(root, releaseDir, hostKey, fixture);
  return { fixture, ...host };
}

export async function readInstalledHostArtifact(releaseDir: string) {
  const main = join(releaseDir, "supervisor/dist/main.js");
  const { stdout } = await exec(process.execPath, [main, "--release-info"]);
  const manifest: SupervisorRelease = JSON.parse(stdout);
  assert(manifest.release && manifest.buildId && /^[a-f0-9]{40}$/u.test(manifest.revision),
    "Expected an identified supervisor artifact");
  return { main, manifest };
}

export async function prepareInstalledHost(root: string, releaseDir: string, hostKey: string, fixture: TaskLaunchFixture) {
  const { main, manifest } = await readInstalledHostArtifact(releaseDir);
  const workloadRoot = join(root, "workload");
  const socketPath = join(root, "workload.sock");
  await mkdir(workloadRoot, { recursive: true });
  const gitConfig = join(workloadRoot, ".gitconfig");
  await exec("git", ["config", "--file", gitConfig, `url.file://${fixture.repo}.insteadOf`, approvedLocator]);
  const fixtureAdapter = fileURLToPath(new URL("../../supervisor/test/fixtures/mock-acp-compatibility.mjs", import.meta.url));
  const adapter = join(workloadRoot, "opencode");
  const deniedAccess = join(workloadRoot, "deny-model-access");
  const fixtureNetwork = join(workloadRoot, "fixture-network.json");
  await writeFile(adapter, [
    "#!/usr/bin/env node",
    "import { existsSync, readFileSync } from 'node:fs';",
    "if (process.argv.includes('--version')) { console.log('opencode fixture 1.0.0'); } else {",
    "process.argv.push('--named-runner-access');",
    `if (existsSync(${JSON.stringify(deniedAccess)})) process.argv.push('--reject-model-access');`,
    `if (existsSync(${JSON.stringify(fixtureNetwork)})) Object.assign(process.env, JSON.parse(readFileSync(${JSON.stringify(fixtureNetwork)}, 'utf8')));`,
    `await import(${JSON.stringify(pathToFileURL(fixtureAdapter).href)});`,
    "}",
  ].join("\n"));
  await chmod(adapter, 0o700);
  const runner = join(workloadRoot, "runner.json");
  await writeFile(runner, JSON.stringify({
    version: 1, runnerId: fixture.runnerId, adapter: "opencode", capabilityAgent: "opencode",
    model: "observed-model", provider: { kind: "agent_native" }, permissionPolicy: "default",
  }), { mode: 0o600 });
  const runtimeRoot = join(workloadRoot, "runtime");
  const env: NodeJS.ProcessEnv = {
    ...process.env, NODE_ENV: "production", HOME: workloadRoot,
    MAISTER_RUNTIME_ROOT: runtimeRoot, MAISTER_EXECUTION_HOST_KEY: hostKey,
    MAISTER_ADAPTER_BINARY_OPENCODE: adapter,
  };
  await mkdir(runtimeRoot, { mode: 0o700 });
  const smokeArguments = [
    join(dirname(main), "smoke-acp-adapter.mjs"), "--runner", runner,
    "--cache", join(runtimeRoot, "adapter-smoke-cache.json"), "opencode",
  ];
  await exec(process.execPath, smokeArguments, { env });

  return { root, hostKey, manifest, main, socketPath, env, deniedAccess, smokeArguments, fixtureNetwork };
}

export type InstalledRunFixture = Awaited<ReturnType<typeof prepareInstalledRun>>;

export async function refuseInstalledRunnerAccess(host: InstalledRunFixture): Promise<void> {
  await writeFile(host.deniedAccess, "fixture provider denied access\n", { mode: 0o600 });
  await assert.rejects(exec(process.execPath, host.smokeArguments, { env: host.env }), { code: 1 },
    "A packaged named-runner smoke must refuse the provider's sign-in response");
}

export async function restoreInstalledRunnerAccess(host: InstalledRunFixture): Promise<void> {
  await rm(host.deniedAccess);
  await exec(process.execPath, host.smokeArguments, { env: host.env });
}

async function seedInstalledFixtureFlow(database: StartedPostgresTestDb, fixture: TaskLaunchFixture, manifest: object): Promise<string> {
  const flowId = randomUUID();
  const revisionId = randomUUID();
  await database.pool.query(
    `INSERT INTO flow_revisions
      (id,flow_ref_id,source,version_label,resolved_revision,manifest_digest,manifest,schema_version,installed_path,setup_status,package_status,exec_trust)
     SELECT $1,$2,source,version_label,resolved_revision,manifest_digest,$4,schema_version,installed_path,setup_status,package_status,exec_trust
     FROM flow_revisions WHERE flow_ref_id=$3`, [revisionId, flowId, fixture.flowId, manifest],
  );
  await database.pool.query(
    `INSERT INTO flows (id,project_id,flow_ref_id,source,version,installed_path,manifest,schema_version,enabled_revision_id,enablement_state,trust_status)
     SELECT $1,project_id,$1,source,version,installed_path,$4,schema_version,$2,enablement_state,trust_status
     FROM flows WHERE id=$3`, [flowId, revisionId, fixture.flowId, manifest],
  );
  return flowId;
}

export async function seedQuestionTask(database: StartedPostgresTestDb, root: string, fixture: TaskLaunchFixture): Promise<void> {
  const { agentId } = await seedTaskAgentFlowFacadeFixture(database, { root, projectId: fixture.projectId,
    flowId: fixture.flowId, triggers: ["flow"] });
  const flowId = await seedInstalledFixtureFlow(database, fixture, {
    schemaVersion: 1, name: "Enrolled supervisor question fixture",
    nodes: [{ id: "work", type: "ai_coding", settings: { agent: agentId },
      action: { prompt: "Stage D qualification: ask for a marker" }, transitions: { success: "done" } }],
  });
  await database.pool.query(
    "INSERT INTO tasks (id,project_id,number,title,prompt,flow_id) VALUES ($1,$2,6,$3,'Request one marker',$4)",
    [randomUUID(), fixture.projectId, questionTaskTitle, flowId],
  );
}

export async function seedBusyHostTasks(database: StartedPostgresTestDb, fixture: TaskLaunchFixture) {
  const titles = ["Keep supervisor A occupied", "Keep supervisor B occupied"] as const;
  const flowId = await seedInstalledFixtureFlow(database, fixture, {
    schemaVersion: 1, name: "Slot pressure fixture",
    // The occupied slot must stay held until the scenario explicitly stops the Run.
    nodes: [{ id: "work", type: "cli", action: { command: "while :; do sleep 1; done" }, transitions: { success: "done" } }],
  });
  await database.pool.query(
    `INSERT INTO tasks (id,project_id,number,title,prompt,flow_id)
     VALUES ($1,$4,3,$5,'Occupy a physical worker slot',$7), ($2,$4,4,$6,'Occupy a physical worker slot',$7),
            ($3,$4,5,$8,'Run after the earlier owner stops',$9)`,
    [randomUUID(), randomUUID(), randomUUID(), fixture.projectId, ...titles, flowId, waitingPinnedTitle, fixture.flowId],
  );
  return titles;
}

/** IT-RPC-08. Keep the workload open until the capture receipt is visible on both peers. */
async function captureDuringEdit(
  page: Page, database: StartedPostgresTestDb, host: InstalledRunFixture, requestId: string,
) {
  const native = new DatabaseSync(join(host.env.MAISTER_RUNTIME_ROOT!, ".maister", "execution-host", "state.sqlite"), { readOnly: true });
  try {
    const source = async () => {
      const run = (await database.pool.query<{ id: string }>(
        "SELECT id FROM runs WHERE task_launch_intent_id=$1 AND status='Running'", [requestId],
      )).rows[0];
      if (!run) return null;
      const checkout = native.prepare("SELECT real_path FROM workspaces WHERE run_id=?").get(run.id);
      if (typeof checkout?.real_path !== "string") return null;
      const content = await readFile(join(checkout.real_path, proofFile), "utf8");
      return content.endsWith("change") ? { path: checkout.real_path, runId: run.id } : null;
    };
    await expect.poll(source, { timeout: 90_000 }).toBeTruthy();
    const active = await source();
    assert(active);
    const { path, runId } = active;
    const base = `/api/runs/${runId}`;
    const witnessReply = await page.request.get(`${base}/changes/media?path=${proofFile}`);
    assert.equal(witnessReply.status(), 200, "Read the active worktree");
    const { workspaceId, witness } = await witnessReply.json();
    const publish = (intentKey: string, currentWitness = witness) => page.request.post(base + "/attachments", {
      headers: { origin: new URL(page.url()).origin },
      data: { intentKey, name: "Proof", source: { kind: "workspace_capture", workspaceId, witness: currentWitness, path: proofFile, side: "worktree" } },
    });
    const intent = randomUUID();
    const admitted = await publish(intent);
    assert([201, 202].includes(admitted.status()), `Capture admission returned ${admitted.status()} ${await admitted.text()}`);
    const { intentId } = await admitted.json();
    await expect.poll(async () => (await page.request.get(`${base}/attachments/intents/${intent}`)).json(),
      { timeout: 30_000 }).toMatchObject({ state: "sealed", attachmentId: intentId });
    const replay = await publish(intent);
    assert.equal(replay.status(), 200);
    assert.equal((await replay.json()).attachmentId, intentId);
    const receipts = native.prepare("SELECT command_id,phase FROM command_receipts WHERE run_id=? AND kind='workspace.attachment-capture'").all(runId);
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].phase, "completed");
    const publication = (await database.pool.query(
      "SELECT reserved_object_id,object_id FROM media_publications WHERE id=$1", [intentId],
    )).rows[0];
    assert.equal(publication.reserved_object_id, receipts[0].command_id);
    assert.equal(publication.object_id, receipts[0].command_id);
    await writeFile(join(path, ".capture-complete"), "", { flag: "wx" });
    return async () => {
      const prior = await publish(intent);
      assert.equal(prior.status(), 200);
      assert.equal((await prior.json()).attachmentId, intentId);
      const retained = await page.request.get(`${base}/changes/media?path=${proofFile}`);
      assert.equal(retained.status(), 200, "Read the retained worktree");
      const current = await retained.json();
      assert.equal(current.workspaceId, workspaceId);
      const key = randomUUID();
      const admitted = await publish(key, current.witness);
      assert([201, 202].includes(admitted.status()), `Retained capture returned ${admitted.status()}`);
      const { intentId: retainedId } = await admitted.json();
      await expect.poll(async () => (await page.request.get(`${base}/attachments/intents/${key}`)).json(),
        { timeout: 30_000 }).toMatchObject({ state: "sealed", attachmentId: retainedId });
      const replay = await publish(key, current.witness);
      assert.equal(replay.status(), 200);
      assert.equal((await replay.json()).attachmentId, retainedId);
      const claims = await database.pool.query(
        `SELECT c.object_id,c.command_id,c.state,a.state AS assignment_state,p.object_id AS published
           FROM retained_workspace_captures c JOIN execution_assignments a ON a.id=c.assignment_id
           JOIN media_publications p ON p.id=c.publication_id
          WHERE c.run_id=$1 AND c.workspace_id=$2 AND c.publication_id=$3`, [runId, workspaceId, retainedId],
      );
      assert.equal(claims.rowCount, 1);
      const claim = claims.rows[0];
      assert.equal(claim.assignment_state, "released");
      assert.equal(claim.state, "sealed");
      assert.equal(claim.object_id, claim.command_id);
      assert.equal(claim.published, claim.command_id);
      assert.notEqual(claim.object_id, publication.object_id);
      return { objectId: publication.object_id, released: admitted.status(), retainedObjectId: claim.object_id };
    };
  } finally {
    native.close();
  }
}

/** IT-RPC-06. Exercise node-relative and cumulative restrictions through the enrolled reader. */
export async function observeMutationGates(
  page: Page, database: StartedPostgresTestDb, host: InstalledRunFixture, hostId: string, mode: "wss" | "httpsPoll",
) {
  const { fixture } = host;
  const restriction = "guard-proof-" + mode.toLowerCase();
  await database.pool.query(
    `INSERT INTO capability_records
      (id,project_id,capability_ref_id,kind,label,source,agents,enforceability,selected_by_default,material)
     VALUES ($1,$2,$3,'restriction','Guard the proof file','project','["opencode"]','instructed',false,$4)`,
    [randomUUID(), fixture.projectId, restriction, { path: null, hasContent: true, paths: [proofFile] }],
  );
  const results = [];
  for (const rule of ["must_touch", "must_not_touch"] as const) {
    const title = `RPE RPC-06 ${rule} ${mode}`;
    const barrier = rule === "must_touch"
      ? "; while test ! -f .capture-complete; do sleep 0.2; done; rm .capture-complete" : "";
    const edit = {
      id: "edit", type: "cli", action: { command: [
        `printf 'change' >> ${proofFile}${barrier}`,
        'attempt="$(dirname "$MAISTER_OUTPUT_FILE")"',
        'printf "archive" > "$attempt/e2e-report.tar.gz"',
        'printf "check log" > "$attempt/e2e-compose-logs.txt"',
      ].join(" && ") },
      output: { produces: [
        { id: "e2e-report", kind: "test_report", path: "e2e-report.tar.gz", requiredFor: ["review", "merge"] },
        { id: "e2e-logs", kind: "log", path: "e2e-compose-logs.txt", visibility: "shared" },
      ] },
      transitions: { success: rule === "must_touch" ? "done" : "review" },
    };
    const gate = { id: "guard", kind: "artifact_required", mode: "blocking" };
    const nodes = rule === "must_touch"
      ? [{ ...edit, pre_finish: { gates: [{ ...gate, must_touch: [proofFile] }] } }]
      : [edit, {
        id: "review", type: "ai_coding", settings: { restrictions: [restriction] },
        action: { prompt: "Inspect the previous change without editing" },
        pre_finish: { gates: [{ ...gate, must_not_touch: "restrictions" }] }, transitions: { success: "done" },
      }];
    const flowId = await seedInstalledFixtureFlow(database, fixture, {
      schemaVersion: 1, name: title, compat: { engine_min: "3.17.0" }, nodes,
    });
    await database.pool.query(
      "INSERT INTO tasks (id,project_id,number,title,prompt,flow_id) VALUES ($1,$2,$3,$4,$4,$5)",
      [randomUUID(), fixture.projectId, (mode === "wss" ? 94 : 96) + results.length, title, flowId],
    );
    const { requestId } = await submitInstalledRun(page, fixture.projectId, title);
    try {
      const observed = async () => (await database.pool.query<{ id: string; status: string }>(
        "SELECT id,status FROM runs WHERE task_launch_intent_id=$1", [requestId],
      )).rows[0];
      const afterRelease = rule === "must_touch" ? await captureDuringEdit(page, database, host, requestId) : null;
      await expect.poll(observed, { timeout: 90_000 }).toMatchObject({
        status: expect.stringMatching(/^(Review|Failed|Crashed|Abandoned)$/u),
      });
      const { id: runId, status } = await observed();
      const { rows } = await database.pool.query(
        `SELECT gate.status,gate.verdict,attempt.node_id,attempt.checkpoint_ref
           FROM gate_results gate JOIN node_attempts attempt ON gate.node_attempt_id=attempt.id
          WHERE gate.run_id=$1 AND gate.gate_id='guard'`, [runId],
      );
      assert.equal(rows.length, 1, JSON.stringify(rows));
      const checkpoint = await observeInstalledRun(database, host, runId, "workspace.checkpoint");
      assert.equal(checkpoint.hostId, hostId);
      const { rows: commands } = await database.pool.query(
        "SELECT id FROM execution_commands WHERE run_id=$1 AND kind IN ('workspace.checkpoint','workspace.restore')", [runId],
      );
      assert.deepEqual(commands, [{ id: checkpoint.commandId }]);
      assert.equal(rows[0].checkpoint_ref, "host-checkpoint:" + checkpoint.commandId);
      if (rule === "must_touch") {
        assert.equal(status, "Review", JSON.stringify(rows));
        assert.equal(rows[0].status, "passed");
      } else {
        assert.equal(status, "Failed", JSON.stringify(rows));
        assert.equal(rows[0].status, "failed");
        assert.deepEqual(rows[0].verdict.reasons, ["must_not_touch: 1 violation(s): " + proofFile]);
      }
      const artifacts = (await database.pool.query(
        `SELECT a.id AS artifact_id, a.artifact_def_id AS id, a.validity, a.hash, a.size_bytes AS bytes, o.id AS object_id
           FROM artifact_instances a
           JOIN execution_runtime_objects o ON o.id=a.locator->>'objectId' AND o.run_id=a.run_id
           JOIN execution_events e ON e.id=o.source_event_id
           JOIN execution_commands c ON c.id=e.payload->>'workspaceWorkloadCommandId' AND c.run_id=a.run_id
          WHERE a.run_id=$1 AND a.node_id='edit' AND a.artifact_def_id IN ('e2e-logs','e2e-report')
            AND a.locator->>'kind'='execution-object' AND o.execution_host_id=$2 AND o.sha256=a.hash
            AND c.kind='workspace.run' AND c.state='succeeded' AND c.execution_host_id=$2
          ORDER BY a.artifact_def_id`, [runId, hostId],
      )).rows;
      assert.deepEqual(artifacts.map(({ id, validity, hash, bytes }) => ({ id, validity, hash, bytes })),
        [["e2e-logs", "check log"], ["e2e-report", "archive"]].map(([id, value]) => ({
          id, validity: "current", hash: createHash("sha256").update(value).digest("hex"), bytes: value.length,
        })));
      const disclosure = [];
      for (const artifact of artifacts) {
        const path = `/api/runs/${runId}/artifacts/${artifact.artifact_id}/payload`;
        const payload = await page.request.get(path);
        assert.equal(payload.status(), 200);
        const bytes = await payload.body();
        assert.equal(createHash("sha256").update(bytes).digest("hex"), artifact.hash);
        const resumed = await page.request.get(path, { headers: { Range: "bytes=2-4" } });
        assert.equal(resumed.status(), 206);
        assert.equal(resumed.headers()["content-range"], `bytes 2-4/${bytes.length}`);
        assert.deepEqual(await resumed.body(), bytes.subarray(2, 5));
        const invalid = await page.request.get(path, { headers: { Range: `bytes=${bytes.length}-` } });
        assert.equal(invalid.status(), 416);
        disclosure.push({ artifactId: artifact.artifact_id, full: payload.status(), resumed: resumed.status(), invalid: invalid.status() });
      }
      results.push({ rule, checkpoint, verdict: rows[0].verdict, capture: await afterRelease?.(), artifacts, disclosure });
    } catch (error) {
      return reportInstalledRunFailure(database, requestId, hostId, error);
    }
  }
  return results;
}

/** IT-RPC-08. Read a real witnessed change on a private host after the driver finished. */
async function verifyWorkspaceMedia(page: Page, runId: string, checkout: string) {
  const path = "rpe-preview.png";
  const target = join(checkout, path);
  const small = await page.screenshot({ type: "png", clip: { x: 0, y: 0, width: 8, height: 8 } });
  const url = `/api/runs/${runId}/changes/media?path=${path}`;
  const select = async () => {
    const response = await page.request.get(url);
    assert.equal(response.status(), 200, `media witness returned ${response.status()}`);
    const { workspaceId, witness, after } = await response.json();
    assert.equal(after, path);
    assert.match(witness, /^[0-9a-f]{64}$/u);
    return url + "&" + new URLSearchParams({ workspaceId, witness, side: "worktree" });
  };
  await writeFile(target, small, { flag: "wx" });
  try {
    const selected = await select();
    const preview = await page.request.get(selected);
    assert.equal(preview.status(), 200, `media read returned ${preview.status()}`);
    assert.equal(preview.headers()["x-content-type-options"], "nosniff");
    assert.equal((await preview.body()).subarray(1, 4).toString(), "PNG");
    await writeFile(target, Buffer.from("changed since selection"));
    const replaced = await page.request.get(selected);
    assert.equal(replaced.status(), 409);
    await writeFile(target, Buffer.alloc(MAX_LOGICAL_OBJECT_BYTES + 1));
    const oversize = await page.request.get(await select());
    assert.equal(oversize.status(), 415);
    return { preview: preview.status(), replaced: replaced.status(), oversize: oversize.status() };
  } finally {
    await rm(target);
  }
}

/** IT-RPC-07. Read the retained owner through both authenticated browser routes. */
async function verifyRetainedReview(page: Page, runId: string, expectedBase: string) {
  const read = async (surface: "diff" | "change-summary", scope: "review" | "last-node") => {
    const response = await page.request.get(`/api/runs/${runId}/${surface}?scope=${scope}${surface === "diff" ? "&raw=1" : ""}`);
    assert.equal(response.status(), 200, `${surface} ${scope} returned ${response.status()} for ${runId}`);
    return response.json() as Promise<{
      scope: string; baseCommit: string; reviewSourceFingerprint: string | null;
      files?: { path: string }[]; diff?: string;
    }>;
  };
  const review = await read("diff", "review");
  const summary = await read("change-summary", "review");
  assert.match(review.reviewSourceFingerprint ?? "", /^sha256:[a-f0-9]{64}$/u);
  assert.equal(summary.reviewSourceFingerprint, review.reviewSourceFingerprint);
  assert.equal(summary.baseCommit, review.baseCommit);
  const last = await read("change-summary", "last-node");
  assert.equal(last.baseCommit, expectedBase);
  assert(last.files?.some(({ path }) => path === proofFile));
  const patch = await read("diff", "last-node");
  assert.equal(patch.baseCommit, expectedBase);
  assert.match(patch.diff ?? "", /\+Rewound on the enrolled supervisor/u);
  return { fingerprint: summary.reviewSourceFingerprint, checkpoint: expectedBase };
}

/** IT-RPC-05. Correlate both Git commands with B's private receipt and Web's projected event. */
/** Install a real local package under the disposable qualification home. */
export async function seedInstalledSkill(
  database: StartedPostgresTestDb,
  root: string,
  projectId: string,
) {
  const source = join(root, "rpe-package");
  const skill = join(source, "bundle", "skills", "reentry-proof");
  await mkdir(join(skill, "references"), { recursive: true });
  await writeFile(
    join(source, "maister-package.yaml"),
    "schemaVersion: 1\nname: reentry-proof\ncapabilities:\n  - {id: reentry-proof, path: bundle}\n",
  );
  await writeFile(join(skill, "SKILL.md"), "Use references/marker.txt\n");
  await writeFile(join(skill, "references", "marker.txt"), randomUUID());
  const previous = process.env.HOME;
  try {
    process.env.HOME = join(root, "package-home");
    const db = database.db;
    const pkg = await installPackageRevision({
      db,
      source,
      version: "local",
      trustStatus: "trusted_by_policy",
    });
    await attachPackage({
      db,
      projectId,
      projectSlug: projectId,
      packageInstallId: pkg.id,
    });
  } finally {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
  }
}

export async function observeEntryCheckpoint(
  page: Page, database: StartedPostgresTestDb, host: InstalledRunFixture, hostId: string, mode: "wss" | "httpsPoll",
) {
  const { fixture } = host;
  const title = `RPE RPC-05 aif-bugfix entry rewind ${mode}`;
  const flowId = await seedInstalledFixtureFlow(database, fixture, {
    schemaVersion: 1, name: title, compat: { engine_min: "3.17.0" },
    nodes: [{ id: "fix", type: "ai_coding", retry_policy: bugfixEntryRetry,
      action: { prompt: "RPE fixture changes tracked input then fails once" }, transitions: { success: "done" } }],
  });
  await database.pool.query(
    "INSERT INTO tasks (id,project_id,number,title,prompt,flow_id) VALUES ($1,$2,$3,$4,$4,$5)",
    [randomUUID(), fixture.projectId, mode === "wss" ? 90 : 91, title, flowId],
  );
  const { requestId } = await submitInstalledRun(page, fixture.projectId, title);
  try {
    const observed = async () => (await database.pool.query<{ id: string; status: string }>(
      "SELECT id,status FROM runs WHERE task_launch_intent_id=$1", [requestId],
    )).rows[0];
    await expect.poll(observed, { timeout: 150_000 }).toMatchObject({
      status: expect.stringMatching(/^(Review|Failed|Crashed|Abandoned)$/u),
    });
    const { id: runId, status } = await observed();
    const attempts = (await database.pool.query(
      "SELECT attempt,status,checkpoint_ref,error_code FROM node_attempts WHERE run_id=$1 AND node_id='fix' ORDER BY attempt", [runId],
    )).rows;
    assert.equal(status, "Review", JSON.stringify(attempts));
    const checkpoint = await observeInstalledRun(database, host, runId, "workspace.checkpoint");
    const restore = await observeInstalledRun(database, host, runId, "workspace.restore");
    assert.equal(checkpoint.hostId, hostId);
    assert.equal(restore.hostId, hostId);
    assert.equal(checkpoint.assignmentId, restore.assignmentId);
    assert.equal(checkpoint.epoch, restore.epoch);
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].status, "Failed");
    assert.equal(attempts[0].error_code, "ACP_PROTOCOL");
    assert.equal(attempts[0].checkpoint_ref, "host-checkpoint:" + checkpoint.commandId);
    assert.equal(attempts[1].status, "Succeeded");
    const native = new DatabaseSync(join(host.env.MAISTER_RUNTIME_ROOT!, ".maister", "execution-host", "state.sqlite"), { readOnly: true });
    try {
      const rows = native.prepare(`SELECT kind,command_id,json_extract(body_json,'$.result.tree') AS tree,
        json_extract(body_json,'$.result.checkpointId') AS checkpoint_id,
        json_extract(body_json,'$.workspaceTarget.handle') AS handle,
        json_extract(body_json,'$.workspaceTarget.generation') AS generation,
        json_extract(body_json,'$.checkpointCommit') AS snapshot
        FROM command_receipts WHERE run_id=? AND kind IN ('workspace.checkpoint','workspace.restore')
        ORDER BY CAST(terminal_sequence AS INTEGER)`).all(runId);
      const nextRef = attempts[1].checkpoint_ref;
      assert.match(nextRef, /^host-checkpoint:[0-9a-f-]{36}$/u);
      assert.deepEqual(rows.map(({ command_id }) => command_id), [
        checkpoint.commandId, restore.commandId, nextRef.slice("host-checkpoint:".length),
      ]);
      assert.equal(rows[1].checkpoint_id, checkpoint.commandId);
      assert.equal(rows[0].tree, rows[1].tree);
      assert.match(String(rows[0].snapshot), /^[a-f0-9]{40,64}$/u);
      assert.equal(rows[0].handle, rows[1].handle);
      assert.equal(rows[0].generation, rows[1].generation);
      const worktree = native.prepare("SELECT real_path FROM workspaces WHERE id=? AND run_id=?").get(rows[0].handle, runId);
      assert(worktree && typeof worktree.real_path === "string");
      const ref = `refs/maister/owned-checkpoints/${rows[0].handle}/${rows[0].generation}/${checkpoint.commandId}`;
      assert.equal(await git(worktree.real_path, "rev-parse", "--verify", ref), rows[0].snapshot);
      assert.equal(await git(worktree.real_path, "rev-parse", "--verify", ref + "^{tree}"), rows[0].tree);
      assert.equal(await readFile(join(worktree.real_path, proofFile), "utf8"), "Before the Run\nRewound on the enrolled supervisor\n");
      assert.equal(native.prepare("SELECT count(*) AS n FROM command_receipts WHERE run_id=? AND kind='session.prompt'").get(runId)?.n, 2);
      const review = await verifyRetainedReview(page, runId, String(rows[2].snapshot));
      const media = await verifyWorkspaceMedia(page, runId, worktree.real_path);
      const marker = await readFile(
        join(
          host.root,
          "rpe-package",
          "bundle",
          "skills",
          "reentry-proof",
          "references",
          "marker.txt",
        ),
        "utf8",
      );
      assert.equal(
        await readFile(join(worktree.real_path, "rpe-skill-use.txt"), "utf8"),
        (marker + "\n").repeat(2),
      );
      return {
        mode,
        checkpoint,
        restore,
        tree: rows[0].tree,
        attempts,
        review,
        media,
        skillReads: 2,
      };
    } finally {
      native.close();
    }
  } catch (error) {
    return reportInstalledRunFailure(database, requestId, hostId, error);
  }
}

export async function seedCheckpointGateTask(database: StartedPostgresTestDb, fixture: TaskLaunchFixture): Promise<void> {
  const flowId = await seedInstalledFixtureFlow(database, fixture, {
    schemaVersion: 1, name: "Checkpoint-required gate fixture",
    nodes: [{ id: "work", type: "cli", action: { command: "true" }, transitions: { success: "done" },
      pre_finish: { gates: [{ id: "review", kind: "ai_judgment", mode: "blocking", prompt: "Review the change" }] } }],
  });
  const taskId = randomUUID();
  await database.pool.query(
    "INSERT INTO tasks (id,project_id,number,title,prompt,flow_id) VALUES ($1,$2,8,$3,'Run one ACP-backed gate',$4)",
    [taskId, fixture.projectId, checkpointGateTaskTitle, flowId],
  );
}

export async function seedControlQualificationTasks(
  database: StartedPostgresTestDb, root: string, fixture: TaskLaunchFixture, samplesPerMode: number,
): Promise<readonly string[]> {
  const bulkFlowId = await seedInstalledFixtureFlow(database, fixture, {
    schemaVersion: 1, name: "Qualification range source",
    nodes: [{ id: "work", type: "cli", action: {
      command: `test -s "$MAISTER_FLOW_DIR/qualification.bin" && printf '%s\\n' '${proofOutput}' >> ${proofFile}`,
    }, transitions: { success: "done" } }],
  });
  const installation = join(root, "qualification-assets");
  await mkdir(installation);
  await writeFile(join(installation, "qualification.bin"), Buffer.alloc(MAX_OBJECT_RESPONSE_BYTES, "Stage D range witness\n"));
  await database.pool.query("UPDATE flow_revisions SET installed_path=$2 WHERE flow_ref_id=$1", [bulkFlowId, installation]);
  await database.pool.query("UPDATE flows SET installed_path=$2 WHERE id=$1", [bulkFlowId, installation]);
  const { agentId } = await seedTaskAgentFlowFacadeFixture(database, { root, projectId: fixture.projectId,
    flowId: fixture.flowId, triggers: ["flow"] });
  const flowId = await seedInstalledFixtureFlow(database, fixture, {
    schemaVersion: 1, name: "Qualification control workload",
    nodes: [{ id: "work", type: "ai_coding", settings: { agent: agentId },
      action: { prompt: controlProbePrompt }, transitions: { success: "done" } }],
  });
  const taskIds = Array.from({ length: samplesPerMode * 2 }, () => randomUUID());
  await database.pool.query(
    `INSERT INTO tasks(id,project_id,number,title,prompt,flow_id)
      VALUES ($1,$2,9,$3,'Publish one frozen asset',$4)`,
    [randomUUID(), fixture.projectId, bulkAssetTaskTitle, bulkFlowId],
  );
  await database.pool.query(
    `INSERT INTO tasks(id,project_id,number,title,prompt,flow_id)
      SELECT probe.id,$2,probe.ordinality + 100,'Transfer control probe '||probe.ordinality,'Request input then wait for cancellation',$3
      FROM unnest($1::text[]) WITH ORDINALITY AS probe(id,ordinality)`,
    [taskIds, fixture.projectId, flowId],
  );
  return taskIds;
}

export async function seedUngrantedProjectTask(database: StartedPostgresTestDb, fixture: TaskLaunchFixture): Promise<string> {
  const projectId = randomUUID();
  const taskId = randomUUID();
  const flowId = randomUUID();
  await database.pool.query(
    `INSERT INTO projects (id,slug,name,repo_path,repo_url,task_key)
     SELECT $1,$1,'Ungranted project',repo_path || '-ungranted',repo_url,'UNGRT' FROM projects WHERE id=$2`,
    [projectId, fixture.projectId],
  );
  await database.pool.query(
    `INSERT INTO flows (id,project_id,flow_ref_id,source,version,installed_path,manifest,schema_version,enabled_revision_id,enablement_state,trust_status)
     SELECT $1,$2,flow_ref_id,source,version,installed_path,manifest,schema_version,enabled_revision_id,enablement_state,trust_status
     FROM flows WHERE id=$3`, [flowId, projectId, fixture.flowId],
  );
  await database.pool.query(
    `INSERT INTO tasks (id,project_id,number,title,prompt,flow_id) VALUES ($1,$2,1,'Ungranted task','Scope control',$3)`,
    [taskId, projectId, flowId],
  );
  return taskId;
}

export async function submitInstalledRun(
  page: Page, projectId: string, title: string, pinnedHostLabel?: string,
): Promise<TaskLaunchV2Receipt> {
  await page.goto(`/projects/${projectId}`, { waitUntil: "domcontentloaded" });
  const launchOptionsStatuses: string[] = [];
  const onLaunchOptionsResponse = (result: { request(): { method(): string }; url(): string; status(): number }): void => {
    if (new URL(result.url()).pathname === "/api/runs/launch-options")
      launchOptionsStatuses.push(`${result.request().method()} ${result.status()}`);
  };
  page.on("response", onLaunchOptionsResponse);
  try {
    const launchButton = page.getByRole("region", { name: "Task board", exact: true })
      .getByText(title, { exact: true }).locator("xpath=ancestor::article")
      .getByRole("button", { name: "Launch", exact: true });
    const dialog = page.getByTestId("task-launch-dialog");
    // The board enables Launch after hydration. Keyboard activation stays on
    // the selected card even when the configuration banner shifts its position.
    await expect(launchButton).toBeEnabled({ timeout: 15_000 });
    await launchButton.press("Enter");
    await expect(dialog).toBeVisible({ timeout: 15_000 });
    if (pinnedHostLabel) {
      const selector = dialog.getByRole("button", { name: /\bSupervisor$/u });
      await expect(selector).toBeVisible({ timeout: 15_000 });
      await selector.click();
      await page.getByRole("option", { name: pinnedHostLabel, exact: true }).click();
    }
    const submitButton = dialog.getByRole("button", { name: "Launch", exact: true });
    try {
      await expect(submitButton).toBeEnabled({ timeout: 45_000 });
    } catch (error) {
      const dialogText = await dialog.innerText().catch(() => "<unreadable>");
      throw new Error(
        `Launch button did not become enabled for "${title}" (launch-options: ${launchOptionsStatuses.join(", ") || "none"}; dialog: ${dialogText.replace(/\s+/gu, " ").trim()})`,
        { cause: error },
      );
    }
    const response = page.waitForResponse((result) => result.request().method() === "POST" &&
      new URL(result.url()).pathname === "/api/task-launch-intents", { timeout: 45_000 });
    void response.catch(() => undefined);
    await submitButton.click();
    const submitted = await response;
    assert.equal(submitted.status(), 202, await submitted.text());
    return taskLaunchV2ReceiptSchema.parse(await submitted.json());
  } finally {
    page.off("response", onLaunchOptionsResponse);
  }
}

export async function waitForOccupiedSlot(database: StartedPostgresTestDb, requestId: string, hostId: string): Promise<string> {
  const occupied = async () => (await database.pool.query<{ run_id: string; execution_host_id: string }>(
    `SELECT intent.run_id, assignment.execution_host_id
       FROM task_launch_intents intent JOIN runs run ON run.id=intent.run_id AND run.status='Running'
       JOIN execution_assignments assignment ON assignment.id=run.execution_assignment_id AND assignment.state='active'
       JOIN execution_commands command ON command.execution_assignment_id=assignment.id AND command.kind='workspace.run'
       WHERE intent.id=$1 AND command.state='accepted'`, [requestId],
  )).rows[0];
  try {
    await expect.poll(occupied, { timeout: 45_000 }).toMatchObject({ execution_host_id: hostId });
    const owner = await occupied();
    assert(owner);
    return owner.run_id;
  } catch (error) {
    return reportInstalledRunFailure(database, requestId, hostId, error);
  }
}

async function reportInstalledRunFailure(
  database: StartedPostgresTestDb, requestId: string, hostId: string, error: unknown,
): Promise<never> {
  try {
    const { rows } = await database.pool.query(`
      SELECT request.state AS request_state, intent.state, intent.reason, intent.preparation_phase,
        intent.dispatch_committed_at, run.id AS run_id, run.status AS run_status,
        assignment.execution_host_id, assignment.state AS assignment_state,
        lease.mode AS delivery_mode, lease.generation AS delivery_generation,
        command.kind, command.state AS command_state, command.attempts, command.transport_state,
        command.application_state, command.next_attempt_at,
        COALESCE(command.last_error->>'reason', command.last_error->'details'->>'reason') AS command_reason,
        command.last_error->>'code' AS command_code
      FROM task_launch_requests request LEFT JOIN task_launch_intents intent USING (id)
      LEFT JOIN runs run ON run.id = intent.run_id
      LEFT JOIN execution_assignments assignment ON assignment.id = run.execution_assignment_id
      LEFT JOIN execution_host_delivery lease ON lease.host_id = assignment.execution_host_id AND lease.closed_at IS NULL
      LEFT JOIN execution_commands command ON command.run_id = run.id
      WHERE request.id = $1 ORDER BY command.created_at, command.id
    `, [requestId]);
    console.log(JSON.stringify({ event: "stage-d-installed-run-state", requestId, hostId, rows }));
  } catch (diagnosticError) {
    throw new AggregateError([error, diagnosticError], "Installed Run check and diagnostics failed");
  }
  throw error;
}

export async function startQueuedInstalledRun(page: Page, projectId: string): Promise<string> {
  const receipt = await submitInstalledRun(page, projectId, taskTitle);
  assert.equal(receipt.kind, "pendingSource");
  assert.equal(receipt.placement.kind, "anyEligible");
  await expect(page.getByTestId("task-launch-dialog").getByText("Queued · waiting for repository verification")).toBeVisible();
  return receipt.requestId;
}

export async function approveInstalledHost(
  page: Page,
  projectId: string,
  hostId: string,
  origin: string,
  slug = projectId,
): Promise<void> {
  const settingsPath = `/api/projects/${encodeURIComponent(slug)}/settings/execution-host/v2`;
  const settings = await page.request.get(settingsPath);
  assert.equal(settings.status(), 200, await settings.text());
  const binding = await settings.json();
  const host = binding.bindings.find((row: { hostId: string }) => row.hostId === hostId);
  assert(host, "The enrolled host must appear in project settings");
  const approval = await page.request.patch(settingsPath, {
    headers: { origin, "if-match": settings.headers().etag },
    data: { kind: "approveBinding", binding: {
      hostId, repositoryId: projectId, sourceRevision: host.sourceRevision,
    } },
  });
  assert.equal(approval.status(), 200, await approval.text());
}

export async function verifyInstalledRun(
  page: Page, database: StartedPostgresTestDb, requestId: string, hostId: string,
): Promise<string> {
  const status = async () => {
    const response = await page.request.get(`/api/task-launch-intents/${requestId}`, {
      headers: { accept: TASK_LAUNCH_V2_MEDIA_TYPE },
    });
    assert.equal(response.status(), 200, await response.text());
    const receipt = taskLaunchV2ReceiptSchema.parse(await response.json());
    if (receipt.kind !== "pendingSource" && receipt.kind !== "accepted" && receipt.kind !== "bound")
      throw new Error(`Queued Run ended in ${receipt.kind} (${receipt.reason})`);
    return receipt;
  };
  try {
    await expect.poll(status, { timeout: 45_000 }).toMatchObject({ kind: "bound", actualExecutionHostId: hostId, runId: expect.any(String) });
    const receipt = await status();
    assert(receipt.kind === "bound" && receipt.runId, "Expected the original request to bind its Run");
    const { runId } = receipt;
    const workload = async () => {
      await status();
      return (await database.pool.query<{ status: string; execution_host_id: string; command_state: string | null }>(
        `SELECT run.status, assignment.execution_host_id, command.state AS command_state
         FROM runs run JOIN execution_assignments assignment ON assignment.run_id=run.id
         LEFT JOIN execution_commands command ON command.run_id=run.id AND command.kind='workspace.run'
         WHERE run.id=$1`, [runId],
      )).rows;
    };
    // Allow the 60-second production sweep to reconcile a retained receipt
    // when process-group quiescence was temporarily unconfirmed at exit.
    await expect.poll(workload, { timeout: 150_000 }).toEqual([
      expect.objectContaining({ status: "Review", execution_host_id: hostId, command_state: "succeeded" }),
    ]);
    const duplicates = await database.pool.query(
      `SELECT target_session_id FROM execution_commands
       WHERE run_id=$1 AND kind='runtime_object.upload'
       GROUP BY target_session_id HAVING count(*) > 1`, [runId],
    );
    assert.equal(duplicates.rows.length, 0, "Concurrent workers must not duplicate frozen input publication");
    const dialog = page.getByTestId("task-launch-dialog");
    await expect(dialog.getByText(/^Assigned supervisor:/u)).toBeVisible();
    await expect(dialog.getByRole("link", { name: "Open Run" })).toHaveAttribute("href", `/runs/${runId}`);
    return runId;
  } catch (error) {
    return reportInstalledRunFailure(database, requestId, hostId, error);
  }
}

export async function verifyInstalledRunDiff(page: Page, runId: string): Promise<string> {
  const response = await page.request.get(`/api/runs/${runId}/diff?scope=run&raw=1`);
  assert.equal(response.status(), 200, response.ok() ? undefined : await response.text());
  const body: { diff?: string } = await response.json();
  assert(typeof body.diff === "string", "Expected the enrolled workload's tracked diff through Web");
  assert.equal(body.diff.split("\n").filter((line) => line === `+${proofOutput}`).length, 1,
    "Expected exactly one tracked change by the enrolled workload");
  return body.diff;
}
