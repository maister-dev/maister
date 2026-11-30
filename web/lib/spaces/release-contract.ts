import { z } from "zod";

import { supportsNativeReleaseQualification } from "./release-matrix";

const id = z.string().uuid();
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const tier = z.enum(["dev", "staging", "canary", "production"]);
const key = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/);
const nonempty = (max: number) => z.string().trim().min(1).max(max);
const packageName = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-z0-9][a-z0-9._-]*$/);
const releaseTag = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/);

export const releaseTargetSchema = z
  .object({
    projectId: id,
    targetKey: key,
    displayName: nonempty(120),
    targetKind: z.enum(["native_project_package", "external_environment"]),
    environmentTier: tier,
    packageName: packageName.nullish(),
    canonicalTargetRef: nonempty(230).nullish(),
  })
  .strict()
  .refine((target) =>
    target.targetKind === "native_project_package"
      ? Boolean(target.packageName) && !target.canonicalTargetRef
      : !target.packageName && Boolean(target.canonicalTargetRef),
  );

const pin = z
  .object({
    projectId: id,
    commitSha: sha,
    packageName: packageName.nullish(),
    packageTag: releaseTag.nullish(),
    peeledSha: sha.nullish(),
    materialDigest: digest.nullish(),
    engineVersion: nonempty(64).nullish(),
  })
  .strict()
  .refine((value) =>
    [
      value.packageName,
      value.packageTag,
      value.peeledSha,
      value.materialDigest,
    ].every((entry) => Boolean(entry) === Boolean(value.packageName)),
  );
const tuple = z.object({ pins: z.array(pin).length(2) }).strict();
const requestedStep = z
  .object({
    targetId: id,
    stepKind: z.enum([
      "native_package_adopt",
      "external_deploy",
      "joint_verify",
      "rollback",
    ]),
    expectedRef: nonempty(256),
    expectedDigest: digest,
  })
  .strict();

export const releaseSetSchema = z
  .object({
    expectedAgreementRevision: z.number().int().min(1).max(2147483647),
    environmentTier: tier,
    contractVersion: nonempty(64),
    baselineTuple: tuple,
    candidateTuple: tuple,
    declaredOrders: z.array(z.array(id).min(1).max(50)).max(16).optional(),
    steps: z.array(requestedStep).min(1).max(50),
  })
  .strict()
  .refine(
    ({ baselineTuple, candidateTuple }) =>
      supportsNativeReleaseQualification(baselineTuple, candidateTuple),
    {
      message:
        "Pin the same platform and package projects in both release tuples",
    },
  );

export const releaseActionSchema = z
  .object({
    action: z.enum(["recheck", "hold", "apply_next", "reconcile", "recover"]),
  })
  .strict();

export type RequestedReleaseStep = z.infer<typeof requestedStep>;
export type CreateReleaseTargetInput = z.infer<typeof releaseTargetSchema>;
export type CreateReleaseSetInput = z.infer<typeof releaseSetSchema>;
