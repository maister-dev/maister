import { browserPort } from "./browser-address";

export const LIBRARIAN_WEB_PORT = browserPort(
  "E2E_LIBRARIAN_WEB_PORT",
  process.env.E2E_LIBRARIAN_WEB_PORT ?? "3103",
);
export const LIBRARIAN_SUPERVISOR_PORT = browserPort(
  "E2E_LIBRARIAN_SUPERVISOR_PORT",
  process.env.E2E_LIBRARIAN_SUPERVISOR_PORT ?? "7798",
);
export const LIBRARIAN_SUPERVISOR_CONTROL_PORT = browserPort(
  "E2E_LIBRARIAN_SUPERVISOR_CONTROL_PORT",
  process.env.E2E_LIBRARIAN_SUPERVISOR_CONTROL_PORT ?? "7799",
);
export const LIBRARIAN_WEB_CONTROL_PORT = browserPort(
  "E2E_LIBRARIAN_WEB_CONTROL_PORT",
  process.env.E2E_LIBRARIAN_WEB_CONTROL_PORT ?? "3104",
);

const ports = [
  LIBRARIAN_WEB_PORT,
  LIBRARIAN_WEB_CONTROL_PORT,
  LIBRARIAN_SUPERVISOR_PORT,
  LIBRARIAN_SUPERVISOR_CONTROL_PORT,
];

if (new Set(ports).size !== ports.length)
  throw new RangeError(
    "Librarian Web, Supervisor and both control ports must be distinct",
  );

export const LIBRARIAN_SUPERVISOR_URL = `http://127.0.0.1:${LIBRARIAN_SUPERVISOR_PORT}`;
