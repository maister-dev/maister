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
  const first = Buffer.alloc(RECORDING_CHUNK_BYTES);
  const finalLength = before.size % RECORDING_CHUNK_BYTES || RECORDING_CHUNK_BYTES;
  const last = Buffer.alloc(finalLength);
  const [head, tail] = await Promise.all([
    source.read(first, 0, first.length, 0),
    source.read(last, 0, last.length, before.size - last.length),
  ]);
  if (head.bytesRead !== first.length || tail.bytesRead !== last.length)
    throw new Error("The recording changed before validation");
  validateLargeWebm(first, last, before.size);
  await mkdir(target);
  const hash = createHash("sha256");
  const chunks: { path: string; sizeBytes: number; sha256: string }[] = [];
  const storage = Buffer.alloc(RECORDING_CHUNK_BYTES);
  for (let offset = 0; offset < before.size; offset += RECORDING_CHUNK_BYTES) {
    const wanted = Math.min(RECORDING_CHUNK_BYTES, before.size - offset);
    const result = await source.read(storage, 0, wanted, offset);
    if (result.bytesRead !== wanted) throw new Error("The recording changed while copying a chunk");
    const bytes = storage.subarray(0, wanted);
    const path = `chunk-${String(chunks.length + 1).padStart(2, "0")}.bin`;
    hash.update(bytes);
    await writeExclusive(join(target, path), bytes);
    chunks.push({ path, sizeBytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
  }
  const after = await source.stat();
  if (before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs)
    throw new Error("The recording changed during publication");
  const manifest = { sha256: hash.digest("hex"), sizeBytes: before.size, chunks };
  await writeExclusive(join(target, "recording.json"), JSON.stringify(manifest, null, 2) + "\n");
} finally {
  await source.close();
}
