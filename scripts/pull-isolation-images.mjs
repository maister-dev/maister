import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { PGVECTOR_IMAGE } from "../web/test-support/pg-image.ts";

// Use the same Ryuk tag and registry overrides as Web's installed Testcontainers.
const requireWeb = createRequire(new URL("../web/package.json", import.meta.url));
const { getReaperImage } = requireWeb("testcontainers/build/reaper/reaper.js");

function pullPreflightImage(image) {
  const started = performance.now();

  console.log(JSON.stringify({ event: "isolation-image-pull-start", image }));
  execFileSync("docker", ["pull", "--quiet", image], { stdio: "inherit" });
  console.log(JSON.stringify({
    event: "isolation-image-pull-complete", image, durationMs: Math.round(performance.now() - started),
  }));
}

export function pullIsolationImages() {
  pullPreflightImage(PGVECTOR_IMAGE);
  pullPreflightImage(getReaperImage());
}

if (process.argv[1] === fileURLToPath(import.meta.url)) pullIsolationImages();
