import "server-only";
import type { TokenActor } from "@/lib/tokens/verify";
import type { SpaceDb } from "./access";

import { timingSafeEqual } from "node:crypto";

import { eq } from "drizzle-orm";
import { z } from "zod";

import {
  assertActiveSpaceActorInTx,
  requireSpaceRole,
  spaceNotFound,
} from "./access";
import { createSpaceRelation, deleteSpaceRelation } from "./confirm";
import { referenceTarget, relationTarget } from "./external-relations";
import { spaceNativeRelationSchema } from "./proposal-contract";
import {
  lockEnrollment,
  lockSpaceToken,
  spaceGrants,
} from "./external-authority";
import { spaceWrite } from "./external-operation";
import { parseSpaceJson, requireSpaceIfMatch, spaceJson } from "./http";
import {
  spaceReferenceLinkBodySchema,
  spaceCreateBodySchema,
  spaceMemberInviteBodySchema,
  spaceNameSchema,
  spaceUuidSchema,
} from "./schemas";
import {
  linkSpaceReference,
  unlinkSpaceReference,
  createSpace,
  enrollSpaceProject,
  lockSpaceImpact,
  removeSpaceMember,
  setSpaceMember,
  updateSpace,
  withdrawSpaceProject,
} from "./store";
import { SPACE_ROLES } from "./types";

import { cursorSignature } from "@/lib/cursor-signature";
import { users } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";

export const changes = {
  reference_link: "externalSpaceReferenceLink",
  reference_unlink: "externalSpaceReferenceUnlink",
  relation_create: "externalSpaceRelationCreate",
  relation_delete: "externalSpaceRelationDelete",
  rename: "externalSpaceRename",
  retire: "externalSpaceRetire",
  restore: "externalSpaceRestore",
  member_invite: "externalSpaceMemberInvite",
  member_role: "externalSpaceMemberRole",
  member_remove: "externalSpaceMemberRemove",
  project_enroll: "externalSpaceProjectEnroll",
  project_withdraw: "externalSpaceProjectWithdraw",
} as const;
export type SpaceChange = keyof typeof changes;
export type Address = {
  spaceId?: string;
  memberId?: string;
  projectId?: string;
  referenceId?: string;
  relationId?: string;
};
const targetId = spaceUuidSchema;
const role = z.enum(SPACE_ROLES);
const intent = z.discriminatedUnion("action", [
  spaceReferenceLinkBodySchema.extend({ action: z.literal("reference_link") }),
  z.strictObject({ action: z.literal("reference_unlink"), targetId }),
  spaceNativeRelationSchema
    .omit({ expectedScopeGeneration: true })
    .extend({ action: z.literal("relation_create") }),
  z.strictObject({ action: z.literal("relation_delete"), targetId }),
  z.strictObject({ action: z.literal("rename"), name: spaceNameSchema }),
  z.strictObject({ action: z.literal("retire") }),
  z.strictObject({ action: z.literal("restore") }),
  spaceMemberInviteBodySchema.extend({ action: z.literal("member_invite") }),
  z.strictObject({ action: z.literal("member_role"), targetId, role }),
  z.strictObject({ action: z.literal("member_remove"), targetId }),
  z.strictObject({ action: z.literal("project_enroll"), projectId: targetId }),
  z.strictObject({
    action: z.literal("project_withdraw"),
    projectId: targetId,
  }),
]);

