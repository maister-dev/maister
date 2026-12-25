import assert from "node:assert/strict";

import { runExternalIntegration } from "./run-stage-ab-tests.mjs";

assert.equal(process.argv.length, 2, "The mandatory External suite cannot be filtered");
await runExternalIntegration();
