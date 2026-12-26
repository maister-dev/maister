import "server-only";

import path from "node:path";

import { z } from "zod";

import { branchNameSchema } from "@/lib/git-ref-names";
import { MaisterError } from "@/lib/errors";

// The rule lives in a client-safe module so the manifest schema can validate a
// public-branch template without importing this server-only one.
export { branchNameSchema };

export const absolutePathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (p) => path.isAbsolute(p) && !p.split(path.sep).includes(".."),
    "must be absolute with no '..' segments",
  );

export const gitRefSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[A-Za-z0-9_./-]+$/, "ref must match /^[A-Za-z0-9_./-]+$/")
  .refine((r) => !r.startsWith("-"), "ref must not start with '-'")
  .refine((r) => !r.includes(".."), "ref must not contain '..'")
  .refine((r) => !r.includes("@{"), "ref must not contain '@{'")
  .refine((r) => !r.endsWith("/"), "ref must not end with '/'")
  .refine((r) => !r.endsWith(".lock"), "ref must not end with .lock");

export const mergeBaseRefSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[A-Za-z0-9_./-]+$/, "ref must match /^[A-Za-z0-9_./-]+$/")
  .refine((r) => !r.includes(".."), "ref must not contain '..'")
  .refine((r) => !r.includes("@{"), "ref must not contain '@{'")
  .refine((r) => !r.endsWith("/"), "ref must not end with '/'")
  .refine((r) => !r.endsWith(".lock"), "ref must not end with .lock");

export const gitCommitSchema = z
  .string()
  .min(7)
  .max(64)
  .regex(/^[0-9a-fA-F]+$/, "commit must be hex");

// M22 Phase 4a (ADR-053): a repo-relative path/dir reachable by the workbench
// file reader. `ref` is server-state, but path/dir is query-controlled and
// UNTRUSTED — this rejects traversal (`..`), absolute / leading-`/`, leading-`-`
// (option injection), and NUL before git is ever shelled. Git plumbing cannot
// leave the repo object DB, so this is the outer ring of double confinement.
export const repoRelPathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine((p) => !p.includes("\0"), "no NUL")
  .refine((p) => !p.startsWith("/"), "must be relative")
  .refine((p) => !p.startsWith("-"), "no leading dash")
  .refine((p) => !p.split("/").includes(".."), "no .. segment");

export const remoteNameSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[A-Za-z0-9_./-]+$/, "remote must match /^[A-Za-z0-9_./-]+$/")
  .refine((r) => !r.startsWith("-"), "remote must not start with '-'");

export const commitMessageSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine((message) => !message.includes("\0"), "commit message has no NUL");

// ADR-181 D8: rescue refs live under the run's id in the shared ref namespace,
// so they outlive the worktree, the internal branch (`removeBranch` deletes
// `refs/heads/*` only) and the preserve path.
export const RESCUE_REF_ROOT = "refs/maister/rescue";
export const runIdSchema = z.string().guid();

export const DIFF_TRUNCATED_MARKER =
  "\n\n[maister: diff truncated — exceeded EXEC_MAX_BUFFER bound]\n";

export function validate<T>(
  schema: z.ZodType<T>,
  value: unknown,
  fieldName: string,
): T {
  const parsed = schema.safeParse(value);

  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => i.message).join("; ");

    throw new MaisterError("PRECONDITION", `Invalid ${fieldName}: ${msg}`);
  }

  return parsed.data;
}