type Intent = z.infer<typeof intent>;
const guard = z
  .object({
    expectedScopeGeneration: z.int().nonnegative(),
    impactDigest: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .catchall(z.unknown());

async function review(
  tx: SpaceDb,
  actor: TokenActor,
  spaceId: string,
  revision: number,
  generation: number,
  input: Intent,
) {
  const { userId } = await lockSpaceToken(
    tx,
    actor,
    spaceGrants[changes[input.action]],
  );
  let memberId: string | undefined;

  if (input.action === "member_invite") {
    await requireSpaceRole(tx, spaceId, userId, "owner");
    const [row] = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, input.email));

    if (!row) throw spaceNotFound();
    memberId = row.id;
  } else if (input.action === "member_role" || input.action === "member_remove")
    memberId = input.targetId;
  const { space, audience, lockedUsers } = await lockSpaceImpact(
    tx,
    userId,
    spaceId,
    revision,
    generation,
    input.action.startsWith("relation_") ? "contributor" : "owner",
    memberId,
  );
  const user = lockedUsers.get(userId)!;

  if ((input.action === "restore") !== (space.status === "retired"))
    throw new MaisterError("CONFLICT", "Review the current Space lifecycle");
  if (memberId) {
    const member = lockedUsers.get(memberId);

    if (
      !member ||
      (input.action === "member_invite" &&
        (member.email !== input.email ||
          member.accountStatus !== "active" ||
          member.mustChangePassword))
    )
      throw spaceNotFound();
    if (
      input.action === "member_invite" &&
      audience.some((a) => a.id === memberId)
    )
      throw new MaisterError(
        "CONFLICT",
        "Use member_role to change an existing role",
      );
    if (
      input.action !== "member_invite" &&
      !audience.some((a) => a.id === memberId)
    )
      throw spaceNotFound();
  }
  const projects =
    input.action === "project_enroll" || input.action === "project_withdraw"
      ? [input.projectId]
      : [];

  for (const projectId of projects)
    await lockEnrollment(
      tx,
      userId,
      projectId,
      input.action === "project_withdraw",
    );
  const target =
    input.action === "relation_create" || input.action === "relation_delete"
      ? await relationTarget(tx, userId, spaceId, input)
      : input.action === "reference_link" || input.action === "reference_unlink"
        ? await referenceTarget(tx, user, actor, spaceId, input)
        : null;
  const digest = cursorSignature(
    "external-space-impact/v1",
    contentDigest({
      token: actor.tokenId,
      userId,
      spaceId,
      revision,
      generation,
      input,
      audience,
      memberId,
      state: target?.state,
    }),
  ).toString("hex");
  const impacts = [
    input.action,
    ...(input.action === "rename" || target
      ? []
      : ["scope_generation_changes"]),
    ...(input.action === "project_withdraw"
      ? ["affected_initiatives_held"]
      : []),
  ];

  return {
    user,
    projects,
    target,
    memberId,
    preview: { digest, impacts, blockers: [] },
  };
}

function digestsEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");

  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

