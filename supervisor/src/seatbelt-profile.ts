import type { Stats } from "node:fs";

import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  normalize,
  relative,
  sep,
} from "node:path";
import { geteuid } from "node:process";

export const SEATBELT_POLICY_VERSION = 1;

const SYSTEM_READ_ROOTS: readonly string[] = [
  "/System/Library",
  "/usr/lib",
  "/System/Volumes/Preboot/Cryptexes/OS/System/Library/dyld",
];
export const HOMEBREW_READ_ROOTS: readonly string[] = [
  "/opt/homebrew/Cellar",
  "/opt/homebrew/opt",
  "/opt/homebrew/lib",
];
export const HOMEBREW_OPENSSL_READ_FILES: readonly string[] = [
  "/opt/homebrew/etc/openssl@3/openssl.cnf",
  "/opt/homebrew/etc/openssl@4/openssl.cnf",
  "/opt/homebrew/etc/ca-certificates/cert.pem",
];
const HOMEBREW_PREFIX = "/opt/homebrew";
const HOMEBREW_EXCLUDED_ROOTS: readonly string[] = [
  "/opt/homebrew/etc",
  "/opt/homebrew/var",
];

export async function collectHomebrewReadGrants(): Promise<
  Readonly<{
    readOnlyRoots: readonly string[];
    readFiles: readonly string[];
  }>
> {
  const readOnlyRoots: string[] = [];
  const readFiles: string[] = [];

  for (const root of HOMEBREW_READ_ROOTS) {
    const metadata = await lstat(root).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    });

    if (
      metadata?.isDirectory() &&
      (await realpath(root).catch(() => null)) === root
    )
      readOnlyRoots.push(root);
  }

  for (const file of HOMEBREW_OPENSSL_READ_FILES) {
    const metadata = await lstat(file).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    });

    if (
      metadata?.isFile() &&
      metadata.nlink === 1 &&
      (await realpath(file).catch(() => null)) === file
    )
      readFiles.push(file);
  }

  return { readOnlyRoots, readFiles };
}
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/u;
const PRODUCER_BASENAME =
  /^[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}\.([1-9][0-9]{0,9})\.producer$/u;

type ProducerFiles = Readonly<{
  root: string;
  paths: readonly string[];
}>;

export type SeatbeltGrants = Readonly<{
  executables: readonly string[];
  readFiles: readonly string[];
  readOnlyRoots: readonly string[];
  writableRoots: readonly string[];
  protectedFiles?: readonly string[];
  protectedRoots?: readonly string[];
  producerFiles?: ProducerFiles;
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

async function validateProducerFiles(
  { root, paths }: ProducerFiles,
  uid: number,
): Promise<void> {
  await validatePaths(
    [root],
    (metadata) =>
      metadata.isDirectory() &&
      metadata.uid === uid &&
      (metadata.mode & 0o022) === 0,
    "runtime object producer root",
  );
  if (
    paths.length < 1 ||
    paths.length > 2 ||
    new Set(paths).size !== paths.length
  )
    throw new SeatbeltProfileError(
      "Seatbelt requires distinct assigned output producer files",
    );

  for (const path of paths) {
    const name = PRODUCER_BASENAME.exec(basename(path));

    if (
      path !== join(root, basename(path)) ||
      !name ||
      Number(name[1]) > 2_147_483_647
    )
      throw new SeatbeltProfileError(
        "Invalid Seatbelt output producer file grant",
      );
    try {
      await lstat(path);
    } catch (cause) {
      // An allocated output does not exist until the producer emits it.
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw new SeatbeltProfileError(
        "Unavailable Seatbelt output producer file",
        { cause },
      );
    }
    await validatePaths(
      [path],
      (metadata) =>
        metadata.isFile() &&
        metadata.nlink === 1 &&
        metadata.uid === uid &&
        (metadata.mode & 0o022) === 0,
      "output producer file",
    );
  }
}

/** Revalidate and compile host-reviewed grants for an offline Darwin workload. */
export async function prepareSeatbeltProfile(
  grants: SeatbeltGrants,
): Promise<SeatbeltProfile> {
  const {
    executables,
    readFiles,
    readOnlyRoots,
    writableRoots,
    producerFiles,
  } = grants;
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
    producerFiles && validateProducerFiles(producerFiles, uid),
  ]);

  const trustedReadRoots = [...SYSTEM_READ_ROOTS, ...readOnlyRoots];
  const protectedDirectories = [...trustedReadRoots, ...protectedRoots];
  const producerPaths = producerFiles?.paths ?? [];

  if (
    [...readOnlyRoots, ...writableRoots].some(
      (root) =>
        root === HOMEBREW_PREFIX ||
        HOMEBREW_EXCLUDED_ROOTS.some(
          (excluded) => contains(root, excluded) || contains(excluded, root),
        ),
    ) ||
    executables.some((path) =>
      HOMEBREW_EXCLUDED_ROOTS.some((excluded) => contains(excluded, path)),
    ) ||
    readFiles.some(
      (path) =>
        !HOMEBREW_OPENSSL_READ_FILES.includes(path) &&
        HOMEBREW_EXCLUDED_ROOTS.some((excluded) => contains(excluded, path)),
    )
  ) {
    throw new SeatbeltProfileError(
      "Seatbelt cannot grant /opt/homebrew or /opt/homebrew/{etc,var}",
    );
  }

  if (
    producerFiles &&
    ([...trustedReadRoots, ...writableRoots].some(
      (root) =>
        contains(root, producerFiles.root) ||
        contains(producerFiles.root, root),
    ) ||
      [...readFiles, ...executables].some((path) =>
        contains(producerFiles.root, path),
      ) ||
      producerPaths.some(
        (path) =>
          protectedFiles.includes(path) ||
          protectedRoots.some((root) => contains(root, path)),
      ))
  )
    throw new SeatbeltProfileError(
      "Seatbelt output producer grants overlap incompatible file access",
    );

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
    [...readPaths, ...readableRoots, ...producerPaths].flatMap(ancestors),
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

  const producerLiterals = filters(producerPaths, []).join(" ");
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
    ...(producerPaths.length
      ? [
          `(allow file-read-metadata file-test-existence ${producerLiterals})`,
          // New regular output is allowed at the literal name. Directory and
          // link creation, rename, unlink and permission changes stay denied.
          `(allow file-read-data file-write-data file-write-create (require-all (vnode-type REGULAR-FILE) (require-any ${producerLiterals})))`,
        ]
      : []),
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
