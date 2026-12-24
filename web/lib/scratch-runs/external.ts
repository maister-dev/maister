import "server-only";
import type { Db } from "@/lib/execution-host/db";
import type { ExtCtx } from "@/lib/tokens/ext-handler";

import { eq } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { launchScratchUntilReady } from "./service";
import { unavailableScratchRun } from "./visibility";
import {
  consumeScratchInputDraftsInTx,
  externalScratchInputIdsSchema,
  loadSealedScratchInputDrafts,
} from "./external-inputs";
import {
  scratchError,
  scratchSnapshot,
  lockScratchReader,
  scratchRows,
  personalScope,
} from "./external-view";
import { resolveScratchEffectivePlacement } from "./placement";

import {
  loadAddressedRunnerCatalog,
  loadRunnerCatalog,
} from "@/lib/acp-runners/catalog";
import { requireProjectActionForUser } from "@/lib/authz";
import { privateJson } from "@/lib/api/private-json";
import { getDb } from "@/lib/db/client";
import { projects } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { assertLaunchIsolationBeforePreparation } from "@/lib/execution-isolation/preflight";
import { readBoundedJson } from "@/lib/http/bounded-json";
import { handleExt } from "@/lib/tokens/ext-handler";
import { qualifiedNativeUUID } from "@/lib/tokens/external-operation-key";
import { auditedResponse, publicWrite } from "@/lib/tokens/project-write";
import { tokenHasScope } from "@/lib/tokens/scopes";
import {
  bindExternalOperation,
  claimExternalOperation,
  findExternalReplay,
} from "@/lib/tokens/external-operation";

const log = pino({
  name: "external-scratch",
  level: process.env.LOG_LEVEL ?? "info",
});
const start = z.strictObject({
  runnerId: z.string().min(1).max(256),
  message: z.string().trim().min(1).max(60000),
  inputIds: externalScratchInputIdsSchema.optional(),
});
const page = z.strictObject({
  cursor: z.string().min(1).max(2048).optional(),
  limit: z
    .string()
    .regex(/^[1-9][0-9]?$|^100$/)
    .transform(Number)
    .optional(),
});

type Params = { slug: string; runId?: string };
type Audit = { request: Request; endpoint: string; context: ExtCtx };

async function project(db: Db, id: string) {
  const [target] = await db.select().from(projects).where(eq(projects.id, id));

  if (!target || target.archivedAt) throw unavailableScratchRun();

  return target;
}

async function begin(db: Db, audit: Audit, slug: string) {
  const { request, context } = audit;
  const { actor, projectId } = context;
  const { ownerUserId: userId } = personalScope(context);

  if (
    request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !==
    "application/json"
  )
    return privateJson({ code: "CONFIG", message: "JSON required" }, 415);
  const parsed = start.safeParse(await readBoundedJson(request, 262144));

  if (!parsed.success)
    throw new MaisterError("CONFIG", "Invalid private Scratch start");
  const body = parsed.data;
  const write = publicWrite({
    ...audit,
    kind: "externalScratchStart",
    destination:
      "/api/v1/ext/projects/" + encodeURIComponent(slug) + "/scratch-runs",
    body,
  });

  if (!write) throw new MaisterError("CONFIG", "Missing Idempotency-Key");
  const replay = () =>
    db.transaction(async (tx) => {
      const prior = await findExternalReplay(tx, actor, write);

      if (!prior) return null;
      const { httpStatus, ...receipt } = prior;

      return auditedResponse(
        tx,
        audit,
        receipt,
        httpStatus,
        receipt.operationId,
      );
    });
  const prior = await replay();

  if (prior) return prior;
  // Scratch cannot yet capture an isolated launch. Deny new allocations
  // before reading draft bytes or preparing a checkout.
  await assertLaunchIsolationBeforePreparation(db, {
    projectId,
    runnerIds: [body.runnerId],
    allowOptionalCapture: true,
  });
  const { mainBranch } = await project(db, projectId);
  const inputIds = body.inputIds ?? [];
  const uploadedFiles =
    inputIds.length > 0
      ? await loadSealedScratchInputDrafts(db, {
          tokenId: actor.tokenId,
          ownerUserId: userId,
          projectId,
          runId: null,
          inputIds,
        })
      : [];
  const inputMode = uploadedFiles.length > 0 ? "text_and_files" : "text";
  let response: Awaited<ReturnType<typeof auditedResponse>> | undefined;

  try {
    await launchScratchUntilReady({
      userId,
      uploadedFiles,
      body: {
        runnerId: body.runnerId,
        prompt: body.message,
        projectId,
        baseBranch: mainBranch,
        reasoningEffort: "high",
        visibility: "private",
        requestId: qualifiedNativeUUID(actor.tokenId, write),
        attachments: [],
      },
      async onAllocation(tx, runId) {
        const claim = await claimExternalOperation(tx, actor, write);

        if (
          claim.replay ||
          (await project(tx, projectId)).mainBranch !== mainBranch
        )
          throw new MaisterError("CONFLICT", "Scratch allocation changed");
        if (inputIds.length > 0) {
          await consumeScratchInputDraftsInTx(tx, {
            tokenId: actor.tokenId,
            ownerUserId: userId,
            projectId,
            runId: null,
            inputIds,
            operationId: claim.operationId,
          });
        }
        const { httpStatus, ...receipt } = await bindExternalOperation(
          tx,
          claim,
          {
            nativeKind: "scratch_run",
            nativeId: runId,
            status: "accepted",
            httpStatus: 202,
          },
        );

        response = await auditedResponse(
          tx,
          audit,
          receipt,
          httpStatus,
          receipt.operationId,
        );
      },
    });
  } catch (error) {
    const recovered = await replay();

    if (!recovered) throw error;
    log.warn(
      {
        projectId,
        userId,
        input: inputMode,
        admission: "allocated",
        code: isMaisterError(error) ? error.code : "CRASH",
      },
      "Scratch allocation recovered",
    );

    return recovered;
  }
  if (!response)
    throw new MaisterError("CONFLICT", "Scratch launch was not bound");
  log.info(
    { projectId, userId, input: inputMode, admission: "allocated" },
    "Scratch allocation committed",
  );

  return response;
}

