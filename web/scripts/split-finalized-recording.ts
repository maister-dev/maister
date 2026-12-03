import { createHash } from "node:crypto";
import { mkdir, open, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { MAX_CHUNKED_RECORDING_BYTES, RECORDING_CHUNK_BYTES, RECORDING_PILOT_MAX_BYTES, validateLargeWebm } from "../../runtime/recording-media";

function writeExclusive(path: string, bytes: Uint8Array | string): Promise<void> {
  return writeFile(path, bytes, { flag: "wx" });
}

const [path, target] = process.argv.slice(2);
if (!path || !target || !path.toLowerCase().endsWith(".webm"))
  throw new Error("Pass a finalized WebM file and an empty destination directory");
const source = await open(path, "r");
try {
  const before = await source.stat();
  if (!before.isFile() || before.size <= RECORDING_PILOT_MAX_BYTES || before.size > MAX_CHUNKED_RECORDING_BYTES)
    throw new Error("The recording size is outside the chunked WebM profile");
  const verified = createHash("sha256");
  async function readChunk(ordinal: number): Promise<Buffer> {
    const offset = ordinal * RECORDING_CHUNK_BYTES;
    const bytes = Buffer.alloc(Math.min(RECORDING_CHUNK_BYTES, before.size - offset));
    const result = await source.read(bytes, 0, bytes.length, offset);
    if (result.bytesRead !== bytes.length) throw new Error("The recording changed while copying a chunk");
    return bytes;
  }
  await validateLargeWebm(before.size, async (ordinal) => {
    const bytes = await readChunk(ordinal);
    verified.update(bytes);
    return bytes;
  });
  await mkdir(target);
  const hash = createHash("sha256");
  const chunks: { path: string; sizeBytes: number; sha256: string }[] = [];
  for (let ordinal = 0; ordinal * RECORDING_CHUNK_BYTES < before.size; ordinal++) {
    const bytes = await readChunk(ordinal);
    const path = `chunk-${String(chunks.length + 1).padStart(2, "0")}.bin`;
    hash.update(bytes);
    await writeExclusive(join(target, path), bytes);
    chunks.push({ path, sizeBytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
  }
  const after = await source.stat();
  const sha256 = hash.digest("hex");
  if (before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs ||
      sha256 !== verified.digest("hex"))
    throw new Error("The recording changed during publication");
  const manifest = { sha256, sizeBytes: before.size, chunks };
  await writeExclusive(join(target, "recording.json"), JSON.stringify(manifest, null, 2) + "\n");
} finally {
  await source.close();
}
