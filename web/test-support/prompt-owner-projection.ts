import type { Db } from "@/lib/execution-host/db";

import { useRealSupervisorUrl as bindSupervisorUrl } from "./real-supervisor";

import { stopRuntimeEventConsumers } from "@/lib/execution-host/events/consumer";
import { canonicalProjectors } from "@/lib/execution-host/events/projection-runtime";
import { startProjectionWorker } from "@/lib/execution-host/events/projection-worker";
import { resetRegistrarStateForTests } from "@/lib/execution-host/registrar";
import { resetResolverForTests } from "@/lib/execution-host/resolver";

/** The caller owns the database and the current (possibly restarted) host. */
export function startPromptOwnerProjection(
  resources: AsyncDisposableStack,
  db: Db,
  url: string,
): void {
  resources.defer(bindSupervisorUrl(url));
  resetRegistrarStateForTests();
  resetResolverForTests();
  const worker = startProjectionWorker({ db, projectors: canonicalProjectors });

  resources.defer(() => worker.stop());
  resources.defer(stopRuntimeEventConsumers);
}
