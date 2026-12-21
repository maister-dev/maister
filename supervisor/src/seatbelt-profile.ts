import type { Stats } from "node:fs";

import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, normalize, relative, sep } from "node:path";
import { geteuid } from "node:process";

export const SEATBELT_POLICY_VERSION = 1;

const SYSTEM_READ_ROOTS: readonly string[] = [
  "/System/Library",
  "/usr/lib",
  "/System/Volumes/Preboot/Cryptexes/OS/System/Library/dyld",
];
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/u;

export type SeatbeltGrants = Readonly<{
  executables: readonly string[];
  readFiles: readonly string[];
  readOnlyRoots: readonly string[];
  writableRoots: readonly string[];
  protectedFiles?: readonly string[];
  protectedRoots?: readonly string[];
}>;

export type SeatbeltProfile = Readonly<{
  source: string;
  sha256: string;
  policyVersion: typeof SEATBELT_POLICY_VERSION;
}>;

export class SeatbeltProfileError extends Error {
  override name = "SeatbeltProfileError";
}

async function validatePaths(
  paths: readonly string[],
  matchesGrant: (metadata: Stats) => boolean,
  grant: string,
): Promise<void> {
  for (const path of paths) {
    if (
      !isAbsolute(path) ||
      path === sep ||
      normalize(path) !== path ||
      CONTROL_CHARACTERS.test(path)
    ) {
      throw new SeatbeltProfileError(`Invalid Seatbelt ${grant} grant`);
    }
    const metadata = await lstat(path).catch((cause: unknown) => {
      throw new SeatbeltProfileError(`Unavailable Seatbelt ${grant} grant`, {
        cause,
      });
    });
    const physicalPath = await realpath(path).catch((cause: unknown) => {
      throw new SeatbeltProfileError(`Unavailable Seatbelt ${grant} grant`, {
        cause,
      });
    });

    if (physicalPath !== path || !matchesGrant(metadata)) {
      throw new SeatbeltProfileError(`Invalid Seatbelt ${grant} grant`);
    }
  }
}

function contains(root: string, path: string): boolean {
  const remaining = relative(root, path);

  return (
    remaining !== ".." &&
    !remaining.startsWith(`..${sep}`) &&
    !isAbsolute(remaining)
  );
}

function ancestors(path: string): readonly string[] {
  const parents: string[] = [];

  for (let parent = dirname(path); parent !== path; parent = dirname(parent)) {
    parents.push(parent);
    path = parent;
  }

  return parents;
}

const literal = (path: string): string => `(literal ${JSON.stringify(path)})`;
const subpath = (path: string): string => `(subpath ${JSON.stringify(path)})`;

function filters(
  files: readonly string[],
  roots: readonly string[],
): readonly string[] {
  return [
    ...[...new Set(files)].sort().map(literal),
    ...[...new Set(roots)].sort().map(subpath),
  ];
}

/** Revalidate and compile host-reviewed grants for an offline Darwin workload. */
export async function prepareSeatbeltProfile(
  grants: SeatbeltGrants,
): Promise<SeatbeltProfile> {
  const { executables, readFiles, readOnlyRoots, writableRoots } = grants;
  const protectedFiles = grants.protectedFiles ?? [];
  const protectedRoots = grants.protectedRoots ?? [];
  const uid = geteuid?.();

  if (uid === undefined || executables.length === 0) {
    throw new SeatbeltProfileError(
      "Seatbelt requires a POSIX owner and exact executables",
    );
  }

  const singleFile = (metadata: Stats): boolean =>
    metadata.isFile() && metadata.nlink === 1;
  const directory = (metadata: Stats): boolean => metadata.isDirectory();

  await Promise.all([
    validatePaths(
      executables,
      (metadata) =>
        singleFile(metadata) &&
        (metadata.mode & 0o111) !== 0 &&
        (metadata.mode & 0o6022) === 0,
      "executable",
    ),
    validatePaths(readFiles, singleFile, "read file"),
    validatePaths(readOnlyRoots, directory, "read root"),
    validatePaths(
      writableRoots,
      (metadata) =>
        metadata.isDirectory() &&
        metadata.uid === uid &&
        (metadata.mode & 0o022) === 0,
      "writable root",
    ),
    validatePaths(protectedFiles, singleFile, "protected file"),
    validatePaths(protectedRoots, directory, "protected root"),
  ]);

  const trustedReadRoots = [...SYSTEM_READ_ROOTS, ...readOnlyRoots];
  const protectedDirectories = [...trustedReadRoots, ...protectedRoots];

  for (const [index, root] of writableRoots.entries()) {
    if (
      protectedDirectories.some((protectedRoot) =>
        contains(protectedRoot, root),
      ) ||
      SYSTEM_READ_ROOTS.some((systemRoot) => contains(root, systemRoot)) ||
      executables.some((executable) => contains(root, executable)) ||
      writableRoots
        .slice(0, index)
        .some((other) => contains(other, root) || contains(root, other))
    ) {
      throw new SeatbeltProfileError(
        "Seatbelt writable grants overlap an incompatible root or executable",
      );
    }
  }
  if (
    executables.some(
      (path) =>
        protectedFiles.includes(path) ||
        protectedRoots.some((root) => contains(root, path)),
    )
  ) {
    throw new SeatbeltProfileError(
      "Seatbelt executable overlaps a protected grant",
    );
  }

  const readPaths = [...executables, ...readFiles];
  const readableRoots = [...trustedReadRoots, ...writableRoots];
  const read = filters(readPaths, readableRoots);
  const metadata = filters(
    [...readPaths, ...readableRoots].flatMap(ancestors),
    [],
  );
  const hidden = filters(protectedFiles, protectedRoots);
  const immutableFiles = [...readFiles, ...protectedFiles];
  const immutableRoots = [...readOnlyRoots, ...protectedRoots];
  const writes = [...writableRoots].sort().map((root) => {
    const childFiles = immutableFiles.filter((path) => contains(root, path));
    const childRoots = immutableRoots.filter((path) => contains(root, path));
    // Keep the root and ancestors of immutable descendants from being renamed.
    const blockedParents = [...childFiles, ...childRoots]
      .flatMap(ancestors)
      .filter((path) => contains(root, path));
    const exclusions = filters(
      [root, ...childFiles, ...blockedParents],
      childRoots,
    );

    return `(allow file-write* (require-all ${subpath(root)} (require-not (require-any ${exclusions.join(" ")}))))`;
  });

  const source = [
    "(version 1)",
    "(deny default)",
    "(allow process-fork)",
    // dyld opens the root directory before resolving the system cache path.
    '(allow file-read-data (literal "/"))',
    `(allow process-exec ${filters(executables, []).join(" ")})`,
    `(allow file-read-metadata file-test-existence ${metadata.join(" ")})`,
    `(allow file-read* file-test-existence ${read.join(" ")})`,
    `(allow file-map-executable ${filters(executables, trustedReadRoots).join(" ")})`,
    ...writes,
    ...(hidden.length === 0
      ? []
      : [
          `(deny file-read* file-test-existence file-map-executable ${hidden.join(" ")})`,
        ]),
  ].join("\n");

  return {
    source,
    sha256: createHash("sha256").update(source).digest("hex"),
    policyVersion: SEATBELT_POLICY_VERSION,
  };
}
