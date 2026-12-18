import "server-only";
import type { Db } from "./execution-host/db";
import type { DiscoveryPreview } from "../../runtime/execution-host-registration";
import { eq } from "drizzle-orm";
import { parseProjectConfig } from "./config";
import { MaisterError, isMaisterError } from "./errors";
import { databaseNow } from "./execution-host/enrollment/invitations";
import {
  projectRegistrationIntents as intents,
  projectHostOperations as operations,
} from "./db/schema";
import {
  activeInspection,
  lockRegistrationIntent,
  registrationPreview,
  staleRegistration,
} from "./project-registration-intent";

type Operation = typeof operations.$inferSelect;
type Failure = Readonly<{ errorCode: string; errorReason: string }>;
export async function failInspection(
  db: Db,
  op: Operation,
  failure: Failure,
): Promise<void> {
  if (!op.registrationIntentId) return;
  const i = await lockRegistrationIntent(db, op.registrationIntentId);
  if (
    (i.state !== "inspecting" && i.state !== "reviewed") ||
    op.consentEpoch !== i.consentEpoch ||
    op.requestPayload.previewRevision !== i.previewRevision
  )
    return;
  const now = await databaseNow(db);
  await db
    .update(intents)
    .set({
      state: "failed",
      ...failure,
      manifestSnapshot: null,
      updatedAt: now,
    })
    .where(eq(intents.id, i.id));
}
type ManifestSnapshotOutcome =
  | {
      ok: true;
      snapshot: {
        object: Extract<DiscoveryPreview, { manifestState: "present" }>["manifest"];
        raw: string;
        name: string;
      } | null;
    }
  | { ok: false; failure: Failure };

function manifestSnapshot(
  preview: DiscoveryPreview,
  bytes: Buffer,
): ManifestSnapshotOutcome {
  if (preview.manifestState === "absent") return { ok: true, snapshot: null };
  if (!bytes.length || !Buffer.from(bytes.toString("utf8")).equals(bytes))
    return {
      ok: false,
      failure: { errorCode: "CONFIG", errorReason: "source_manifest_invalid" },
    };
  const raw = bytes.toString("utf8");
  try {
    const config = parseProjectConfig(raw, "maister.yaml");
    const snapshot = {
      object: preview.manifest,
      raw,
      name: config.project.name,
    };
    if (Buffer.byteLength(JSON.stringify(snapshot)) > 1_048_480)
      return {
        ok: false,
        failure: {
          errorCode: "PRECONDITION",
          errorReason: "source_limit_exceeded",
        },
      };
    return { ok: true, snapshot };
  } catch (error) {
    if (!isMaisterError(error) || error.code !== "CONFIG") throw error;
    return {
      ok: false,
      failure: { errorCode: "CONFIG", errorReason: "source_manifest_invalid" },
    };
  }
}

export async function applyInspection(
  db: Db,
  op: Operation,
  preview: DiscoveryPreview,
  bytes: Buffer,
): Promise<Failure | null> {
  const claim = await activeInspection(db, op);
  if (
    preview.intentId !== claim.intentId ||
    preview.previewRevision !== claim.previewRevision
  )
    staleRegistration();
  const outcome = manifestSnapshot(preview, bytes);
  if (!outcome.ok) {
    await failInspection(db, op, outcome.failure);
    return outcome.failure;
  }
  const { snapshot } = outcome;
  if (claim.step === "confirm") {
    const original = registrationPreview(
      await lockRegistrationIntent(db, claim.intentId),
    );
    if (original.previewDigest !== preview.previewDigest) {
      const failure = {
        errorCode: "CONFLICT",
        errorReason: "registration_preview_stale",
      };
      await failInspection(db, op, failure);
      return failure;
    }
    return null;
  }
  await db
    .update(intents)
    .set({
      state: "reviewed",
      manifestSnapshot: snapshot,
      manifestDigest: snapshot?.object.sha256 ?? null,
      observedDefaultRef: preview.ref,
      observedCommit: preview.commit,
      manifestState: preview.manifestState,
      updatedAt: await databaseNow(db),
    })
    .where(eq(intents.id, claim.intentId));
  return null;
}
