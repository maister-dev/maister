import "server-only";

import type { Db } from "./db";
import type { ModelProbe } from "../../../runtime/project-runner-probe";
import type { SupervisorModelCatalog } from "@/lib/supervisor-client";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { readModels } from "../../../runtime/project-runner-probe";
import { MaisterError, isMaisterError } from "@/lib/errors";
import { transportForSelectedHostId } from "./default-transport";
import {
  currentRunnerProbe,
  requireRunnerProbe,
} from "./project-runner-probes";
import {
  projectReadDigest,
  reserveReadWindow,
  settleInterruptedRead,
  readRepositoryObject,
} from "./repository-transfer";

export const projectModelQuery = z.strictObject({
  projectId: z.string().min(1).max(128),
  hostId: z.string().min(1).max(128),
  runnerId: z.string().min(1).max(128),
  runnerRevision: z.string().regex(/^[a-f0-9]{64}$/u),
  acknowledgeProviderCheck: z.literal(true),
});
const source = z.enum([
  "acp_probe",
  "agent_observed",
  "provider_api",
  "curated",
]);
const label = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^\x00-\x1f\x7f]+$/u);
const catalog = z.strictObject({
  models: z
    .array(
      z.strictObject({
        id: label,
        displayName: label.optional(),
        origins: z.array(source).min(1).max(4),
      }),
    )
    .max(4096),
  sources: z
    .array(
      z.strictObject({
        kind: source,
        status: z.enum(["ok", "skipped", "error"]),
        count: z.number().int().nonnegative().optional(),
      }),
    )
    .max(4),
  resolvedAt: z.string().datetime(),
  ttlSeconds: z.number().int().nonnegative(),
});
function unavailable(): never {
  throw new MaisterError(
    "EXECUTOR_UNAVAILABLE",
    "Model discovery requires a current approved runner on the selected host",
    { details: { reason: "host_readiness_probe_unavailable" } },
  );
}

export async function resolveProjectModels(
  db: Db,
  actorId: string,
  input: z.infer<typeof projectModelQuery>,
): Promise<SupervisorModelCatalog> {
  const { projectId, hostId, runnerId, runnerRevision } = input;
  const request = await db.transaction(async (tx) => {
    const { scope } = await currentRunnerProbe(tx, hostId, projectId, runnerId);
    if (scope.runnerRevision !== runnerRevision) unavailable();
    const probe: ModelProbe = {
      operation: "resolveProjectModels",
      arguments: [actorId, scope],
    };
    await requireRunnerProbe(tx, hostId, probe);
    return probe;
  });
  const transport = await transportForSelectedHostId(db, hostId);
  if (!transport.resolveProjectModels || !transport.transferProjectWindow)
    unavailable();
  const result = await transport.resolveProjectModels(request);
  if (result.status !== 200) unavailable();
  const object = readModels(request, result.body);
  const range = {
    ...object,
    generation: 1,
    offset: 0,
    etag: object.sha256,
    representation: object.sha256,
    length: object.byteLength,
    ticketId: randomUUID(),
  };
  await reserveReadWindow(db, request, range);
  try {
    const reply = await transport.transferProjectWindow({
      operation: "transferProjectWindow",
      arguments: [object.objectId, projectReadDigest(request), range.ticketId],
    });
    if (reply.status !== 204 || reply.body !== null) unavailable();
  } catch (error) {
    if (
      !isMaisterError(error) ||
      error.code !== "EXECUTOR_UNAVAILABLE" ||
      !(await settleInterruptedRead(db, request, range))
    )
      throw error;
  }
  const bytes = await db.transaction((tx) =>
    readRepositoryObject(tx, request, object.objectId),
  );
  return catalog.parse(
    JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes)),
  );
}
