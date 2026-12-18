import { and, eq, isNull } from "drizzle-orm";

import { privateJson } from "@/lib/api/private-json";
import { getDb } from "@/lib/db/client";
import {
  projectTokens,
  projects,
  runWaits,
  runWaitDeliveries,
} from "@/lib/db/schema";
import { handleExt } from "@/lib/tokens/ext-handler";
import { projectWaitSignalGrant } from "@/lib/waits/authority";
import {
  pushSignalIssuer,
  readWaitClock,
  signalWaitOutcomes,
} from "@/lib/waits/store";

const endpoint = "/api/v1/ext/runs/{runId}/waits/{waitId}/status";
const missing = () =>
  privateJson({ code: "NOT_FOUND", message: "Wait not found" }, 404);

export async function GET(
  request: Request,
  context: { params: Promise<{ runId: string; waitId: string }> },
) {
  const { runId, waitId } = await context.params;
  const db = getDb();

  return handleExt(
    request,
    {
      endpoint,
      method: "GET",
      db,
      scopeLabel: "waits:signal",
      publicCredentials: ["S"],
    },
    async ({ actor, projectId }) => {
      const params = new URL(request.url).searchParams;
      const receiptId = params.get("receiptId");

      if (
        params.size > 1 ||
        (params.size === 1 &&
          (!receiptId || receiptId.length > 256 || receiptId.includes("\0")))
      )
        return privateJson(
          { code: "CONFIG", message: "Invalid receipt selector" },
          400,
        );

      return db.transaction(async (tx) => {
        const [wait] = await tx
          .select({ wait: runWaits })
          .from(runWaits)
          .innerJoin(
            projects,
            and(
              eq(projects.id, runWaits.projectId),
              isNull(projects.archivedAt),
            ),
          )
          .innerJoin(
            projectTokens,
            projectWaitSignalGrant(projectId, actor.tokenId),
          )
          .where(
            and(
              eq(runWaits.id, waitId),
              eq(runWaits.projectId, projectId),
              eq(runWaits.runId, runId),
            ),
          )
          .for("share");

        if (!wait) return missing();
        const row = wait.wait;
        const issuer = pushSignalIssuer(row);
        const binding = row.condition.parameters.name;

        if (
          (issuer !== undefined && issuer !== actor.tokenId) ||
          !signalWaitOutcomes(row).length ||
          typeof binding !== "string"
        )
          return missing();
        const receipts = await tx
          .select({
            id: runWaitDeliveries.id,
            application: runWaitDeliveries.application,
            disposition: runWaitDeliveries.disposition,
          })
          .from(runWaitDeliveries)
          .where(
            and(
              eq(runWaitDeliveries.waitId, waitId),
              eq(runWaitDeliveries.sourceKind, "project_token"),
              eq(runWaitDeliveries.sourceId, actor.tokenId),
              receiptId ? eq(runWaitDeliveries.id, receiptId) : undefined,
            ),
          )
          .limit(2);

        if (receipts.length > 1)
          return privateJson(
            { code: "CONFLICT", message: "Specify the original receiptId" },
            409,
          );
        const [receipt] = receipts;

        if (!receipt && (receiptId || !issuer)) return missing();
        if (!issuer && receipt?.disposition !== "accepted") return missing();
        const now = await readWaitClock(tx);
        const end =
          row.state === "reserved" ? row.reservedUntil : row.deadlineAt;
        const reservation =
          row.state === "closed" || row.state === "resolved"
            ? "closed"
            : end && end <= now
              ? "expired"
              : row.state === "reserved"
                ? "reserved"
                : "pending";

        return privateJson({
          occurrenceId: waitId,
          binding,
          head: row.bindingHeadSha ?? undefined,
          receiptId: receipt?.id,
          reservation,
          reservedUntil: row.reservedUntil?.toISOString(),
          deadline: row.deadlineAt?.toISOString() ?? null,
          delivery: receipt
            ? receipt.disposition === "accepted"
              ? "delivered"
              : "failed"
            : "pending",
          application:
            receipt?.application ??
            (reservation === "closed" || reservation === "expired"
              ? "not_applied"
              : "pending"),
        });
      });
    },
  );
}
