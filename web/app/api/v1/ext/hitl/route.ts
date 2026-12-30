import "server-only";

import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";

import { requireActiveUserById } from "@/lib/authz";
import { isMaisterError } from "@/lib/errors";
import { getDb } from "@/lib/db/client";
import { hitlRequests } from "@/lib/db/schema";
import { getCrossProjectHitlInbox } from "@/lib/queries/portfolio";
import { handleExt, httpStatusForExtCode } from "@/lib/tokens/ext-handler";
import { requirePersonalOrLibrarianActor } from "@/lib/tokens/personal-actor";
import {
  externalHitlDetails,
  pageExternalHitl,
  readExternalHitlQuery,
} from "@/lib/runs/external-hitl-view";
import { assertRunsKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { personalHitlReader } from "@/lib/runs/personal-hitl-reader";
import { tokenHasScope } from "@/lib/tokens/scopes";
import { privateJson } from "@/lib/api/private-json";
import { structuredAskDeclaration } from "@/lib/structured-ask";

const ENDPOINT = "GET /api/v1/ext/hitl";
const SCOPE = "hitl:inbox:read";

export async function GET(req: NextRequest): Promise<NextResponse> {
  const db = getDb();

  return handleExt(
    req,
    {
      scopeLabel: SCOPE,
      endpoint: ENDPOINT,
      method: "GET",
      allowGlobalActorWithoutProject: true,
      admitLibrarian: true,
      auditProjectId: null,
      db,
    },
    async (ctx) => {
      try {
        const refused = requirePersonalOrLibrarianActor(ctx.actor, {
          allowLibrarian: true,
        });

        if (refused || ctx.actor.ownerUserId === null) {
          return refused as NextResponse;
        }

        const owner = await requireActiveUserById(ctx.actor.ownerUserId);
        const requested = readExternalHitlQuery(req, true);
        const query = {
          ...requested,
          includeCompany:
            requested.includeCompany && personalHitlReader(ctx.actor),
        };
        const recipient = {
          kind: "token" as const,
          tokenId: ctx.actor.tokenId,
        };
        const inbox = await getCrossProjectHitlInbox(
          owner.id,
          owner.role,
          {
            recipient,
            scratchAuthorId: personalHitlReader(ctx.actor) ? owner.id : null,
            ...(query.includeCompany ? {} : { companyIds: [] }),
          },
          db,
        );

        // Project to exactly the documented ExtHitlInboxItem shape — the
        // web-internal inbox item carries assignment/actor/agent/schema fields
        // that are NOT part of the external contract and must not cross this
        // boundary (docs/api/external/operations.openapi.yaml).
        const page = await pageExternalHitl({
          items: inbox.items.filter((item) => item.kind !== "decision_request"),
          query,
          tokenId: ctx.actor.tokenId,
          scope: "inbox",
          allowSchemaDetail: tokenHasScope(ctx.actor.scopes, "hitl:read"),
          project: async (item) => {
            const [stored] = personalHitlReader(ctx.actor) && structuredAskDeclaration(item.schema) !== undefined
              ? await db.select({ schema: hitlRequests.schema }).from(hitlRequests).where(and(
                  eq(hitlRequests.runId, item.runId), eq(hitlRequests.id, item.hitlRequestId),
                ))
              : [];

            return {
            ...("companyId" in item
              ? { companyId: item.companyId }
              : {
                  projectId: item.projectId,
                  projectSlug: item.projectSlug,
                }),
            runId: item.runId,
            hitlRequestId: item.hitlRequestId,
            kind: item.kind,
            title: item.prompt,
            createdAt: item.createdAt,
            answerState: item.answerState,
            ...(personalHitlReader(ctx.actor) && item.assignedContinuation
              ? {
                  assignedQuestionVersion: item.assignedContinuation.version,
                  requestedDisposition: item.assignedContinuation.requestedDisposition,
                }
              : {}),
            ...(await externalHitlDetails(db, ctx.actor, {
              runId: item.runId,
              projectId: item.projectId,
              companyId: "companyId" in item ? item.companyId : null,
              hitlRequestId: item.hitlRequestId,
              schema: stored?.schema ?? item.schema,
              attribution: item.answerAttribution,
              additionalNote: item.additionalNote,
            })),
            };
          },
        });

        await assertRunsKnowledgeDisclosure(
          db,
          recipient,
          page.items.map((item) => item.runId),
        );

        return privateJson(page);
      } catch (error) {
        if (!isMaisterError(error)) throw error;

        return NextResponse.json(
          { code: error.code, message: error.message },
          { status: httpStatusForExtCode(error.code) },
        );
      }
    },
  );
}
