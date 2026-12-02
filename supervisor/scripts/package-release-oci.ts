import { execFileSync } from "node:child_process";
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign,
} from "node:crypto";
import { createReadStream } from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { z } from "zod";

import { verifySupervisorArchive } from "../../runtime/supervisor-release-verification.mjs";
import { readSupervisorRelease } from "../src/release-manifest";

const { values } = parseArgs({
  options: {
    archive: { type: "string" },
    "verification-key": { type: "string" },
    "signing-key-file": { type: "string" },
    "output-dir": { type: "string" },
  },
});

if (
  !values.archive ||
  !values["verification-key"] ||
  !values["signing-key-file"] ||
  !values["output-dir"]
) {
  throw new Error(
    "Pass --archive, --verification-key, --signing-key-file and --output-dir",
  );
}

const archive = resolve(values.archive);
const archiveName = basename(archive);
const verificationKey = resolve(values["verification-key"]);
const signingKey = createPrivateKey(await readFile(values["signing-key-file"]));
const trustedKey = createPublicKey(await readFile(verificationKey));
if (
  signingKey.asymmetricKeyType !== "ed25519" ||
  !createPublicKey(signingKey).equals(trustedKey)
) {
  throw new Error(
    "The OCI release requires the Ed25519 signing key trusted for the supervisor archive",
  );
}

const output = resolve(values["output-dir"]);
await mkdir(output, { recursive: true });
const staging = await mkdtemp(join(output, ".oci-candidate-"));
try {
  const context = join(staging, "context");
  await mkdir(context);
  const candidate = join(context, archiveName);
  await Promise.all([
    ...["", ".sha256", ".sha256.sig"].map((suffix) =>
      copyFile(archive + suffix, candidate + suffix),
    ),
    copyFile(verificationKey, join(context, "release-verification.pem")),
  ]);
  const archiveSha256 = await verifySupervisorArchive(
    candidate,
    join(context, "release-verification.pem"),
  );
  const manifestPath = join(staging, "release-manifest.json");
  await writeFile(
    manifestPath,
    execFileSync(
      "tar",
      ["-xOzf", candidate, "supervisor/release-manifest.json"],
      {
        maxBuffer: 4096,
        timeout: 120_000,
      },
    ),
  );
  const manifest = readSupervisorRelease(manifestPath);
  const platform =
    manifest.target === "linux-x64"
      ? "linux/amd64"
      : manifest.target === "linux-arm64"
        ? "linux/arm64"
        : undefined;
  if (!platform)
    throw new Error(
      `Supervisor OCI packaging requires a supported Linux archive, received ${manifest.target}`,
    );
  const expectedArchive = `maister-supervisor-${manifest.release}-${manifest.target}-${manifest.buildId}.tar.gz`;
  if (archiveName !== expectedArchive)
    throw new Error(
      "The signed archive name does not match its embedded artifact identity",
    );

  const image = `maister-supervisor-${manifest.release}-${manifest.target}-${manifest.buildId}.oci.tar`;
  const imagePath = join(staging, image);
  const imageMetadata = join(staging, "image-metadata.json");
  const dockerfile = fileURLToPath(
    new URL(
      "../../deploy/maister-supervisor.release.Dockerfile",
      import.meta.url,
    ),
  );
  execFileSync(
    "docker",
    [
      "buildx",
      "build",
      "--platform",
      platform,
      "--provenance=false",
      "--file",
      dockerfile,
      "--build-arg",
      `ARCHIVE=${archiveName}`,
      "--metadata-file",
      imageMetadata,
      "--output",
      `type=oci,dest=${imagePath}`,
      context,
    ],
    { stdio: "inherit" },
  );

  const metadata = z
    .object({
      "containerimage.digest": z.string().regex(/^sha256:[a-f0-9]{64}$/u),
    })
    .parse(JSON.parse(await readFile(imageMetadata, "utf8")));
  const digest = metadata["containerimage.digest"];
  const entry = z.object({ digest: z.literal(digest) });
  const readImageMember = (name: string): Buffer =>
    execFileSync("tar", ["-xOf", imagePath, name], {
      maxBuffer: 65_536,
      timeout: 120_000,
    });
  z.object({ manifests: z.tuple([entry]) }).parse(
    JSON.parse(readImageMember("index.json").toString("utf8")),
  );
  const member = readImageMember(`blobs/sha256/${digest.slice(7)}`);
  if (
    `sha256:${createHash("sha256").update(member).digest("hex")}` !== digest
  ) {
    throw new Error(
      "The OCI image bytes do not match the exported manifest digest",
    );
  }
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(imagePath)) hash.update(chunk);
  const receipt = {
    schemaVersion: 1,
    manifest,
    archive: { name: archiveName, sha256: archiveSha256 },
    image: {
      name: image,
      sha256: hash.digest("hex"),
      digest,
    },
  };
  const bytes = Buffer.from(`${JSON.stringify(receipt, null, 2)}\n`);
  await Promise.all([
    writeFile(join(staging, "oci-release.json"), bytes, { flag: "wx" }),
    writeFile(
      join(staging, "oci-release.json.sig"),
      sign(null, bytes, signingKey),
      { flag: "wx" },
    ),
    rm(context, { recursive: true }),
    rm(imageMetadata),
    rm(manifestPath),
  ]);
  const directory = join(output, manifest.buildId);
  await rename(staging, directory);
  process.stdout.write(`${JSON.stringify({ directory, ...receipt })}\n`);
} finally {
  await rm(staging, { recursive: true, force: true });
}
