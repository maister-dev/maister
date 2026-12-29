import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  writeFile,
} from "node:fs/promises";
import { basename, isAbsolute, join, relative, sep } from "node:path";

import { MaisterError } from "./maister-error";
import { rewritePackageSkillFile } from "./package-skill-rewrite";

export const ADDRESSED_PACKAGE_SKILL_SLUG =
  /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/;

export type PackageSkillTreeWitness = Readonly<{
  slug: string;
  treeDigest: string;
}>;

export type AddressedPackageSkill = PackageSkillTreeWitness &
  Readonly<{
    projection?: Readonly<{ version: 1; packageName: string; alias: string }>;
  }>;

type DigestEntry =
  readonly ["directory", string] | readonly ["file", string, string];

function updateDigest(
  digest: ReturnType<typeof createHash>,
  entry: DigestEntry,
): void {
  digest.update(JSON.stringify(entry));
}

/** A captured Git tree has no empty directories. Rebuild its walk from sealed file hashes. */
export function packageSkillManifestDigest(
  files: readonly Readonly<{ path: string; sha256: string }>[],
): string {
  const entries = new Map<string, DigestEntry>([["", ["directory", ""]]]);

  for (const { path, sha256 } of files) {
    const parts = path.split("/");
    const name = join(...parts);

    for (let depth = 1; depth < parts.length; depth += 1) {
      const directory = join(...parts.slice(0, depth));

      entries.set(directory, ["directory", directory]);
    }
    entries.set(name, ["file", name, sha256]);
  }
  const byTreeOrder = (
    [, left]: DigestEntry,
    [, right]: DigestEntry,
  ): number => {
    const a = left.split(sep);
    const b = right.split(sep);

    for (let depth = 0; depth < Math.min(a.length, b.length); depth += 1) {
      if (a[depth] !== b[depth]) return a[depth] < b[depth] ? -1 : 1;
    }

    return a.length - b.length;
  };
  const digest = createHash("sha256");

  for (const entry of [...entries.values()].sort(byTreeOrder))
    updateDigest(digest, entry);

  return digest.digest("hex");
}

export async function confinedPackageSkillPath(
  root: string,
  file: string,
): Promise<string> {
  const target = await realpath(file);
  const name = relative(root, target);
  if (name === ".." || name.startsWith(".." + sep) || isAbsolute(name))
    throw new MaisterError(
      "CONFIG",
      "Package skill companion resolves outside its pin",
    );
  return target;
}

/** Hash the companion bytes a reader sees, using their names in the skill directory. */
async function digestTree(
  directory: string,
  resolveEntry: (file: string) => Promise<string>,
  observe?: {
    directory(name: string): Promise<void>;
    file(name: string, bytes: Buffer, mode: number): Promise<void>;
  },
): Promise<string> {
  const digest = createHash("sha256");
  const ancestors = new Set<string>();
  async function visit(relativeName: string): Promise<void> {
    const full = await resolveEntry(
      join(/* turbopackIgnore: true */ directory, relativeName),
    );
    const stat = await lstat(/* turbopackIgnore: true */ full);
    if (stat.isDirectory()) {
      if (ancestors.has(full))
        throw new MaisterError(
          "CONFIG",
          "Package skill companion contains a directory cycle",
        );
      ancestors.add(full);
      updateDigest(digest, ["directory", relativeName]);
      await observe?.directory(relativeName);
      for (const name of (await readdir(full)).sort())
        await visit(join(relativeName, name));
      ancestors.delete(full);
    } else if (stat.isFile()) {
      const bytes = await readFile(full);
      updateDigest(digest, [
        "file",
        relativeName,
        createHash("sha256").update(bytes).digest("hex"),
      ]);
      await observe?.file(relativeName, bytes, stat.mode);
    } else
      throw new MaisterError(
        "CONFIG",
        "A package skill tree contains a symlink or special file",
      );
  }
  await visit("");
  return digest.digest("hex");
}

type ProjectionDigests = Readonly<{
  sourceDigest: string;
  projectedDigest: string;
}>;

/** Bind both witnesses to the same bytes, including empty directories and companions. */
async function inspectPackageSkillProjection(
  source: string,
  names: ReadonlyMap<string, string>,
  destination?: string,
): Promise<ProjectionDigests> {
  const projected = createHash("sha256");
  const slug = basename(source);
  const sourceDigest = await digestTree(source, async (file) => file, {
    async directory(name) {
      updateDigest(projected, ["directory", name]);
      if (destination) await mkdir(join(destination, name));
    },
    async file(name, bytes, mode) {
      const content = rewritePackageSkillFile(
        name.split(sep).join("/"),
        bytes,
        names,
        slug,
      );
      updateDigest(projected, [
        "file",
        name,
        createHash("sha256").update(content).digest("hex"),
      ]);
      if (destination)
        await writeFile(join(destination, name), content, {
          flag: "wx",
          mode: mode & 0o777,
        });
    },
  });

  return { sourceDigest, projectedDigest: projected.digest("hex") };
}

/** The caller owns a fresh staging directory and verifies the returned source witness before publication. */
export function projectPackageSkillTree(
  source: string,
  destination: string,
  names: ReadonlyMap<string, string>,
): Promise<ProjectionDigests> {
  return inspectPackageSkillProjection(source, names, destination);
}

/** Rebuild the expected witness on retry without trusting previously materialized files. */
export function projectedPackageSkillDigests(
  source: string,
  names: ReadonlyMap<string, string>,
): Promise<ProjectionDigests> {
  return inspectPackageSkillProjection(source, names);
}

/** Destination witnesses must contain regular files and directories only. */
export function packageSkillTreeDigest(directory: string): Promise<string> {
  return digestTree(directory, async (file) => file);
}

/** Source links may address companions inside the same immutable bundle. */
export async function packageSkillSourceDigest(
  directory: string,
  bundle: string,
): Promise<string> {
  const root = await realpath(bundle);
  return digestTree(directory, (file) => confinedPackageSkillPath(root, file));
}

export type PackageSkillView = {
  skillsDigest: string;
  settingsDigest?: string;
};
