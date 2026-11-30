import path from "node:path";

import { invocationFromEnvironment } from "@/test-support/process-invocation";
import { buildProductionWeb } from "@/test-support/real-web";

const invocation = invocationFromEnvironment();

if (!invocation) throw new Error("E2E build requires an owning invocation");

await buildProductionWeb(path.join(invocation.directory, "e2e-next-build.log"));
