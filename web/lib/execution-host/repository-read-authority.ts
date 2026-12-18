import "server-only";
import type { Db } from "./db";
import type { ExecutionHostReadResult } from "../../../runtime/execution-host-reads";
import type {
  RepositoryRead,
  RepositorySelection,
} from "../../../runtime/repository-read";

import { and, eq, isNull } from "drizzle-orm";
import pino from "pino";
import { permitsExecutionHostControl } from "../../../runtime/execution-host-control";
import {
  readRepositoryPage,
  readRepositoryRange,
  readRepositoryRequest,
} from "../../../runtime/repository-read";
import { executionHostProjectGrants as grants } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { lockProjectRepositoryReadGrant } from "@/lib/project-action-authority";
import { assertAddressedScratchBaseVisible } from "@/lib/scratch-runs/project-git-visibility";
import { readActiveDeliveryLease } from "./enrollment/session-lease";
import { requireAppliedProjectBinding } from "./project-binding-authority";

const log = pino({ name: "project-repository-read" });
export type RepositoryReader = Pick<
  RepositorySelection,
  "hostId" | "projectId" | "ref" | "commit"
> &
  Readonly<{ actorId: string }>;

export function revoked(): never {
  throw new MaisterError(
    "UNAUTHORIZED",
    "The repository selection is no longer authorized",
    { details: { reason: "source_access_revoked" } },
  );
}
export function invalidRepositoryReply(): never {
  throw new MaisterError(
    "ACP_PROTOCOL",
    "The repository response does not match the pinned representation",
  );
}
async function authorizedSource(
  db: Db,
  { actorId, projectId, hostId, ref, commit }: RepositoryReader,
) {
  if (!(await lockProjectRepositoryReadGrant(db, projectId, actorId)))
    revoked();
  await assertAddressedScratchBaseVisible({
    db,
    projectId,
    viewerUserId: actorId,
    baseBranch: ref,
  });
  const [grant] = await db
    .select({
      revision: grants.revision,
      generation: grants.bindingAckGeneration,
    })
    .from(grants)
    .where(
      and(
        eq(grants.hostId, hostId),
        eq(grants.projectId, projectId),
        isNull(grants.revokedAt),
      ),
    )
    .for("share");
  const lease = await readActiveDeliveryLease(db, hostId);
  if (!grant || !lease || grant.generation !== lease.generation) revoked();
  const binding = await requireAppliedProjectBinding(db, hostId, projectId);
  if (grant.revision.toString() !== binding.revision) revoked();
  const selection: RepositorySelection = {
    projectId,
    hostId,
    ref,
    commit,
    storeId: lease.storeId,
    grantRevision: binding.revision,
    sourceRevision: binding.sourceRevision,
  };
  return { lease, selection };
}

export async function repositorySelection(db: Db, owner: RepositoryReader) {
  return db.transaction(
    async (tx) => (await authorizedSource(tx, owner)).selection,
  );
}

export async function requireRepositoryRead(
  db: Db,
  hostId: string,
  request: RepositoryRead,
) {
  const parsed = readRepositoryRequest(request.operation, request.arguments);
  const [actorId, q] = parsed.arguments;
  if (q.hostId !== hostId || Buffer.byteLength(JSON.stringify(parsed)) > 3968)
    revoked();
  const { lease, selection } = await authorizedSource(db, { actorId, ...q });
  if (
    selection.storeId !== q.storeId ||
    selection.grantRevision !== q.grantRevision ||
    selection.sourceRevision !== q.sourceRevision ||
    !permitsExecutionHostControl(lease.effectiveOperations, parsed)
  )
    revoked();
  log.debug(
    {
      projectId: q.projectId,
      hostId,
      commit: q.commit,
      operation: parsed.operation,
      sourceRevision: q.sourceRevision,
    },
    "authorized repository selection",
  );
  return lease;
}

export function parseRepositoryPage(body: unknown) {
  try {
    return readRepositoryPage(body);
  } catch {
    invalidRepositoryReply();
  }
}

export function parseRepositoryRange(body: unknown) {
  try {
    return readRepositoryRange(body);
  } catch {
    invalidRepositoryReply();
  }
}

export function checkRepositoryReply(
  request: RepositoryRead,
  result: ExecutionHostReadResult,
): void {
  if (result.status !== 200) {
    if (result.status === 403) revoked();
    if (result.status === 413)
      throw new MaisterError(
        "PRECONDITION",
        "Repository selection exceeds the read limit",
        { details: { reason: "source_limit_exceeded" } },
      );
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "The selected host could not read the repository",
      { details: { reason: "source_unavailable", status: result.status } },
    );
  }
  if (request.operation !== "readRepositoryBlob") {
    const page = parseRepositoryPage(result.body);
    if (
      page.commit !== request.arguments[1].commit ||
      (page.cursor && page.cursor === request.arguments[1].cursor)
    )
      invalidRepositoryReply();
    return;
  }
  const range = parseRepositoryRange(result.body);
  const q = request.arguments[1];
  if (
    range.offset !== q.offset ||
    range.length !== Math.min(q.size, range.byteLength - q.offset) ||
    (q.offset > 0 &&
      (q.objectId !== range.objectId ||
        q.generation !== range.generation ||
        q.byteLength !== range.byteLength ||
        q.etag !== range.etag ||
        q.representation !== range.representation))
  )
    invalidRepositoryReply();
}
