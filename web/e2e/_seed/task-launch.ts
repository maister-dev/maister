import type { Page, Response } from "@playwright/test";
import type { TaskLaunchReceipt } from "@/lib/tasks/launch-types";

import { randomUUID } from "node:crypto";

import { expect } from "@playwright/test";

import { singleValue } from "./db";

type TaskLaunchBinding = Readonly<{
  intentId: string;
  taskId: string;
  state: string;
  reason: string | null;
  runId: string | null;
  runTaskId: string | null;
  runIntentId: string | null;
}>;

/** A browser decision accepts one intent; its nullable Run is not evidence of model dispatch. */
export async function readTaskLaunchReceipt(
  response: Response,
  expectedPath = "/api/task-launch-intents",
): Promise<TaskLaunchReceipt> {
  expect(new URL(response.url()).pathname).toBe(expectedPath);
  expect(response.request().method()).toBe("POST");
  expect(response.status()).toBe(202);
  const request: Readonly<{ taskId?: unknown }> = response
    .request()
    .postDataJSON();
  const receipt: TaskLaunchReceipt = await response.json();

  expect(typeof request.taskId).toBe("string");
  expect(receipt).toMatchObject({
    schemaVersion: 1,
    intentId: expect.any(String),
    taskId: request.taskId,
    basis: "manual",
    stateVersion: expect.any(Number),
    settingsDigest: expect.any(String),
  });
  expect(response.headers().location).toBe(
    `/api/task-launch-intents/${receipt.intentId}`,
  );

  return receipt;
}

/** Runtime scenarios follow the exact durable association, never the latest Run of a task. */
export async function waitForTaskLaunchRun(
  receipt: Pick<TaskLaunchReceipt, "intentId" | "taskId">,
): Promise<string> {
  const load = (): Promise<TaskLaunchBinding | null> =>
    singleValue<TaskLaunchBinding>(
      `SELECT json_build_object(
       'intentId', i.id, 'taskId', i.task_id, 'state', i.state, 'reason', i.reason,
       'runId', i.run_id, 'runTaskId', r.task_id, 'runIntentId', r.task_launch_intent_id
     ) AS value FROM task_launch_intents i
     LEFT JOIN runs r ON r.id=i.run_id WHERE i.id=$1`,
      [receipt.intentId],
    );
  const expected = {
    intentId: receipt.intentId,
    taskId: receipt.taskId,
    runId: expect.any(String),
    runTaskId: receipt.taskId,
    runIntentId: receipt.intentId,
  };

  await expect.poll(load, { timeout: 30_000 }).toMatchObject(expected);
  const binding = await load();

  expect(binding).toMatchObject(expected);
  if (!binding?.runId) throw new Error("Accepted task launch has no bound Run");

  return binding.runId;
}

/** Start the assigned primary with the server's current preview, tracking only its accepted receipt. */
export async function launchAssignedTask(page: Page, taskId: string): Promise<string> {
  const options = await page.request.get("/api/task-launch-intents/options", {
    params: { taskId },
  });

  expect(options.status(), await options.text()).toBe(200);
  const preview: { taskRevision: number; settingsToken: string } = await options.json();
  const accepted = await page.request.post("/api/task-launch-intents", {
    headers: { "Idempotency-Key": randomUUID(), Origin: new URL(options.url()).origin },
    data: {
      taskId,
      expectedTaskRevision: preview.taskRevision,
      expectedSettingsToken: preview.settingsToken,
    },
  });

  expect(accepted.status(), await accepted.text()).toBe(202);
  const receipt: TaskLaunchReceipt = await accepted.json();

  expect(receipt).toMatchObject({ taskId, intentId: expect.any(String), basis: "manual" });
  return waitForTaskLaunchRun(receipt);
}

/** Recover a lost correction reply by replaying the same reviewed request and session. */
export async function readReturnLaunchReceipt(
  page: Page,
  response: Response,
): Promise<TaskLaunchReceipt> {
  expect(response.status()).toBe(201);
  const submitted = response.request();
  const key = await submitted.headerValue("Idempotency-Key");

  if (!key) throw new Error("Return omitted its idempotency key");
  const replay = await page.request.post(submitted.url(), {
    headers: { "Idempotency-Key": key, Origin: new URL(page.url()).origin },
    data: submitted.postDataJSON(),
  });

  expect(replay.status(), await replay.text()).toBe(200);
  const result: { kind: string; receipt: TaskLaunchReceipt } = await replay.json();

  expect(result).toMatchObject({
    kind: "replayed",
    receipt: { intentId: expect.any(String), taskId: expect.any(String), basis: "manual" },
  });

  return result.receipt;
}
