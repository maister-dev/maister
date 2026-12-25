import { runStandaloneWeb } from "./run-stage-ab-tests.mjs";

const [project, ...filters] = process.argv.slice(2);
await runStandaloneWeb(project, filters);
