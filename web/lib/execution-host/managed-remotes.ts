import "server-only";
import type { Db } from "./db";
import type { ProjectMutation } from "../../../runtime/execution-host-project-operation";
import type { RemoteChange } from "../../../runtime/managed-remote";
import { createHash } from "node:crypto";
import { and, eq, gt, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";

import {
  isAcquisition,
  readProjectReceipt,
} from "../../../runtime/execution-host-project-operation";
import { approvedGitLocator } from "../../../runtime/execution-host-project-binding";
import { assertAddressedScratchBaseVisible } from "@/lib/scratch-runs/project-git-visibility";
import { transportForSelectedHostId } from "./default-transport";
import { observeSelectedWorkspaceRevision } from "./workspace-preparation";
import { validRemoteName } from "../../../runtime/managed-remote";
import {
  isWorkspaceSourceRef,
  workspaceEvidenceDigest,
} from "../../../runtime/workspace-prepare";
import { GIT_OBJECT_ID } from "../../../runtime/wait-head";
import {
  projects,
  projectHostOperations as operations,
  projectTransferObjects as objects,
  projectTransferWindows as windows,
} from "@/lib/db/schema";
import { sourceLocatorDigest } from "@/lib/project-source";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import { activeFetch, conflict } from "./project-operation-authority";
import { requireAppliedProjectBinding } from "./project-binding-authority";

export type RemoteDecision = Readonly<{
  actorId: string;
  projectId: string;
  hostId: string;
  decisionId: string;
  sourceRevision: string;
  grantRevision: string;
  branch: string;
  checkoutGeneration: number;
  change: RemoteChange;
  reviewId?: string;
}>;
const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const oid = z.string().regex(GIT_OBJECT_ID);
const item = z.strictObject({
  name: z.string().refine(validRemoteName),
  host: z.string().regex(/^[a-z0-9.:[\]-]{1,255}$/iu),
  locatorDigest: digest,
});

export async function checkedManagedResult(
  db: Db,
  claim: ProjectMutation,
  bytes: Buffer,
) {
  if (isAcquisition(claim)) {
    const acquired = z
      .strictObject({
        operationId: z.literal(claim.operationId),
        projectId: z.literal(claim.projectId),
        checkoutGeneration: z.literal(claim.checkoutGeneration),
        branch: z.literal(claim.branch),
        fence: z.literal(claim.fence),
        observed: z.literal(claim.expectedHead),
        head: oid,
      })
      .parse(JSON.parse(bytes.toString("utf8")));
    return { ...acquired, action: "acquire" as const };
  }
  const { operationId, projectId, checkoutGeneration, branch, fence, action } =
    claim;
  const parsed = z
    .strictObject({
      operationId: z.literal(operationId),
      projectId: z.literal(projectId),
      checkoutGeneration: z.literal(checkoutGeneration),
      branch: z.literal(branch),
      fence: z.literal(fence),
      action: z.literal(action),
      head: oid,
      observed: oid.nullable(),
      clean: z.boolean(),
      indexDigest: digest,
      upstream: z.string().max(512).nullable(),
      snapshot: digest,
      remotes: item.array().min(1).max(32),
    })
    .parse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes)));
  const { head, upstream, clean, indexDigest, remotes, snapshot, observed } =
    parsed;
  const binding = await requireAppliedProjectBinding(
    db,
    claim.hostId,
    projectId,
  );
  const at = remotes.find((r) => r.name === claim.remoteId);
  if (
    !remotes.some(
      (r) =>
        r.name === "origin" &&
        r.locatorDigest === sourceLocatorDigest(binding.locator),
    ) ||
    new Set(remotes.map((r) => r.name)).size !== remotes.length ||
    snapshot !==
      workspaceEvidenceDigest([
        "managed-checkout.v1",
        { head, branch, upstream, clean, indexDigest, remotes },
      ]) ||
    (upstream &&
      !remotes.some(
        (r) =>
          upstream.startsWith("refs/remotes/" + r.name + "/") &&
          isWorkspaceSourceRef(
            "refs/heads/" +
              upstream.slice(("refs/remotes/" + r.name + "/").length),
          ),
      )) ||
    (action === "remove" ? !!at : !at) ||
    ("locator" in claim &&
      at?.locatorDigest !== sourceLocatorDigest(claim.locator)) ||
    (action === "inspect" && head !== claim.expectedHead) ||
    (action === "push" && head !== observed) ||
    (action === "pull" && head !== observed) ||
    (action !== "inspect" &&
      action !== "push" &&
      action !== "add" &&
      observed !== claim.expectedHead)
  )
    conflict();
  return {
    ...parsed,
    remoteId: claim.remoteId,
    hostId: claim.hostId,
    grantRevision: claim.grantRevision,
    sourceRevision: claim.sourceRevision,
  };
}

