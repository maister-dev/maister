import { createHash } from "node:crypto";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { create } from "tar";

const manifest = {
  name: "test-mcp",
  version: "1.0.0",
  mcpName: "io.example/test",
  license: "MIT",
  bin: { "test-mcp": "server.mjs" },
};

export function descriptor(bytes: Uint8Array) {
  const integrity =
    "sha512-" + createHash("sha512").update(bytes).digest("base64");
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        manifest.mcpName,
        manifest.name,
        manifest.version,
        integrity,
        "test-mcp",
      ]),
    )
    .digest("hex");

  return {
    registryName: manifest.mcpName,
    packageName: manifest.name,
    version: manifest.version,
    integrity,
    executable: "test-mcp",
    artifactDigest: digest,
    runtime: "node" as const,
  };
}

export async function reviewedArchive(
  root: string,
  fields: Record<string, unknown> = {},
  files: Record<string, Uint8Array> = {},
) {
  await mkdir(join(root, "package"));
  await writeFile(
    join(root, "package", "package.json"),
    JSON.stringify({ ...manifest, ...fields }),
  );
  await writeFile(
    join(root, "package", "server.mjs"),
    'export const version = "1.0.0"',
  );
  for (const [name, bytes] of Object.entries(files)) {
    await writeFile(join(root, "package", name), bytes);
  }
  const archive = join(root, "fixture.tgz");

  await create({ gzip: true, cwd: root, file: archive }, ["package"]);
  const bytes = await readFile(archive);
  const distribution = descriptor(bytes);
  return { archive, bytes, distribution };
}
