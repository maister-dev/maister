import "server-only";

import { personalHitlReader } from "@/lib/runs/personal-hitl-reader";

import type { DecisionItem } from "@/lib/queries/decisions";

import { NextRequest, NextResponse } from "next/server";

import { requireActiveUserById } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { agentIncidentGroupDto } from "@/lib/runs/agent-incident-projection";
import {
  computeDecisionsQueue,
  computeLegacyDecisionsQueue,
} from "@/lib/queries/decisions";
import { requirePersonalOrLibrarianActor } from "@/lib/tokens/personal-actor";
import { handleExt } from "@/lib/tokens/ext-handler";

const ENDPOINT = "GET /api/v1/ext/decisions";
const SCOPE = "decisions:read";

// The ONE action that clears the entry. A crashed run whose session cannot be
// resumed can still always be discarded, which is why `null` maps to `discard`
// rather than to an absent action the contract has no room for.
function nextActionOf(
  item: Exclude<DecisionItem, { kind: "wait" }>,
): "respond" | "promote" | "recover" | "discard" | "review" | "answer" {
  if (item.kind === "hitl") return "respond";
  if (item.kind === "promotable") return "promote";
  if (item.kind === "operational") return "review";
  if (item.kind === "flagged") return "review";
  if (item.kind === "clarification") return "answer";

  return item.crashed.action === "recover" ? "recover" : "discard";
}

function extTitle(item: DecisionItem): string {
  if (item.kind === "hitl") return item.hitl.prompt;
  if (item.kind === "operational")
    return "aggregation" in item.operational
      ? item.operational.title
      : item.operational.code;

  return item.taskTitle ?? item.taskKey ?? item.projectSlug;
}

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
      // A decision queue is a PERSON's queue. A project token has no person, and
      // an agent token must never read one — so this is the narrowest of the ext
      // actors: a global personal token and nothing else.
      // ADR-186: the librarian reads its owner's queue with the owner's human
      // authority; it never answers from it (human-only decisions become
      // confirmation cards).
      const refused = requirePersonalOrLibrarianActor(ctx.actor, {
        allowLibrarian: true,
      });

      if (refused || ctx.actor.ownerUserId === null) {
        return refused as NextResponse;
      }

      const owner = await requireActiveUserById(ctx.actor.ownerUserId);
      const search = req.nextUrl.searchParams;

      if (
        [...search.keys()].some((key) => key !== "operationalGrouping") ||
        search.getAll("operationalGrouping").length > 1 ||
        (search.has("operationalGrouping") &&
          search.get("operationalGrouping") !== "agent")
      )
        return NextResponse.json(
          {
            code: "CONFIG",
            message: "Invalid operationalGrouping; omit it or select agent",
          },
          { status: 422 },
        );
      const scope = {
        companyIds: [],
        recipient: { kind: "token" as const, tokenId: ctx.actor.tokenId },
        scratchAuthorId: personalHitlReader(ctx.actor) ? owner.id : null,
      };
      const queue =
        search.get("operationalGrouping") === "agent"
          ? await computeDecisionsQueue(owner.id, owner.role, scope, db)
          : await computeLegacyDecisionsQueue(owner.id, owner.role, scope, db);

      // Project to exactly the documented ExtDecisionItem shape. The internal
      // item carries the whole source payload (`hitl`, `crashed`, …) — none of
      // it is part of the external contract, and a spread would leak all of it,
      // including the HITL row's raw schema and the crashed run's session
      // handle. Field by field, never a spread.
      // ATN-08: a `decision_request` HITL never crosses this boundary.
      const items = queue.items
        .filter((item) => item.kind !== "wait")
        .filter(
          (item) =>
            item.kind !== "hitl" || item.hitl.kind !== "decision_request",
        )
        .map((item) => {
          if (item.kind === "operational" && "aggregation" in item.operational)
            return agentIncidentGroupDto(item.operational);

          return {
            kind: item.kind,
            projectId: item.projectId,
            projectSlug: item.projectSlug,
            taskId: item.taskId,
            taskKey: item.taskKey,
            runId: item.runId,
            hitlRequestId:
              item.kind === "hitl" ? item.hitl.hitlRequestId : null,
            clarificationId:
              item.kind === "clarification" ? item.clarification.id : null,
            title: extTitle(item),
            criticality: item.criticality,
            nextAction: nextActionOf(item),
            createdAt: item.since === null ? null : item.since.toISOString(),
          };
        });

      return NextResponse.json({ items, count: items.length }, { status: 200 });
    },
  );
}
