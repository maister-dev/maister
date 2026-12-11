import { setTimeout as delay } from "node:timers/promises";

export function supervisorWebOrigin(input) {
  const url = URL.parse(input);
  if (url?.protocol !== "https:" || url.port || (input !== url.origin && input !== url.origin + "/"))
    throw new Error("Start requires the canonical HTTPS Web origin on port 443");
  return url.origin;
}

/** A native manager supplies transition locking, fixed service actions and protected state access. */
export async function startSupervisor(manager, options) {
  const { origin, signal, invitation, timeoutMs = 45_000 } = options;
  const startedAt = Date.now();
  async function prepare() {
    signal.throwIfAborted();
    await manager.startWorkload();
    const status = await manager.prepareEnrollment(origin, signal);
    if (status.enrollment === "enrolled") await manager.startConnector();
    return status;
  }
  const before = await manager.transition(prepare);
  if (before.enrollment !== "enrolled") {
    // The terminal wait never owns the installation or connector writer lock.
    const token = await invitation();
    await manager.transition(async () => {
      const current = await prepare();
      if (current.enrollment !== "enrolled") {
        await manager.enroll(origin, token, signal);
        await manager.startConnector();
      }
    });
  }
  const deadline = performance.now() + timeoutMs;
  do {
    signal.throwIfAborted();
    const status = await manager.status(signal);
    if (status.connection === "connected" && status.instance === origin)
      return status;
    if (status.connection === "refused" && (status.refusedAt ?? 0) >= startedAt)
      throw new Error(`Web refused the connection (${status.reason}). Check maister-supervisor status.`);
    await delay(Math.min(500, Math.max(0, deadline - performance.now())), undefined, { signal });
  } while (performance.now() < deadline);
  throw new Error("Timed out waiting for an authenticated Web connection. The enabled service can retry. Check maister-supervisor status.");
}

/** Pause and prove the workload is idle before changing a native service. */
export async function stopSupervisor(manager, options) {
  const { signal, timeoutMs = 30_000 } = options;
  await manager.transition(async () => {
    if (!(await manager.workloadRunning())) {
      await manager.stopServices();
      return;
    }
    const before = await manager.status(signal);
    if (!before.paused) await manager.pauseAdmission(signal);
    const deadline = performance.now() + timeoutMs;
    let evidence;
    do {
      signal?.throwIfAborted();
      evidence = await manager.stopEvidence(signal);
      if (evidence.quiescent) {
        await manager.stopServices();
        if (!before.paused) await manager.resumeAdmission(signal);
        return;
      }
      await delay(Math.min(1000, Math.max(0, deadline - performance.now())), undefined, { signal });
    } while (performance.now() < deadline);
    throw new Error(`Workload is still active (${evidence.held} retained slot claim(s)). New admission is paused. Retry service stop after work finishes.`);
  });
}
