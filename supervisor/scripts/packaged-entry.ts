import { installedReleaseManifest, readSupervisorRelease } from "../src/release-manifest";

// Only the exact installer query can bypass server initialization. Other
// arguments, including the Windows service gate, belong to the full CLI.
if (process.argv.length === 3 && process.argv[2] === "--release-info") {
  const manifest = readSupervisorRelease(installedReleaseManifest);

  process.stdout.write(`${JSON.stringify(manifest)}\n`);
} else {
  await import(new URL("./server.js", import.meta.url).href);
}
