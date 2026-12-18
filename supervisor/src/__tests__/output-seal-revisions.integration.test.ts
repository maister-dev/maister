import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";

import { deterministicRevisionObjectId } from "../runtime-objects";
import {
  adoptDirectory,
  bootHost,
  cleanupRuntimeRoot,
  completePrompt,
  envelope,
  postJson,
  type BootedHost,
} from "./_fixtures/boot-host";

const booted: BootedHost[] = [];

afterEach(async () => {
  for (const host of booted.splice(0)) {
    const root = host.runtimeRoot;
    await host.stop();
    await cleanupRuntimeRoot(root);
  }
});

describe("Phase 4 sealMode report_all and immutable sealOutputRevision", () => {
  it("IT-AOV-07 reports partial missing outputs without throwing, seals immutable revision on live rewrite, and returns already_sealed when unchanged", async () => {
    const host = await bootHost({ fixtureArgs: ["--hang"] });
    booted.push(host);
    const fence = {
      hostKey: host.hostState.hostKey,
      assignmentId: randomUUID(),
      assignmentEpoch: 1,
      runId: `run-${randomUUID().slice(0, 8)}`,
    };
    const workspaceId = await adoptDirectory(host, fence);
    const docId = randomUUID();
    const reviewId = randomUUID();

    const created = await postJson(
      `${host.url}/sessions`,
      envelope("session.create", fence, {
        executionWorkspaceId: workspaceId,
        stepId: "plan",
        executor: { agent: "claude", model: "claude-sonnet-4-6" },
        sealMode: "report_all",
        outputObjects: [
          {
            objectId: docId,
            kind: "plan_review",
            logicalName: "plan-document.md",
            mimeType: "text/markdown",
            generation: 1,
            retentionClass: "run",
            envName: "MAISTER_PLAN_DOCUMENT_FILE",
          },
          {
            objectId: reviewId,
            kind: "plan_review",
            logicalName: "plan-review.json",
            mimeType: "application/json",
            generation: 1,
            retentionClass: "run",
            envName: "MAISTER_PLAN_REVIEW_FILE",
          },
        ],
      }),
    );
    expect(created.status).toBe(201);
    const sessionId = String(created.body.sessionId);

    const docRow = host.hostState.getRuntimeObject(docId)!;
    const reviewRow = host.hostState.getRuntimeObject(reviewId)!;
    expect(docRow.producerPath).toBeTruthy();
    expect(reviewRow.producerPath).toBeTruthy();

    // Turn 1: agent writes only plan-review.json (invalid v1) and omits plan-document.md.
    await writeFile(reviewRow.producerPath!, '{"broken":true}', "utf8");
    const cmd1 = randomUUID();
    const p1 = await completePrompt(
      host,
      sessionId,
      envelope("session.prompt", fence, { stepId: "plan", prompt: "turn 1" }, cmd1),
    );
    expect(p1.status).toBe(200);
    const o1 = p1.body.runtimeObjectOutcomes as Array<Record<string, unknown>>;
    expect(o1).toEqual([
      expect.objectContaining({ objectId: docId, status: "missing" }),
      expect.objectContaining({
        objectId: reviewId,
        status: "sealed",
        metadata: expect.objectContaining({ objectId: reviewId, state: "available" }),
      }),
    ]);
    expect((p1.body.runtimeObjects as Array<Record<string, unknown>>)).toHaveLength(1);
    const v1Bytes = await readFile(reviewRow.privatePath, "utf8");
    expect(v1Bytes).toBe('{"broken":true}');

    // Turn 2: agent creates plan-document.md AND rewrites plan-review.json with v2 in the same live session.
    await writeFile(docRow.producerPath!, "# Plan\n", "utf8");
    await writeFile(reviewRow.producerPath!, '{"schemaVersion":1,"fixed":true}', "utf8");
    const cmd2 = randomUUID();
    const p2 = await completePrompt(
      host,
      sessionId,
      envelope("session.prompt", fence, { stepId: "plan", prompt: "turn 2" }, cmd2),
    );
    expect(p2.status, JSON.stringify(p2.body)).toBe(200);
    const expectedRevId = deterministicRevisionObjectId(reviewId, cmd2);
    const o2 = p2.body.runtimeObjectOutcomes as Array<Record<string, unknown>>;
    expect(o2).toEqual([
      expect.objectContaining({ objectId: docId, status: "sealed" }),
      expect.objectContaining({
        objectId: reviewId,
        status: "revision_sealed",
        revisionObjectId: expectedRevId,
        metadata: expect.objectContaining({ objectId: expectedRevId, state: "available" }),
      }),
    ]);
    // Original objectId remains immutable with v1 bytes; revisionObjectId holds v2 bytes.
    expect(await readFile(reviewRow.privatePath, "utf8")).toBe('{"broken":true}');
    const revRow = host.hostState.getRuntimeObject(expectedRevId)!;
    expect(revRow.state).toBe("available");
    expect(await readFile(revRow.privatePath, "utf8")).toBe('{"schemaVersion":1,"fixed":true}');

    // Turn 3: agent leaves both producer files untouched -> both return already_sealed without creating new revisions.
    const cmd3 = randomUUID();
    const p3 = await completePrompt(
      host,
      sessionId,
      envelope("session.prompt", fence, { stepId: "plan", prompt: "turn 3" }, cmd3),
    );
    expect(p3.status).toBe(200);
    const o3 = p3.body.runtimeObjectOutcomes as Array<Record<string, unknown>>;
    expect(o3).toEqual([
      expect.objectContaining({ objectId: docId, status: "already_sealed" }),
      expect.objectContaining({
        objectId: reviewId,
        status: "already_sealed",
        revisionObjectId: expectedRevId,
      }),
    ]);
    expect(
      host.hostState.getRuntimeObject(deterministicRevisionObjectId(reviewId, cmd3)),
    ).toBeNull();
  });

  it("keeps default fail_fast behavior unchanged when sealMode is omitted", async () => {
    const host = await bootHost({ fixtureArgs: ["--hang"] });
    booted.push(host);
    const fence = {
      hostKey: host.hostState.hostKey,
      assignmentId: randomUUID(),
      assignmentEpoch: 1,
      runId: `run-${randomUUID().slice(0, 8)}`,
    };
    const workspaceId = await adoptDirectory(host, fence);
    const docId = randomUUID();
    const created = await postJson(
      `${host.url}/sessions`,
      envelope("session.create", fence, {
        executionWorkspaceId: workspaceId,
        stepId: "plan",
        executor: { agent: "claude", model: "claude-sonnet-4-6" },
        outputObjects: [
          {
            objectId: docId,
            kind: "plan_review",
            logicalName: "plan-document.md",
            mimeType: "text/markdown",
            generation: 1,
            retentionClass: "run",
            envName: "MAISTER_PLAN_DOCUMENT_FILE",
          },
        ],
      }),
    );
    expect(created.status).toBe(201);
    const p1 = await completePrompt(
      host,
      String(created.body.sessionId),
      envelope("session.prompt", fence, { stepId: "plan", prompt: "turn 1" }),
    );
    expect(p1.status).toBeGreaterThanOrEqual(400);
    expect(p1.body.runtimeObjectOutcomes).toBeUndefined();
  });
});