export async function readManagedRemote(
  db: Db,
  owner: Readonly<{ actorId: string; projectId: string }>,
  id: string,
) {
  return db.transaction(async (tx) => {
    await assertTaskLaunchUserAuthority(tx, owner.projectId, owner.actorId, [
      "editSettings",
    ]);
    const [op] = await tx
      .select()
      .from(operations)
      .where(
        and(
          eq(operations.id, id),
          eq(operations.projectId, owner.projectId),
          eq(operations.actorUserId, owner.actorId),
          eq(operations.state, "succeeded"),
          eq(operations.purpose, "remote_mutation"),
        ),
      )
      .for("share");
    if (!op) conflict();
    const request = await activeFetch(tx, op);
    const receipt = readProjectReceipt(op.receiptRef);
    if (receipt.phase !== "completed") conflict();
    const { result } = receipt;
    const [window] = await tx
      .select({ bytes: windows.body })
      .from(objects)
      .innerJoin(windows, eq(windows.objectId, objects.id))
      .where(
        and(
          eq(objects.operationId, id),
          eq(objects.id, result.objectId),
          gt(objects.expiresAt, sql`now()`),
          isNotNull(objects.sealedAt),
          isNotNull(windows.consumedAt),
          eq(windows.startByte, 0n),
        ),
      )
      .for("share");
    if (
      !window?.bytes ||
      window.bytes.length !== result.byteLength ||
      createHash("sha256").update(window.bytes).digest("hex") !== result.sha256
    )
      conflict();
    return checkedManagedResult(tx, request, window.bytes);
  });
}

export async function requireRemoteReview(
  db: Db,
  input: RemoteDecision,
): Promise<void> {
  const { change, reviewId } = input;
  if (change.action === "inspect") {
    if (reviewId) conflict();
    return;
  }
  if (!reviewId) conflict();
  const review = await readManagedRemote(db, input, reviewId);
  if (
    review.action !== "inspect" ||
    review.hostId !== input.hostId ||
    review.checkoutGeneration !== input.checkoutGeneration ||
    review.sourceRevision !== input.sourceRevision ||
    review.grantRevision !== input.grantRevision ||
    review.branch !== input.branch ||
    review.snapshot !== change.snapshot
  )
    conflict();
  if (
    change.action === "add" ||
    change.action === "replace" ||
    change.action === "remove"
  ) {
    if (
      (change.action !== "add" && change.expectedHead !== review.head) ||
      review.remotes.some((r) => r.name === change.remoteId) ===
        (change.action === "add")
    )
      conflict();
  } else if (
    change.remoteId !== review.remoteId ||
    change.expectedHead !== review.observed ||
    ("upstream" in change && change.upstream !== review.branch)
  )
    conflict();
}

const remoteName = z.string().refine(validRemoteName);
const metadata = {
  remoteId: remoteName.refine((name) => name !== "origin"),
  snapshot: digest,
  expectedHead: oid,
};
const revision = z.string().regex(/^(0|[1-9][0-9]{0,18})$/u);
const selected = {
  hostId: z.string().min(1).max(128),
  decisionId: z.uuid(),
  grantRevision: revision,
  sourceRevision: revision,
  branch: z.string().refine(isWorkspaceSourceRef),
};
const network = { remoteId: remoteName, snapshot: digest, expectedHead: oid };
const locator = z
  .string()
  .refine((value) => approvedGitLocator(value) === value);
export const managedRemoteDecision = z.union([
  z.strictObject({
    ...selected,
    checkoutGeneration: z.int().nonnegative(),
    change: z.strictObject({ action: z.literal("acquire"), expectedHead: oid }),
  }),
  z.strictObject({
    ...selected,
    checkoutGeneration: z.int().positive(),
    change: z.strictObject({
      action: z.literal("inspect"),
      remoteId: remoteName,
      expectedHead: oid,
    }),
  }),
  z.strictObject({
    ...selected,
    checkoutGeneration: z.int().positive(),
    reviewId: z.uuid(),
    change: z.union([
      z.strictObject({
        ...metadata,
        action: z.literal("replace"),
        locator,
      }),
      z.strictObject({
        ...metadata,
        action: z.literal("add"),
        expectedHead: z.null(),
        locator,
      }),
      z.strictObject({ ...metadata, action: z.literal("remove") }),
      z.strictObject({ ...network, action: z.enum(["fetch", "pull"]) }),
      z.strictObject({
        ...network,
        action: z.literal("push"),
        expectedHead: oid.nullable(),
      }),
      z.strictObject({
        ...network,
        action: z.literal("upstream"),
        upstream: z.string().refine(isWorkspaceSourceRef),
      }),
    ]),
  }),
]);

export async function previewManagedSource(
  db: Db,
  owner: { actorId: string; projectId: string },
  hostId: string,
) {
  const { actorId, projectId } = owner;
  const current = () =>
    db.transaction(async (tx) => {
      await assertTaskLaunchUserAuthority(tx, projectId, actorId, [
        "editSettings",
      ]);
      const [project] = await tx
        .select({ generation: projects.managedCheckoutGeneration })
        .from(projects)
        .where(
          and(eq(projects.id, projectId), eq(projects.sourceKind, "remote")),
        )
        .for("share");
      if (!project) conflict();
      const binding = await requireAppliedProjectBinding(tx, hostId, projectId);
      await assertAddressedScratchBaseVisible({
        db: tx,
        projectId,
        viewerUserId: null,
        baseBranch: binding.ref,
      });
      return {
        hostId,
        branch: binding.ref,
        sourceRevision: binding.sourceRevision,
        grantRevision: binding.revision,
        locatorDigest: sourceLocatorDigest(binding.locator),
        checkoutGeneration: project.generation,
      };
    });
  const selection = await current();
  const transport = await transportForSelectedHostId(db, hostId);
  const expectedHead = await observeSelectedWorkspaceRevision(
    projectId,
    selection.branch,
    transport,
  );
  if (
    !GIT_OBJECT_ID.test(expectedHead) ||
    workspaceEvidenceDigest(selection) !==
      workspaceEvidenceDigest(await current())
  )
    conflict();
  return { ...selection, expectedHead };
}
