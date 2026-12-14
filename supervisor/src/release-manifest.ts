import { readFileSync } from "node:fs";

import { z } from "zod";

const RELEASE_VERSION =
  /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;

export function isReleaseVersion(value: string): boolean {
  const match = RELEASE_VERSION.exec(value);
  return (
    match !== null &&
    (match[4]?.split(".").every((part) => !/^0[0-9]+$/u.test(part)) ?? true)
  );
}

const ReleaseManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    connectorStateReader: z.literal(2).optional(),
    release: z.string().max(128).refine(isReleaseVersion),
    buildId: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u)
      .refine(
        (value) =>
          !["development", "unknown", "placeholder"].includes(
            value.toLowerCase(),
          ),
      ),
    revision: z
      .string()
      .regex(/^[a-f0-9]{40}$/u)
      .refine((value) => value !== "0".repeat(40)),
    target: z.string().regex(/^[a-z0-9]+-[a-z0-9]+$/u),
    backend: z
      .object({
        id: z.literal("host-process"),
        version: z.string().min(1).max(128),
      })
      .strict(),
  })
  .strict();

export type SupervisorRelease = z.infer<typeof ReleaseManifestSchema>;

export const installedReleaseManifest = new URL(
  "../release-manifest.json",
  import.meta.url,
);

function isMissingFile(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  );
}

export function readSupervisorRelease(file: string | URL): SupervisorRelease {
  const bytes = readFileSync(file);
  if (bytes.length > 4096)
    throw new Error(
      "invalid supervisor release manifest: maximum size is 4096 bytes",
    );

  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch (cause) {
    throw new Error("invalid supervisor release manifest: invalid JSON", {
      cause,
    });
  }

  const result = ReleaseManifestSchema.safeParse(parsed);
  if (!result.success) {
    const fields = result.error.issues
      .map((issue) => issue.path.map(String).join("."))
      .join(", ");
    throw new Error(
      `invalid supervisor release manifest: check fields ${fields}`,
    );
  }
  return result.data;
}

export function readInstalledSupervisorRelease(): SupervisorRelease | null {
  try {
    return readSupervisorRelease(installedReleaseManifest);
  } catch (error) {
    if (isMissingFile(error)) return null;
    throw error;
  }
}
