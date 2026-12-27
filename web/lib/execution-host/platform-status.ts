import "server-only";

import { cache } from "react";

import { defaultTransport } from "./default-transport";

// ADR-166 T4.6: the chrome's host status, React-cached per request so every
// server component of one render reads the same answer (was the wire module's
// `getPlatformStatus`). Both read the local host's admin surface directly so
// shell/auth layouts do not pull the execution-host client graph.
export const getPlatformStatus = cache(() =>
  defaultTransport().platformStatus(),
);

export const getPlatformDiagnostics = cache(() =>
  defaultTransport().diagnostics(),
);

// ADR-224: fresh-class caller for `/settings` default-runner reconcile.
export const getFreshPlatformDiagnostics = cache(() =>
  defaultTransport().diagnostics({ refresh: true }),
);
