import "server-only";

import type { NextResponse } from "next/server";
import type { SpaceDb } from "./access";
import type { SpaceRepositoryReader } from "./repository-sources";

import { z } from "zod";

import {
  SPACE_REPOSITORY_PATH_LIMIT,
  SPACE_REPOSITORY_TREE_CURSOR_LIMIT,
} from "../../../runtime/space-repository-tools";

import { spaceErrorResponse, spaceJson } from "./http";
import { spaceUuidSchema } from "./schemas";

import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import { handleOwnedExt } from "@/lib/tokens/owned-ext-handler";
import { repoRelPathSchema } from "@/lib/worktree";

const pathSchema = repoRelPathSchema
  .max(SPACE_REPOSITORY_PATH_LIMIT)
  .refine((value) => value.trim().length > 0);

export const spaceRepositoryFileQuery = z.strictObject({
  projectId: spaceUuidSchema,
  path: pathSchema,
});

export const spaceRepositoryTreeQuery = spaceRepositoryFileQuery.extend({
  path: pathSchema.or(z.literal("")).default(""),
  cursor: z
    .string()
    .regex(/^(0|[1-9][0-9]{0,5})$/)
    .transform(Number)
    .pipe(z.int().min(0).max(SPACE_REPOSITORY_TREE_CURSOR_LIMIT))
    .optional()
    .transform((value) => value ?? 0),
});

export function handleSpaceRepositoryRead<T>(
  request: Request,
  endpoint: string,
  schema: z.ZodType<T>,
  read: (
    db: SpaceDb,
    reader: SpaceRepositoryReader,
    input: T,
  ) => Promise<unknown>,
): Promise<NextResponse> {
  return handleOwnedExt(
    request,
    {
      endpoint,
      method: "GET",
      scopeLabel: "projects:read",
      admitSpaceLibrarian: true,
    },
    async ({ actor }) => {
      if (
        actor.tokenKind !== "space_librarian" ||
        !actor.ownerUserId ||
        !actor.spaceDiscussionTurnId
      )
        throw new MaisterError(
          "UNAUTHORIZED",
          "A scoped Space Librarian credential is required",
        );
      const params = new URL(request.url).searchParams;
      const fields = [...params.keys()];
      const parsed = schema.safeParse(Object.fromEntries(params));

      if (!parsed.success || new Set(fields).size !== fields.length)
        throw new MaisterError(
          "CONFIG",
          "Invalid Space repository source query",
        );

      return spaceJson(
        await read(
          getDb(),
          {
            turnId: actor.spaceDiscussionTurnId,
            userId: actor.ownerUserId,
            tokenId: actor.tokenId,
          },
          parsed.data,
        ),
      );
    },
    (error) => spaceErrorResponse(error, `GET ${endpoint}`),
  );
}
