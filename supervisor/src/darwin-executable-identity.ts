import { lstat, realpath } from "node:fs/promises";

export type DarwinExecutableIdentity = Readonly<{
  path: string;
  device: bigint;
  inode: bigint;
  size: bigint;
  changeNs: bigint;
}>;

export async function captureDarwinExecutableIdentity(
  executable: string,
): Promise<DarwinExecutableIdentity> {
  const path = await realpath(executable);
  const stat = await lstat(path, { bigint: true });

  if (!stat.isFile() || (stat.mode & 0o111n) === 0n)
    throw new Error(
      "Darwin fixture executable must be an executable regular file",
    );

  return {
    path,
    device: stat.dev,
    inode: stat.ino,
    size: stat.size,
    changeNs: stat.ctimeNs,
  };
}

export async function verifyExecutableIdentity(
  executable: string,
  expected: DarwinExecutableIdentity,
): Promise<string> {
  const actual = await captureDarwinExecutableIdentity(executable);

  if (
    actual.path !== expected.path ||
    actual.device !== expected.device ||
    actual.inode !== expected.inode ||
    actual.size !== expected.size ||
    actual.changeNs !== expected.changeNs
  )
    throw new Error(
      `Darwin fixture executable identity changed before launch: ${executable}`,
    );

  return actual.path;
}
