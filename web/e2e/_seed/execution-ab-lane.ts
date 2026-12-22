import { browserPort } from "./browser-address";

// Web and global setup must agree on these endpoints before either boots.
export const EXECUTION_AB_WEB_PORT = browserPort(
  "E2E_AB_WEB_PORT",
  process.env.E2E_AB_WEB_PORT ?? "3102",
);
export const EXECUTION_AB_SUPERVISOR_PORT = browserPort(
  "E2E_AB_SUPERVISOR_PORT",
  process.env.E2E_AB_SUPERVISOR_PORT ?? "7797",
);

if (EXECUTION_AB_WEB_PORT === EXECUTION_AB_SUPERVISOR_PORT)
  throw new RangeError(
    "E2E_AB_WEB_PORT and E2E_AB_SUPERVISOR_PORT must differ",
  );

export const EXECUTION_AB_SUPERVISOR_URL = `http://127.0.0.1:${EXECUTION_AB_SUPERVISOR_PORT}`;
