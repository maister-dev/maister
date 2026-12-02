import { createHash, createPublicKey, verify } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";

export const supervisorArchiveName =
  /^maister-supervisor-[A-Za-z0-9.+-]+\.tar\.gz$/u;

/** Verify the detached signature and hash over the exact archive to be extracted. */
export async function verifySupervisorArchive(archive, verificationKeyFile) {
  const name = basename(archive);
  if (!supervisorArchiveName.test(name)) {
    throw new Error("Expected a versioned supervisor archive");
  }
  const key = createPublicKey(await readFile(verificationKeyFile));
  const checksum = await readFile(archive + ".sha256");
  const signature = await readFile(archive + ".sha256.sig");
  if (
    key.asymmetricKeyType !== "ed25519" ||
    checksum.length !== 67 + name.length ||
    signature.length !== 64 ||
    !verify(null, checksum, key, signature)
  ) {
    throw new Error("The supervisor archive checksum signature is invalid");
  }
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(archive)) hash.update(chunk);
  const digest = hash.digest("hex");
  if (checksum.toString("utf8") !== `${digest}  ${name}\n`) {
    throw new Error(
      "The supervisor archive digest does not match its signed checksum",
    );
  }
  return digest;
}
