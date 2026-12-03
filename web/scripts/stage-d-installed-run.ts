import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect, type Page } from "@playwright/test";

import { TASK_LAUNCH_V2_MEDIA_TYPE, taskLaunchV2ReceiptSchema, type TaskLaunchV2Receipt } from "@/lib/tasks/launch-v2-receipt";
import { seedTaskLaunchFixture } from "../test-support/task-launch-admission";
import { git } from "../test-support/git-fixture";
import type { StartedPostgresTestDb } from "../test-support/pg-container";

const exec = promisify(execFile);
const taskTitle = "Queued before enrollment";
export const pollingTaskTitle = "Run after HTTPS fallback";
const proofFile = "stage-d-proof.txt";
const proofOutput = "Written by the enrolled supervisor";

export async function prepareInstalledRun(
  database: StartedPostgresTestDb,
  root: string,
  releaseDir: string,
  hostKey: string,
) {
  const main = join(releaseDir, "supervisor/dist/main.js");
  const { stdout } = await exec(process.execPath, [main, "--release-info"]);
  const manifest: { release: string; buildId: string } = JSON.parse(stdout);
  assert(manifest.release && manifest.buildId, "Expected an identified supervisor artifact");
  const workloadRoot = join(root, "workload");
  const socketPath = join(root, "workload.sock");
  await mkdir(workloadRoot);
  const fixture = await seedTaskLaunchFixture(database, workloadRoot, `printf '%s\\n' '${proofOutput}' > ${proofFile}`);
  await writeFile(join(fixture.repo, proofFile), "Before the Run\n");
  await git(fixture.repo, "add", proofFile);
  await git(fixture.repo, "commit", "-qm", "Record initial tracked fixture");
  const locator = "https://maister-stage-d.example.test/qualified.git";
  const gitConfig = join(workloadRoot, ".gitconfig");
  await exec("git", ["config", "--file", gitConfig, `url.file://${fixture.repo}.insteadOf`, locator]);
  await database.pool.query(
    "UPDATE projects SET repo_url=$1,repo_path=$2,execution_host_auto_placement=true WHERE id=$3",
    [locator, join(root, "absent-web-checkout"), fixture.projectId],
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
  const fixtureAdapter = fileURLToPath(new URL("../../supervisor/test/fixtures/mock-acp-compatibility.mjs", import.meta.url));
  const adapter = join(workloadRoot, "opencode");
  await writeFile(adapter, [
    "#!/usr/bin/env node",
    "if (process.argv.includes('--version')) { console.log('opencode fixture 1.0.0'); } else {",
    "process.argv.push('--named-runner-access');",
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
  await exec(process.execPath, [
    join(dirname(main), "smoke-acp-adapter.mjs"), "--runner", runner,
    "--cache", join(runtimeRoot, "adapter-smoke-cache.json"), "opencode",
  ], { env });

  // Mirror the service's descriptor activation on a disposable local account.
  const activate = [
    "import os, socket, sys",
    "listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)",
    "listener.bind(sys.argv[1])",
    "os.chmod(sys.argv[1], 0o600)",
    "listener.listen(128)",
    "fd = listener.fileno()",
    "if fd != 3: os.dup2(fd, 3)",
    "os.set_inheritable(3, True)",
    "os.environ.update(LISTEN_PID=str(os.getpid()), LISTEN_FDS='1', LISTEN_FDNAMES='maister-workload')",
    "os.execv(sys.argv[2], sys.argv[2:])",
  ].join("\n");
  return {
    fixture, manifest, main, socketPath, env, workloadCommand: [
      "python3", "-c", activate, socketPath, process.execPath, main, "--workload-socket",
    ],
  };
}

export type InstalledRunFixture = Awaited<ReturnType<typeof prepareInstalledRun>>;

export async function submitInstalledRun(page: Page, projectId: string, title: string): Promise<TaskLaunchV2Receipt> {
  await page.goto(`/projects/${projectId}`);
  await page.getByRole("region", { name: "Task board", exact: true })
    .getByText(title, { exact: true }).locator("xpath=ancestor::article")
    .getByRole("button", { name: "Launch", exact: true }).click();
  const dialog = page.getByTestId("task-launch-dialog");
  const response = page.waitForResponse((result) => result.request().method() === "POST" &&
    new URL(result.url()).pathname === "/api/task-launch-intents");
  await dialog.getByRole("button", { name: "Launch", exact: true }).click();
  const submitted = await response;
  assert.equal(submitted.status(), 202, await submitted.text());
  return taskLaunchV2ReceiptSchema.parse(await submitted.json());
}

export async function startQueuedInstalledRun(page: Page, projectId: string): Promise<string> {
  const receipt = await submitInstalledRun(page, projectId, taskTitle);
  assert.equal(receipt.kind, "pendingSource");
  assert.equal(receipt.placement.kind, "anyEligible");
  await expect(page.getByTestId("task-launch-dialog").getByText("Queued · waiting for repository verification")).toBeVisible();
  return receipt.requestId;
}

export async function approveInstalledHost(page: Page, projectId: string, hostId: string, origin: string): Promise<void> {
  const settingsPath = `/api/projects/${projectId}/settings/execution-host/v2`;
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
    await expect.poll(workload, { timeout: 45_000 }).toEqual([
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
    const { rows } = await database.pool.query(`
      SELECT request.state AS request_state, intent.state, intent.reason, intent.preparation_phase,
        run.status AS run_status, command.kind, command.state AS command_state,
        COALESCE(command.last_error->>'reason', command.last_error->'details'->>'reason') AS command_reason,
        command.last_error->>'code' AS command_code
      FROM task_launch_requests request LEFT JOIN task_launch_intents intent USING (id)
      LEFT JOIN runs run ON run.id = intent.run_id
      LEFT JOIN execution_commands command ON command.run_id = run.id
      WHERE request.id = $1
    `, [requestId]);
    console.log(JSON.stringify({ installedRunState: rows }));
    throw error;
  }
}

export async function verifyInstalledRunDiff(page: Page, runId: string): Promise<string> {
  const response = await page.request.get(`/api/runs/${runId}/diff?scope=run&raw=1`);
  assert.equal(response.status(), 200, response.ok() ? undefined : await response.text());
  const body: { diff?: string } = await response.json();
  assert(body.diff?.includes(`+${proofOutput}`), "Expected the enrolled workload's tracked change through Web");
  return body.diff;
}
