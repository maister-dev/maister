import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export type GitPreviewObjectEnvironment = Readonly<{
  GIT_OBJECT_DIRECTORY: string;
  GIT_ALTERNATE_OBJECT_DIRECTORIES: "";
}>;

export async function isolatedGitPreviewObjects(
  temporaryIndex: string,
  repositoryObjects: string,
): Promise<GitPreviewObjectEnvironment> {
  const objects = join(dirname(temporaryIndex), "objects");
  const info = join(objects, "info");

  if (/[\r\n]/.test(repositoryObjects))
    throw new TypeError("Repository object directory must be a single path");
  await mkdir(info, { recursive: true, mode: 0o700 });
  await writeFile(join(info, "alternates"), repositoryObjects + "\n", {
    mode: 0o600,
  });

  return {
    GIT_OBJECT_DIRECTORY: objects,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: "",
  };
}

/** Staging into the disposable tree must not execute local clean filter commands. */
export function disableGitPreviewFilters(names: Buffer): string[] {
  const drivers = new Set<string>();

  for (const key of names.toString("utf8").split("\0")) {
    const driver = /^filter\.(.+)\.(?:clean|process|required)$/.exec(key)?.[1];

    if (driver === undefined) continue;
    if (/[=\r\n]/.test(driver))
      throw new TypeError("Unsupported Git filter name");
    drivers.add(driver);
  }

  return [...drivers].flatMap((driver) => [
    "-c",
    `filter.${driver}.clean=`,
    "-c",
    `filter.${driver}.process=`,
    "-c",
    `filter.${driver}.required=false`,
  ]);
}
