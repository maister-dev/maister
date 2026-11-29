import { z } from "zod";

export const RESTORE_PENDING = "restore_pending";

const version = z.number().int().positive();
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const ref = z.string().trim().min(1).max(256);

export const claimReleaseStepSchema = z
  .object({ ttlSeconds: z.number().int().min(60).max(3600) })
  .strict();
export const dispatchReleaseStepSchema = z
  .object({ leaseEpoch: version })
  .strict();
export const recoverReleaseStepSchema = z
  .object({ mode: z.enum(["reconcile", "restore"]), targetRef: ref.nullish() })
  .strict();
export const releaseObservationSchema = z
  .object({
    sourceKind: z.enum([
      "native_package_attachment",
      "external_observer",
      "human_attestation",
    ]),
    verdict: z.enum(["verified", "mismatch", "failed"]),
    observedRef: ref,
    observedDigest: digest.nullish(),
    summary: z.string().trim().min(1).max(4000),
    evidence: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export type ReleaseObservationInput = z.infer<typeof releaseObservationSchema>;
export type InstalledState = {
  ref: string;
  digest: string | null;
  installId: string | null;
  attachmentId: string | null;
  effectiveGeneration: number | null;
};

export type Observation = {
  state: InstalledState;
  sourceKind: "native_package_attachment" | "external_observer";
  producer: string;
  observedAt: Date;
};