export async function spaceMutation(
  tx: SpaceDb,
  actor: TokenActor,
  request: Request,
  params: Address,
  action: SpaceChange | "impact" | "create",
  parsedBody?: unknown,
) {
  const raw =
    parsedBody !== undefined ? parsedBody : await parseSpaceJson(request);
  const spaceId = params.spaceId ?? "";

  if (action === "create") {
    const body = spaceCreateBodySchema.parse(raw);

    return spaceWrite(
      tx,
      actor,
      request,
      "externalSpaceCreate",
      body,
      async (claim) => {
        const user = await assertActiveSpaceActorInTx(tx, actor.ownerUserId!);
        const projects = [...new Set(body.projectIds ?? [])].sort();

        if (projects.length) await lockSpaceToken(tx, actor, "spaces:projects");
        const created = await createSpace(tx, user, claim.nativeKey, body);

        return {
          nativeKind: "space",
          nativeId: created.id,
          revision: created.revision,
          httpStatus: 201,
          status: "stored",
          spaceProof: { spaceId: created.id, projects },
        };
      },
    );
  }
  if (action === "impact") {
    await lockSpaceToken(tx, actor, "spaces:read");
    const { revision, expectedScopeGeneration, ...fields } = z
      .object({
        revision: z.int().positive(),
        expectedScopeGeneration: z.int().nonnegative(),
      })
      .catchall(z.unknown())
      .parse(raw);
    const checked = await review(
      tx,
      actor,
      spaceId,
      revision,
      expectedScopeGeneration,
      intent.parse(fields),
    );

    return spaceJson(checked.preview);
  }
  const { expectedScopeGeneration, impactDigest, ...fields } = guard.parse(raw);

  if (
    [
      "action",
      ...(action !== "reference_link" ? ["targetId"] : []),
      ...(params.projectId ? ["projectId"] : []),
    ].some((key) => key in fields)
  )
    throw new MaisterError(
      "CONFIG",
      "Use the addressed Space action. Recovery requires the Web app",
    );
  const addressed = params.memberId ?? params.relationId ?? params.referenceId;
  const input = intent.parse({
    action,
    ...fields,
    ...(addressed ? { targetId: addressed } : {}),
    ...(params.projectId ? { projectId: params.projectId } : {}),
  });

  if (!/^"[1-9][0-9]*"$/.test(request.headers.get("if-match") ?? ""))
    throw new MaisterError("CONFIG", "A quoted Space revision is required");
  const revision = requireSpaceIfMatch(request);

  return spaceWrite(
    tx,
    actor,
    request,
    changes[action],
    { input, revision, expectedScopeGeneration },
    async (claim) => {
      const { preview, user, projects, memberId, target } = await review(
        tx,
        actor,
        spaceId,
        revision,
        expectedScopeGeneration,
        input,
      );

      if (!digestsEqual(impactDigest, preview.digest))
        throw new MaisterError("CONFLICT", "Review the current Space change", {
          details: { reason: "stale_revision" },
        });
      switch (input.action) {
        case "reference_link":
        case "reference_unlink": {
          const nativeId =
            input.action === "reference_link"
              ? (await linkSpaceReference(tx, user, spaceId, revision, input))
                  .referenceId
              : input.targetId;

          if (input.action === "reference_unlink")
            await unlinkSpaceReference(tx, user, spaceId, nativeId, revision);

          return {
            nativeKind: "space_reference",
            nativeId,
            revision: revision + 1,
            httpStatus: input.action === "reference_link" ? 201 : 200,
            status: "stored",
            spaceProof: target!.proof,
          };
        }
        case "relation_create":
        case "relation_delete": {
          const nativeId =
            input.action === "relation_create"
              ? (
                  await createSpaceRelation(
                    tx,
                    user,
                    spaceId,
                    {
                      fromTaskId: input.fromTaskId,
                      toTaskId: input.toTaskId,
                      kind: input.kind,
                      expectedScopeGeneration,
                    },
                    claim.nativeKey,
                  )
                ).relationId
              : input.targetId;

          if (input.action === "relation_delete")
            await deleteSpaceRelation(
              tx,
              user,
              spaceId,
              nativeId,
              expectedScopeGeneration,
            );

          return {
            nativeKind: "space_relation",
            nativeId,
            revision,
            httpStatus: input.action === "relation_create" ? 201 : 200,
            status: "stored",
            spaceProof: target!.proof,
          };
        }
        case "rename":
        case "retire":
        case "restore":
          await updateSpace(tx, user, spaceId, revision, input);
          break;
        case "member_invite":
        case "member_role":
          await setSpaceMember(
            tx,
            user,
            spaceId,
            memberId!,
            revision,
            { role: input.role },
            input.action === "member_invite" ? input.email : undefined,
          );
          break;
        case "member_remove":
          await removeSpaceMember(tx, user, spaceId, input.targetId, revision);
          break;
        case "project_enroll":
          await enrollSpaceProject(
            tx,
            user,
            spaceId,
            input.projectId,
            revision,
          );
          break;
        case "project_withdraw":
          await withdrawSpaceProject(
            tx,
            user,
            spaceId,
            input.projectId,
            revision,
          );
          break;
      }

      return {
        nativeKind: "space",
        nativeId: spaceId,
        revision: revision + 1,
        httpStatus: 200,
        status: "stored",
        spaceProof: { spaceId, projects },
      };
    },
  );
}