export async function scratchResponse(
  request: Request,
  { slug, runId }: Params,
  action: "options" | "list" | "get" | "start",
) {
  const db = getDb();
  const method = action === "start" ? "POST" : "GET";
  const endpoint =
    method +
    " /api/v1/ext/projects/[slug]/scratch-runs" +
    (action === "options" ? "/options" : runId ? "/[runId]" : "");

  return handleExt(
    request,
    {
      slug,
      db,
      method,
      endpoint,
      scopeLabel: action === "start" ? "scratch:start" : "scratch:read",
      publicCredentials: ["P"],
      successAuditInWork: action === "start",
    },
    async (context) => {
      try {
        const params = new URL(request.url).searchParams;
        const query = page.safeParse(Object.fromEntries(params));

        if (
          !query.success ||
          Object.keys(query.data).length !== params.size ||
          (action !== "list" && params.size)
        )
          return privateJson({ code: "CONFIG", message: "Invalid query" }, 400);
        if (action === "start")
          return await begin(db, { context, request, endpoint }, slug);
        if (action === "get" && !runId) throw unavailableScratchRun();

        return await scratchSnapshot(db, async (tx) => {
          await lockScratchReader(tx, context);
          if (action === "options") {
            const target = await project(tx, context.projectId);
            const placement = await resolveScratchEffectivePlacement(
              tx,
              target,
            );
            const runners = await (placement.addressed
              ? loadAddressedRunnerCatalog(tx)
              : loadRunnerCatalog(tx));
            const runnerIds = runners
              .filter((r) => r.enabled && r.ready)
              .map((r) => r.id)
              .sort()
              .slice(0, 100);
            let canStart = tokenHasScope(context.actor.scopes, "scratch:start");

            if (canStart)
              try {
                await requireProjectActionForUser(
                  personalScope(context).ownerUserId,
                  context.projectId,
                  "launchRun",
                );
              } catch (error) {
                if (!isMaisterError(error) || error.code !== "UNAUTHORIZED")
                  throw error;
                canStart = false;
              }
            const blockers = [
              ...(!runnerIds.length ? ["runner_unavailable"] : []),
              ...(!canStart ? ["scratch_start_required"] : []),
            ];

            return privateJson({
              runnerIds,
              allowedActions: blockers.length ? [] : ["start"],
              blockers,
            });
          }

          return scratchRows(tx, context, {
            runId,
            limit: query.data.limit ?? 50,
            cursor: query.data.cursor,
          });
        });
      } catch (error) {
        return scratchError(error);
      }
    },
  );
}
