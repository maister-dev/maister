// The Web fixture allows its child 30 s. Playwright also owns the server
// wrapper. The CLI must survive that teardown before its parent escalates.
export const serverShutdown = { signal: "SIGTERM", timeout: 35_000 } as const;
export const childGraceMs = 5_000;
export const controllerGraceMs = serverShutdown.timeout + childGraceMs;
