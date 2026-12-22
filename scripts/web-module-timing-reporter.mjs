import { writeFile } from "node:fs/promises";
import { join } from "node:path";

// Vitest's JSON start/end span omits beforeAll and afterAll. The module
// diagnostic measures execution with those hooks, excluding import costs.
export default class WebModuleTimingReporter {
  async onTestRunEnd(modules) {
    const rows = modules.map(module => [
      module.moduleId, Math.ceil(module.diagnostic().duration),
    ]);
    await writeFile(join(process.env.MAISTER_TEST_PROCESS_LEDGER, "module-times.json"),
      JSON.stringify(rows), { flag: "wx", mode: 0o600 });
  }
}
