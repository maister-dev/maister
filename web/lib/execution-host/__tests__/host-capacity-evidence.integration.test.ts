// A released assignment keeps its host slot until the host proves that its
// sessions stopped. An exit that arrives after the release is ingested as
// `stale_epoch` and the lifecycle projector leaves the incarnation open, so the
// exit event itself has to settle the slot.
import type { Db } from "../db";

import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";

import { mintAssignment, releaseAssignmentForRun } from "../assignments";
import { ingestRuntimeEvent } from "../events/ingest";
import { projectCanonicalSessionLifecycle } from "../events/lifecycle-projector";
import { assertCapacityOwnerQuiescent } from "../host-capacity";

import {
  executionHostSlotReservations,
  runs,
  runSessionIncarnations,
} from "@/lib/db/schema";
import {
  seedLocalHost,
  seedProject,
  seedRun,
} from "@/test-support/execution-host-seed";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let database: StartedPostgresTestDb;
let db: Db;

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "host_capacity_evidence",
  });
  db = database.db;
}, 180_000);

afterAll(async () => {
  await database?.stop();
});

it("frees a released slot once the host reports the session exited late", async () => {
  const projectId = await seedProject(database.db);
  const runId = await seedRun(database.db, {
    projectId,
    runKind: "flow",
    status: "Running",
    executionDataPlaneMode: "canonical_events_v1",
  });
  const host = await seedLocalHost(database.db);
  const assignment = await db.transaction((tx) =>
    mintAssignment(tx, { runId, hostId: host.id, reason: "launch" }),
  );

  await db
    .update(runs)
    .set({ executionAssignmentId: assignment.id })
    .where(eq(runs.id, runId));
  await db
    .insert(executionHostSlotReservations)
    .values({ assignmentId: assignment.id });
  const streamId = randomUUID();
  const hostSessionId = randomUUID();
  const envelope = (
    sequence: string,
    fields: Record<string, unknown>,
  ): Record<string, unknown> => ({
    envelopeVersion: 1,
    eventId: randomUUID(),
    hostKey: host.hostKey,
    hostBootId: randomUUID(),
    streamId,
    sequence,
    runId,
    assignmentId: assignment.id,
    assignmentEpoch: assignment.epoch,
    hostSessionId,
    occurredAt: "2026-12-13T19:43:40.528Z",
    ...fields,
  });
  const incarnationState = async () =>
    (
      await db
        .select({ state: runSessionIncarnations.state })
        .from(runSessionIncarnations)
        .where(eq(runSessionIncarnations.runId, runId))
    ).map((row) => row.state);

  await ingestRuntimeEvent({
    db,
    executionHostId: host.id,
    envelope: envelope("0", {
      eventType: "session.created",
      payloadSchema: "maister.session.created.v1",
      payload: {
        sessionName: "planning",
        adapter: "claude",
        acpSessionId: hostSessionId,
      },
    }),
  });
  await projectCanonicalSessionLifecycle({ db, runId });
  expect(await incarnationState()).toEqual(["active"]);

  await releaseAssignmentForRun(db, runId, "host-capacity-evidence-test");
  await expect(assertCapacityOwnerQuiescent(db, runId)).rejects.toMatchObject({
    details: { reason: "execution_host_quiescence_pending" },
  });

  const exited = await ingestRuntimeEvent({
    db,
    executionHostId: host.id,
    envelope: envelope("1", {
      eventType: "session.exited",
      payloadSchema: "maister.session.exited.v1",
      payload: { exitCode: 0, reason: "intentional" },
    }),
  });

  expect(exited).toMatchObject({ disposition: "stale_epoch" });
  await projectCanonicalSessionLifecycle({ db, runId });
  expect(await incarnationState()).toEqual(["active"]);
  await expect(
    assertCapacityOwnerQuiescent(db, runId),
  ).resolves.toBeUndefined();
});
