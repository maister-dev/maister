import { z } from "zod";

export const browserReview = z.strictObject({
  reviewId: z.uuidv4(),
  reviewRevision: z.int().positive().max(2_147_483_647),
  state: z.literal("reviewing"),
  owner: z.string().min(1),
  decisionNonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
  displayDigest: z.string().regex(/^[0-9a-f]{64}$/u),
  expiresAt: z.iso.datetime(),
  display: z.strictObject({
    label: z.string().min(1).max(128),
    platform: z.enum(["darwin", "linux", "win32"]),
    arch: z.enum(["arm64", "x64"]),
    keyFingerprint: z.string().regex(/^[0-9a-f]{64}$/u),
    userCode: z.string().regex(/^[A-HJ-NP-Z2-9]{4}(?:-[A-HJ-NP-Z2-9]{4}){2}$/u),
  }),
});

export const terminalStates = [
  "rejected",
  "cancelled",
  "expired",
  "policy_invalid",
] as const;
const base = {
  type: z.literal("hostAuthorizationState"),
  revision: z
    .string()
    .regex(/^[1-9][0-9]{0,18}$/u)
    .transform(BigInt),
  occurredAt: z.iso.datetime(),
};
const hostId = z.string().min(1).max(128);

export const browserObservation = z.discriminatedUnion("state", [
  z.strictObject({
    ...base,
    state: z.enum(["reviewing", "approved", ...terminalStates]),
  }),
  z.strictObject({
    ...base,
    state: z.literal("connected"),
    connected: z.literal(true),
    hostId,
  }),
  z.strictObject({
    ...base,
    state: z.literal("disconnected"),
    connected: z.literal(false),
    hostId,
  }),
]);

export type BrowserReview = z.infer<typeof browserReview>;
export type BrowserObservation = z.infer<typeof browserObservation>;
