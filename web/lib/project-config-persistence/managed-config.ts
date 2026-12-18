import "server-only";
import type { ConfigOperation, PersistenceDb } from "./store";
import type { ExportSnapshot } from "./projection";
import type {
  ManagedConfigScope,
  ManagedConfigSnapshot,
  ManagedPushSnapshot,
} from "./types";
import type {
  ConfigPreview,
  ConfigPushReview,
  ConfigStatus,
} from "./contracts";
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, isNull, ne, sql } from "drizzle-orm";
import { createTwoFilesPatch } from "diff";
import {
  configOperationDigest,
  configDestinationDigest,
  readConfigCommit,
  readConfigPush,
} from "../../../runtime/execution-host-project-operation";
import { registrationLocator } from "../../../runtime/execution-host-registration";
import { parseProjectConfig } from "@/lib/config";
import {
  projectConfigPersistOperations as commits,
  projectConfigPushIntents as pushes,
  projectHostOperations as ops,
  projects,
  executionHostProjectGrants as grants,
} from "@/lib/db/schema";
import { contentDigest, sha256 } from "@/lib/evaluations/digest";
import { MaisterError } from "@/lib/errors";
import { redactUrl } from "@/lib/repo-source";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import {
  previewManagedSource,
  readManagedRemote,
} from "@/lib/execution-host/managed-remotes";
import { databaseNow } from "@/lib/execution-host/enrollment/invitations";
import { readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import { requireAppliedProjectBinding } from "@/lib/execution-host/project-binding-authority";
import { conflict } from "@/lib/execution-host/project-operation-authority";
import { configAuthority } from "@/lib/execution-host/project-config-authority";
import {
  queueManagedRemote,
  queueProjectFetch,
} from "@/lib/execution-host/project-operations";
import { reconcileProjectOperation } from "@/lib/execution-host/project-operation-recovery";
import {
  projectPathExists,
  readProjectBlob,
} from "@/lib/execution-host/repository-read";
import { patchProjectManifest, MANIFEST_MAX_BYTES } from "./manifest";
import { CONFIG_DIFF_MAX_BYTES } from "./review-files";
import { readExportSnapshot } from "./projection";
import { findConfigOperation } from "./store";

type Push = typeof pushes.$inferSelect;
type Owner = { actorId: string; projectId: string };
const message = "chore(maister): persist project config";
function busy(): never {
  throw new MaisterError(
    "EXECUTOR_UNAVAILABLE",
    "Wait for the approved configuration checkout and retry this review.",
    { details: { reason: "operation_busy" } },
  );
}
async function authorize(db: PersistenceDb, owner: Owner) {
  await assertTaskLaunchUserAuthority(db, owner.projectId, owner.actorId, [
    "editSettings",
    "readRepoFiles",
  ]);
}
const REQUIRED_MANAGED_CONFIG_OPS = [
  "persistProjectConfig",
  "settleProjectOperation",
  "pushProjectConfig",
  "transferProjectWindow",
  "capacity.local-claims.v1",
  "project.managed-git.v1",
] as const;

async function selectedStore(
  db: PersistenceDb,
  project: ExportSnapshot["project"],
) {
  const rows = await db
    .select({ hostId: grants.hostId })
    .from(grants)
    .where(and(eq(grants.projectId, project.id), isNull(grants.revokedAt)))
    .orderBy(asc(grants.hostId));
  const [prior] =
    project.managedCheckoutGeneration > 0
      ? await db
          .select({ hostId: ops.executionHostId })
          .from(ops)
          .where(
            and(
              eq(ops.projectId, project.id),
              eq(ops.checkoutGeneration, project.managedCheckoutGeneration),
              ne(ops.purpose, "checkout_disposal"),
            ),
          )
          .orderBy(desc(ops.appliedAt), desc(ops.createdAt))
          .limit(1)
      : [];
  const preferredHostId = prior?.hostId ?? project.defaultExecutionHostId;
  const candidates = preferredHostId
    ? rows.some((row) => row.hostId === preferredHostId)
      ? [preferredHostId]
      : []
    : rows.map((row) => row.hostId);
  for (const hostId of candidates) {
    const lease = await readActiveDeliveryLease(db, hostId);
    if (
      lease &&
      REQUIRED_MANAGED_CONFIG_OPS.every((op) =>
        lease.effectiveOperations.includes(op),
      )
    ) {
      return { hostId, storeId: lease.storeId };
    }
  }
  busy();
}

/** GET observes the previous proof and live store, without opening a new checkout or writer. */
export async function managedConfigStatus(
  db: PersistenceDb,
  current: ExportSnapshot,
): Promise<ConfigStatus> {
  const { project, exportRevision } = current;
  const unknown = {
    exportState: "unverified" as const,
    observedAt: null,
    exportRevision,
  };
  let target;
  try {
    target = await selectedStore(db, project);
    await requireAppliedProjectBinding(db, target.hostId, project.id);
  } catch (error) {
    if (
      error instanceof MaisterError &&
      [
        "EXECUTOR_UNAVAILABLE",
        "CONFLICT",
        "PRECONDITION",
        "UNAUTHORIZED",
      ].includes(error.code)
    )
      return {
        ...unknown,
        repositoryState: "unavailable",
        reason: "repository_unavailable",
      };
    throw error;
  }
  const [latest] = await db
    .select({
      state: commits.state,
      completed: commits.completedAt,
      revision: sql<string>`${commits.snapshot}->>'exportRevision'`,
    })
    .from(commits)
    .where(
      and(
        eq(commits.projectId, project.id),
        eq(commits.executionHostId, target.hostId),
        eq(commits.hostStoreId, target.storeId),
        eq(commits.checkoutGeneration, project.managedCheckoutGeneration),
        sql`${commits.state} IN ('preparing','prepared','publishing','recovery_required','committed')`,
      ),
    )
    .orderBy(desc(commits.acceptedAt))
    .limit(1);
  if (latest && latest.state !== "committed")
    return {
      ...unknown,
      repositoryState: "operation_in_progress",
      reason: "operation_busy",
    };
  if (!latest?.completed) return { ...unknown, repositoryState: "ready" };
  return {
    ...unknown,
    repositoryState: "ready",
    lastObservedAt: latest.completed.toISOString(),
    lastObservedExportState:
      latest.revision === exportRevision ? "in_sync" : "pending",
  };
}

async function inspectWithId(
  db: PersistenceDb,
  owner: Owner,
  scope: ManagedConfigScope,
  branch: string,
  head: string,
) {
  const id = await queueManagedRemote(db, {
    ...owner,
    ...scope,
    branch,
    decisionId: randomUUID(),
    change: { action: "inspect", remoteId: "origin", expectedHead: head },
  });
  await reconcileProjectOperation(db, id);
  const seen = await readManagedRemote(db, owner, id);
  if (seen.action !== "inspect" || !seen.clean || seen.head !== head)
    conflict();
  return { id, seen };
}

async function inspect(
  db: PersistenceDb,
  owner: Owner,
  scope: ManagedConfigScope,
  branch: string,
  head: string,
) {
  return (await inspectWithId(db, owner, scope, branch, head)).seen;
}

async function manifestSource(
  db: PersistenceDb,
  owner: Owner,
  scope: ManagedConfigScope,
  ref: string,
  commit: string,
) {
  const selection = {
    ...owner,
    hostId: scope.hostId,
    ref,
    commit,
    path: "maister.yaml",
  };
  if (!(await projectPathExists(db, selection))) return null;
  return new TextDecoder("utf8", { fatal: true }).decode(
    await readProjectBlob(db, { ...selection, maxBytes: MANIFEST_MAX_BYTES }),
  );
}

export async function previewManagedConfig(
  db: PersistenceDb,
  current: ExportSnapshot,
  actorId: string,
): Promise<ConfigPreview> {
  const { project, projection, exportRevision } = current;
  const owner = { projectId: project.id, actorId };
  await authorize(db, owner);
  if (projection.packages.some((pin) => !registrationLocator(pin.source)))
    throw new MaisterError(
      "CONFIG",
      "Managed configuration requires reproducible remote package sources",
      { details: { reason: "package_source_unexportable" } },
    );
  const target = await selectedStore(db, project);
  const selected = await previewManagedSource(db, owner, target.hostId);
  const {
    branch,
    checkoutGeneration,
    locatorDigest,
    sourceRevision,
    grantRevision,
  } = selected;
  const scope = {
    ...target,
    checkoutGeneration,
    locatorDigest,
    sourceRevision,
    grantRevision,
  };
  const [last] = await db
    .select()
    .from(commits)
    .where(
      and(
        eq(commits.projectId, project.id),
        eq(commits.executionHostId, target.hostId),
        eq(commits.hostStoreId, target.storeId),
        eq(commits.checkoutGeneration, checkoutGeneration),
        eq(commits.state, "committed"),
      ),
    )
    .orderBy(desc(commits.completedAt))
    .limit(1);
  const [pulled] = last?.completedAt
    ? await db
        .select({ id: ops.id })
        .from(ops)
        .where(
          and(
            eq(ops.projectId, project.id),
            eq(ops.executionHostId, target.hostId),
            eq(ops.hostStoreId, target.storeId),
            eq(ops.checkoutGeneration, checkoutGeneration),
            eq(ops.state, "succeeded"),
            eq(ops.purpose, "remote_mutation"),
            sql`${ops.requestPayload}->>'action'='pull' AND ${ops.appliedAt}>${last.completedAt.toISOString()}::timestamptz`,
          ),
        )
        .limit(1)
    : [];
  const [pushed] = last?.committedSha
    ? await db
        .select({ id: pushes.id })
        .from(pushes)
        .where(
          and(
            eq(pushes.projectId, project.id),
            eq(pushes.executionHostId, target.hostId),
            eq(pushes.hostStoreId, target.storeId),
            eq(pushes.checkoutGeneration, checkoutGeneration),
            eq(pushes.state, "succeeded"),
            sql`(${pushes.operationId} = ${last.id} OR ${pushes.snapshot}->>'commitSha' = ${last.committedSha})`,
          ),
        )
        .limit(1)
    : [];
  const local =
    !pulled &&
    !pushed &&
    last?.snapshot.version === 3 &&
    last.hostStoreId === target.storeId &&
    last.snapshot.sourceRevision === sourceRevision &&
    last.committedSha !== selected.expectedHead
      ? last
      : null;
  const head = local?.committedSha ?? selected.expectedHead;
  const [checkout] = await db
    .select({ id: ops.id })
    .from(ops)
    .where(
      and(
        eq(ops.projectId, project.id),
        eq(ops.executionHostId, target.hostId),
        eq(ops.hostStoreId, target.storeId),
        eq(ops.checkoutGeneration, checkoutGeneration),
        eq(ops.state, "succeeded"),
        ne(ops.purpose, "checkout_disposal"),
      ),
    )
    .limit(1);
  let indexDigest: string | null = null;
  if (checkout) {
    if (local) {
      indexDigest = (await inspect(db, owner, scope, branch, head)).indexDigest;
    } else {
      const [latestRemoteHeadOp] = await db
        .select({
          expectedHead: sql<string | null>`${ops.requestPayload}->>'expectedHead'`,
          appliedAt: ops.appliedAt,
        })
        .from(ops)
        .where(
          and(
            eq(ops.projectId, project.id),
            eq(ops.executionHostId, target.hostId),
            eq(ops.hostStoreId, target.storeId),
            eq(ops.checkoutGeneration, checkoutGeneration),
            eq(ops.state, "succeeded"),
            eq(ops.purpose, "remote_mutation"),
            sql`${ops.requestPayload}->>'action' IN ('acquire', 'pull')`,
          ),
        )
        .orderBy(desc(ops.appliedAt), desc(ops.createdAt))
        .limit(1);
      const lastCommitAt = last?.completedAt?.getTime() ?? -1;
      const lastRemoteAt = latestRemoteHeadOp?.appliedAt?.getTime() ?? -1;
      const checkoutHead =
        last?.committedSha && lastCommitAt >= lastRemoteAt
          ? last.committedSha
          : (latestRemoteHeadOp?.expectedHead ?? head);
      if (checkoutHead !== head) {
        const { id: inspectId, seen } = await inspectWithId(
          db,
          owner,
          scope,
          branch,
          checkoutHead,
        );
        if (seen.observed !== head) conflict();
        const pullId = await queueManagedRemote(db, {
          ...owner,
          ...scope,
          branch,
          decisionId: randomUUID(),
          reviewId: inspectId,
          change: {
            action: "pull",
            remoteId: "origin",
            expectedHead: head,
            snapshot: seen.snapshot,
          },
        });
        await reconcileProjectOperation(db, pullId);
        const fastForwarded = await readManagedRemote(db, owner, pullId);
        if (
          fastForwarded.action !== "pull" ||
          !fastForwarded.clean ||
          fastForwarded.head !== head
        )
          conflict();
        indexDigest = fastForwarded.indexDigest;
      } else {
        indexDigest = (await inspect(db, owner, scope, branch, head))
          .indexDigest;
      }
    }
  }
  const source =
    local?.snapshot.version === 3
      ? local.snapshot.proposed
      : await manifestSource(db, owner, scope, branch, head);
  await authorize(db, owner);
  const proposed = patchProjectManifest(source, projection);
  try {
    parseProjectConfig(proposed, "maister.yaml");
  } catch (cause) {
    throw new MaisterError(
      "CONFIG",
      "The proposed manifest violates project registration validation. Resolve duplicate source identifiers and preview again.",
      {
        cause: cause instanceof Error ? cause : undefined,
        details: { reason: "manifest_invalid" },
      },
    );
  }
  if (Buffer.byteLength(proposed) > MANIFEST_MAX_BYTES)
    throw new MaisterError("CONFIG", "Managed manifest exceeds 1 MiB", {
      details: { reason: "manifest_too_large" },
    });
  const diff = createTwoFilesPatch(
    source === null ? "/dev/null" : "a/maister.yaml",
    "b/maister.yaml",
    source ?? "",
    proposed,
  );
  if (Buffer.byteLength(diff) > CONFIG_DIFF_MAX_BYTES)
    throw new MaisterError("CONFIG", "Managed review exceeds 2 MiB", {
      details: { reason: "diff_too_large" },
    });
  const snapshot: ManagedConfigSnapshot = {
    ...scope,
    version: 3,
    projectId: project.id,
    actorUserId: actorId,
    exportRevision,
    projection,
    repository: {
      branch: branch.slice("refs/heads/".length),
      head,
      indexDigest,
      manifestDigest: source === null ? null : sha256(source),
    },
    proposed,
    proposedDigest: sha256(proposed),
    diffDigest: sha256(diff),
    message,
  };
  const id = randomUUID(),
    now = await databaseNow(db);
  const expiresAt = new Date(now.getTime() + 600000);
  const digest = contentDigest(snapshot);
  const noop = proposed === source;
  await db.insert(commits).values({
    id,
    projectId: project.id,
    actorUserId: actorId,
    executionHostId: target.hostId,
    hostStoreId: target.storeId,
    repositoryKey: contentDigest([
      project.id,
      target.storeId,
      checkoutGeneration,
    ]),
    snapshot,
    snapshotDigest: digest,
    expiresAt,
    usedDefaultAuthor: true,
    ...(noop
      ? {
          state: "noop" as const,
          completedAt: now,
          cleanupState: "complete" as const,
          cleanupCheckedAt: now,
        }
      : {}),
  });
  if (noop)
    return {
      kind: "noop",
      operationId: id,
      status: {
        exportState: "in_sync",
        repositoryState: "ready",
        observedAt: now.toISOString(),
        exportRevision,
        operationId: id,
      },
    };
  return {
    kind: "ready",
    previewId: id,
    digest,
    expiresAt: expiresAt.toISOString(),
    targetBranch: snapshot.repository.branch,
    filename: "maister.yaml",
    message,
    diff,
    baseSha: head,
    exportRevision,
    usedDefaultAuthor: true,
  };
}

async function lockWriter(
  tx: PersistenceDb,
  owner: Owner,
  review: ManagedConfigScope,
  generation: number,
) {
  const { projectId } = owner;
  await authorize(tx, owner);
  const [project] = await tx
    .select()
    .from(projects)
    .where(eq(projects.id, projectId))
    .for("update");
  if (
    !project ||
    project.archivedAt ||
    project.managedCheckoutGeneration !== generation ||
    project.sourceLocatorDigest !== review.locatorDigest
  )
    conflict();
  const binding = await requireAppliedProjectBinding(
    tx,
    review.hostId,
    projectId,
  );
  const store = await selectedStore(tx, project);
  if (
    store.hostId !== review.hostId ||
    store.storeId !== review.storeId ||
    binding.sourceRevision !== review.sourceRevision ||
    binding.revision !== review.grantRevision
  )
    conflict();
  const [last] = await tx
    .select()
    .from(ops)
    .where(
      and(eq(ops.projectId, projectId), eq(ops.checkoutGeneration, generation)),
    )
    .orderBy(sql`(${ops.requestPayload}->>'fence')::bigint DESC NULLS LAST`)
    .limit(1);
  if (
    !last?.appliedAt ||
    last.hostStoreId !== review.storeId ||
    last.executionHostId !== review.hostId ||
    last.sourceRevision !== project.executionHostSourceRevision
  )
    busy();
  return { binding, fence: Number(last.requestPayload.fence) + 1 };
}

async function reserve(
  db: PersistenceDb,
  owner: Owner,
  review: ConfigOperation | Push,
  indexDigest?: string,
) {
  if (review.hostOperationId) return review.hostOperationId;
  const { projectId, actorId } = owner;
  const snapshot = review.snapshot;
  if (
    !("storeId" in snapshot) ||
    contentDigest(snapshot) !== review.snapshotDigest
  )
    conflict();
  const generation = snapshot.checkoutGeneration || 1;
  return db.transaction(async (tx) => {
    const table = "operationId" in review ? pushes : commits;
    const [locked] = await tx
      .select({ state: table.state, hostOperationId: table.hostOperationId })
      .from(table)
      .where(eq(table.id, review.id))
      .for("update");
    if (locked?.hostOperationId) return locked.hostOperationId;
    const now = await databaseNow(tx);
    if (!locked || locked.state !== "previewed" || review.expiresAt <= now)
      conflict();
    const { binding, fence } = await lockWriter(
      tx,
      owner,
      snapshot,
      generation,
    );
    const deadlineAt = new Date(now.getTime() + 120000);
    const core = {
      operationId: randomUUID(),
      projectId,
      hostId: snapshot.hostId,
      storeId: snapshot.storeId,
      authorityDigest: configAuthority(projectId, actorId, review.id, snapshot),
      grantRevision: snapshot.grantRevision,
      sourceRevision: snapshot.sourceRevision,
      checkoutGeneration: generation,
      fence,
      deadline: deadlineAt.toISOString(),
    };
    let request;
    if (snapshot.version === 3) {
      const current = await readExportSnapshot(tx, projectId);
      if (
        !indexDigest ||
        current.exportRevision !== snapshot.exportRevision ||
        contentDigest(current.projection) !==
          contentDigest(snapshot.projection) ||
        binding.ref !== "refs/heads/" + snapshot.repository.branch
      )
        conflict();
      const data = {
        ...core,
        configRevision: Number(snapshot.exportRevision) + 1,
        expectedHead: snapshot.repository.head,
        indexDigest,
        projection: {
          objectId: core.operationId,
          byteLength: Buffer.byteLength(snapshot.proposed),
          sha256: snapshot.proposedDigest,
        },
      };
      request = readConfigCommit({
        ...data,
        requestDigest: configOperationDigest(data),
      });
    } else {
      const data = {
        ...core,
        ref: binding.ref,
        decisionId: review.id,
        destinationDigest: configDestinationDigest(
          binding.locator,
          binding.ref,
        ),
        expectedRemote: snapshot.remoteBase,
        commit: snapshot.commitSha,
      };
      if (
        data.destinationDigest !== snapshot.destinationFingerprint ||
        data.ref !== snapshot.destination
      )
        conflict();
      request = readConfigPush({
        ...data,
        requestDigest: configOperationDigest(data),
      });
    }
    await tx.insert(ops).values({
      id: core.operationId,
      projectId,
      purpose: snapshot.version === 3 ? "config_commit" : "config_push",
      scopedKey: review.id,
      actorUserId: actorId,
      executionHostId: core.hostId,
      hostStoreId: core.storeId,
      grantRevision: BigInt(core.grantRevision),
      sourceRevision: BigInt(core.sourceRevision),
      checkoutGeneration: generation,
      requestDigest: request.requestDigest,
      requestPayload: request,
      state: "queued",
      maxAttempts: 3,
      nextAttemptAt: now,
      deadlineAt,
    });
    const accepted = {
      acceptedAt: now,
      updatedAt: now,
      ownerToken: randomUUID(),
      checkoutGeneration: generation,
      hostOperationId: core.operationId,
    };
    if (snapshot.version === 3)
      await tx
        .update(commits)
        .set({
          ...accepted,
          state: "preparing",
          repositoryKey: contentDigest([projectId, core.storeId, generation]),
        })
        .where(eq(commits.id, review.id));
    else
      await tx
        .update(pushes)
        .set({ ...accepted, state: "pending" })
        .where(eq(pushes.id, review.id));
    return core.operationId;
  });
}

export async function confirmManagedConfig(
  db: PersistenceDb,
  operation: ConfigOperation,
): Promise<ConfigOperation> {
  const { snapshot, projectId, actorUserId: actorId } = operation;
  if (snapshot.version !== 3) conflict();
  const owner = { projectId, actorId };
  await authorize(db, owner);
  let index = snapshot.repository.indexDigest;
  if (!operation.acceptedAt && !index) {
    const branch = "refs/heads/" + snapshot.repository.branch;
    const id = await queueProjectFetch(db, {
      ...owner,
      decisionId: operation.id,
      hostId: snapshot.hostId,
      expectedHead: snapshot.repository.head,
      review: { ...snapshot, branch },
    });
    await reconcileProjectOperation(db, id);
    const acquired = await readManagedRemote(db, owner, id);
    if (acquired.head !== snapshot.repository.head) conflict();
    index = (
      await inspect(
        db,
        owner,
        { ...snapshot, checkoutGeneration: acquired.checkoutGeneration },
        branch,
        acquired.head,
      )
    ).indexDigest;
  }
  const id = await reserve(db, owner, operation, index ?? undefined);
  await reconcileProjectOperation(db, id);
  const result = await findConfigOperation(db, operation);
  if (!result) conflict();
  return result;
}

/** Every managed commit has one verified parent. Never include unreviewed local history. */
async function reviewedOutgoing(
  db: PersistenceDb,
  projectId: string,
  scope: ManagedConfigScope,
  head: string,
  remoteBase: string | null,
): Promise<string[]> {
  if (remoteBase === head) return [];
  if (!remoteBase) conflict();
  const history = await db
    .select({
      commit: commits.committedSha,
      parent: sql<string>`${commits.snapshot}#>>'{repository,head}'`,
    })
    .from(commits)
    .where(
      and(
        eq(commits.projectId, projectId),
        eq(commits.executionHostId, scope.hostId),
        eq(commits.hostStoreId, scope.storeId),
        eq(commits.checkoutGeneration, scope.checkoutGeneration),
        eq(commits.state, "committed"),
        sql`${commits.snapshot}->>'sourceRevision'=${scope.sourceRevision}`,
      ),
    );
  const parents = new Map(history.map((row) => [row.commit, row.parent]));
  const outgoing: string[] = [];
  let cursor = head;
  while (cursor !== remoteBase) {
    const parent = parents.get(cursor);
    if (!parent) conflict();
    parents.delete(cursor);
    outgoing.push(cursor);
    cursor = parent;
  }
  return outgoing.reverse();
}

export async function previewManagedPush(
  db: PersistenceDb,
  operation: ConfigOperation,
): Promise<ConfigPushReview> {
  const {
    snapshot: base,
    committedSha: commitSha,
    projectId,
    actorUserId: actorId,
    checkoutGeneration,
  } = operation;
  if (
    base.version !== 3 ||
    !checkoutGeneration ||
    !commitSha ||
    operation.state !== "committed"
  )
    conflict();
  const owner = { projectId, actorId };
  await authorize(db, owner);
  const destination = "refs/heads/" + base.repository.branch;
  const { hostId, storeId, sourceRevision, grantRevision, locatorDigest } =
    base;
  const scope = {
    hostId,
    storeId,
    sourceRevision,
    grantRevision,
    locatorDigest,
    checkoutGeneration,
  };
  const observed = await inspect(db, owner, scope, destination, commitSha);
  const binding = await requireAppliedProjectBinding(db, hostId, projectId);
  const remoteBase = observed.observed;
  const outgoingShas = await reviewedOutgoing(
    db,
    projectId,
    scope,
    commitSha,
    remoteBase,
  );
  const destinationFingerprint = configDestinationDigest(
    binding.locator,
    destination,
  );
  const snapshot: ManagedPushSnapshot = {
    ...scope,
    version: 2,
    operationId: operation.id,
    commitSha,
    destination,
    destinationFingerprint,
    remoteBase,
    outgoingShas,
  };
  const id = randomUUID(),
    digest = contentDigest(snapshot),
    expiresAt = new Date((await databaseNow(db)).getTime() + 600000);
  await db.insert(pushes).values({
    id,
    operationId: operation.id,
    projectId,
    actorUserId: actorId,
    executionHostId: hostId,
    hostStoreId: storeId,
    checkoutGeneration,
    snapshot,
    snapshotDigest: digest,
    expiresAt,
  });
  return {
    pushPreviewId: id,
    digest,
    expiresAt: expiresAt.toISOString(),
    remote: "origin",
    destination,
    url: redactUrl(binding.locator),
    commitSha,
    remoteBase,
    outgoingShas,
  };
}

export async function confirmManagedPush(
  db: PersistenceDb,
  operation: ConfigOperation,
  intent: Push,
): Promise<Push> {
  const owner = {
    projectId: operation.projectId,
    actorId: operation.actorUserId,
  };
  await authorize(db, owner);
  if (
    intent.operationId !== operation.id ||
    intent.snapshot.version !== 2 ||
    intent.snapshot.commitSha !== operation.committedSha
  )
    conflict();
  const id = await reserve(db, owner, intent);
  await reconcileProjectOperation(db, id);
  const [result] = await db
    .select()
    .from(pushes)
    .where(eq(pushes.id, intent.id));
  if (!result) conflict();
  return result;
}
