import { setTimeout as delay } from "node:timers/promises";

/** @param {string} input */
export function supervisorWebOrigin(input) {
  const url = URL.parse(input);
  const authority = input.toLowerCase().replace(/\/$/u, "").replace(/:443$/u, "");
  if (url?.protocol !== "https:" || url.port || authority !== url.origin)
    throw new Error("Start requires the canonical HTTPS Web origin on port 443");
  return url.origin;
}

/**
 * @typedef {{enrollment: string, connection: string, instance?: string, reason?: string, refusedAt?: number}} LocalStatus
 * @typedef {object} ServiceManager
 * @property {<T>(effect: () => Promise<T>, signal?: AbortSignal) => Promise<T>} transition
 * @property {() => Promise<void>} startWorkload
 * @property {(origin: string, signal: AbortSignal) => Promise<{enrollment: string, startRevision?: string}>} prepareEnrollment
 * @property {(origin: string, token: string, signal: AbortSignal) => Promise<unknown>} enroll
 * @property {() => Promise<void>} startConnector
 * @property {(signal: AbortSignal) => Promise<LocalStatus>} status
 * @property {() => boolean} workloadRunning
 * @property {(signal?: AbortSignal) => Promise<unknown>} pauseAdmission
 * @property {(signal?: AbortSignal) => Promise<{quiescent: boolean, held: number}>} stopEvidence
 * @property {() => Promise<void>} stopServices
 * @property {<T>(effect: () => Promise<T>) => Promise<{acquired: true, value: T} | {acquired: false}>} [coordinateStart]
 * @property {(origin: string, revision: string, signal: AbortSignal) => Promise<BrowserStage>} [beginBrowser]
 * @property {(origin: string, revision: string, signal: AbortSignal) => Promise<BrowserStage>} [advanceBrowser]
 * @property {(origin: string, revision: string, signal: AbortSignal) => Promise<BrowserStage>} [cancelBrowser]
 * @property {(state: "approved" | "registered") => void | Promise<void>} [onBrowserProgress]
 *
 * @typedef {{state:"present", publicLaunchRef: string | null, expiresAt: string, userCode: string, label: string, platform: string, arch: string, fingerprint: string, pollIntervalSeconds: number}} BrowserPresentation
 * @typedef {BrowserPresentation | {state:"pending"|"retry", pollIntervalSeconds:number, approvalConfirmed?:true} | {state:"terminal",reason:string} | {state:"enrolled"}} BrowserStage
 * @typedef {(request: BrowserPresentation) => BrowserStage | void | Promise<BrowserStage | void>} PresentBrowser
 */

/**
 * @param {ServiceManager} manager
 * @param {{origin: string, signal: AbortSignal, invitation: () => Promise<string>, invitationMode?: boolean, presentBrowser?: PresentBrowser, timeoutMs?: number}} options
 */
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
    const useInvitation = before.enrollment === "pending" || options.invitationMode || !manager.beginBrowser;
    if (before.enrollment === "browser-pending" && useInvitation)
      throw new Error("Browser authorization is pending. Run the original start command to resume it.");
    if (useInvitation) {
      // The terminal wait never owns the installation or connector writer lock.
      const token = await invitation();
      await manager.transition(async () => {
        const current = await prepare();
        if (current.enrollment !== "enrolled") {
          await manager.enroll(origin, token, signal);
          await manager.startConnector();
        }
      });
    } else {
      if (!options.presentBrowser)
        throw new Error("Open an interactive terminal or provide an invitation with --invitation-stdin.");
      const complete = () => runBrowserStart(manager, origin, before.startRevision ?? "initial", signal, options.presentBrowser);
      const outcome = manager.coordinateStart ? await manager.coordinateStart(complete) : { acquired: true, value: await complete() };
      if (!outcome.acquired) {
        return waitForConnectedSupervisor(manager, origin, signal, startedAt, 645_000, async () => {
          const retired = await manager.coordinateStart(() =>
            manager.transition(() => manager.prepareEnrollment(origin, signal), signal));
          if (!retired.acquired) return false;
          if (retired.value.enrollment !== "enrolled")
            throw new Error("The other start command ended before browser authorization completed. Run start again to continue.");
          return true;
        });
      }
    }
  }
  return waitForConnectedSupervisor(manager, origin, signal, startedAt, timeoutMs);
}

/**
 * @param {ServiceManager} manager
 * @param {string} origin
 * @param {string} revision
 * @param {AbortSignal} signal
 * @param {PresentBrowser} present
 */
async function runBrowserStart(manager, origin, revision, signal, present) {
  const { beginBrowser, advanceBrowser, cancelBrowser } = manager;
  if (!beginBrowser || !advanceBrowser || !cancelBrowser)
    throw new Error("Install matching supervisor service files to use browser authorization.");
  const standardDeadline = performance.now() + 600_000;
  let deadline = standardDeadline;
  let presented = false;
  let finalProbe = false;
  let approvalReported = false;
  let retryStreak = 0;
  try {
    let stage = await manager.transition(async () => {
      const current = await manager.prepareEnrollment(origin,signal);
      if (current.enrollment === "enrolled") return {state:"enrolled"};
      if ((current.startRevision??"initial") !== revision)
        throw new Error("The browser authorization was superseded by another service transition.");
      if (current.enrollment === "pending")
        throw new Error("Invitation enrollment is pending. Restart using the original invitation.");
      return beginBrowser(origin,revision,signal);
    });
    for (;;) {
      signal.throwIfAborted();
      if (!approvalReported && (stage.state === "enrolled" ||
          (stage.state === "retry" && stage.approvalConfirmed))) {
        await manager.onBrowserProgress?.("approved");
        approvalReported = true;
      }
      if (stage.state === "enrolled") {
        await manager.onBrowserProgress?.("registered");
        await manager.transition(async () => {
          if (!(await manager.workloadRunning())) throw new Error("The workload stopped during browser authorization.");
          const current = await manager.prepareEnrollment(origin, signal);
          if (current.enrollment !== "enrolled" || (current.startRevision ?? "initial") !== revision)
            throw new Error("The browser authorization was superseded by another service transition.");
          await manager.startConnector();
        });
        return;
      }
      if (stage.state === "terminal")
        throw new Error(`Browser authorization ended (${stage.reason}). Run start again when ready.`);
      if (finalProbe) throw new Error("Browser authorization is unresolved. Run start again to recover the saved attempt.");
      if (stage.state === "present" && !presented && performance.now() < deadline) {
        deadline = Math.min(standardDeadline, performance.now() + Math.max(0, Date.parse(stage.expiresAt) - Date.now()));
        if (performance.now() >= deadline) continue;
        const fallback = await present(stage);
        if (fallback?.state === "enrolled" || fallback?.state === "terminal") {
          stage = fallback;
          continue;
        }
        if (fallback?.state === "retry") stage = fallback;
        else presented = true;
      }
      retryStreak = stage.state === "retry" ? Math.min(retryStreak + 1, 6) : 0;
      // Honor longer Retry-After values even when the local backoff is capped.
      const floor = stage.pollIntervalSeconds * 1000;
      const backoff = retryStreak ? Math.min(30_000, floor * (retryStreak + Math.random())) : 0;
      const wait = Math.min(Math.max(floor, backoff), Math.max(0, deadline - performance.now()));
      if (wait > 0) await delay(wait, undefined, { signal });
      stage = await manager.transition(async () => {
        if (!(await manager.workloadRunning())) throw new Error("The workload stopped during browser authorization.");
        finalProbe = performance.now() >= deadline;
        if (!presented && stage.state === "retry") {
          if (!finalProbe) return beginBrowser(origin, revision, signal);
          const current = await manager.prepareEnrollment(origin, signal);
          if (current.enrollment === "unenrolled")
            throw new Error("Browser authorization timed out. Run start again when ready.");
          if (current.enrollment !== "browser-pending" && current.enrollment !== "enrolled")
            throw new Error("The browser authorization was superseded by another service transition.");
        }
        return advanceBrowser(origin, revision, signal);
      });
    }
  } catch (error) {
    if (signal.aborted) {
      const bounded = AbortSignal.timeout(9_000);
      try {
        const cancelled = await manager.transition(() => cancelBrowser(origin, revision, bounded), bounded);
        if (cancelled.state === "retry") throw new Error("Cancellation is awaiting reconciliation");
      } catch {
        throw Object.assign(new Error("Browser authorization was interrupted. The next start will settle the saved attempt.", { cause: error }), { code: "ABORT_ERR" });
      }
    }
    throw error;
  }
}

/**
 * @param {ServiceManager} manager
 * @param {string} origin
 * @param {AbortSignal} signal
 * @param {number} startedAt
 * @param {number} timeoutMs
 * @param {() => Promise<boolean>} [browserLeaderRetired]
 */
async function waitForConnectedSupervisor(manager, origin, signal, startedAt, timeoutMs, browserLeaderRetired) {
  let deadline = performance.now() + timeoutMs;
  // A restarted service publishes "connecting" after loading its state. Give
  // that first write a short window to supersede an earlier terminal refusal.
  const refreshBy = Math.min(deadline, performance.now() + 5_000);
  do {
    signal.throwIfAborted();
    const status = await manager.status(signal);
    if (status.connection === "connected") {
      if (status.instance !== origin) throw new Error("The connected supervisor belongs to a different origin.");
      return status;
    }
    if (status.connection === "refused" && ((status.refusedAt ?? 0) >= startedAt || performance.now() + 500 >= refreshBy))
      throw new Error(`Web refused the connection (${status.reason}). Check maister-supervisor status.`);
    if (browserLeaderRetired && await browserLeaderRetired()) {
      deadline = Math.min(deadline, performance.now() + 45_000);
      browserLeaderRetired = undefined;
    }
    await delay(Math.min(500, Math.max(0, deadline - performance.now())), undefined, { signal });
  } while (performance.now() < deadline);
  throw new Error("Timed out waiting for an authenticated Web connection. The enabled service can retry. Check maister-supervisor status.");
}

/**
 * @param {ServiceManager} manager
 * @param {{signal?: AbortSignal, timeoutMs?: number}} options
 */
export async function stopSupervisor(manager, options) {
  const { signal, timeoutMs = 30_000 } = options;
  await manager.transition(async () => {
    if (!(await manager.workloadRunning())) {
      await manager.stopServices();
      return;
    }
    await manager.pauseAdmission(signal);
    const deadline = performance.now() + timeoutMs;
    let evidence;
    do {
      signal?.throwIfAborted();
      evidence = await manager.stopEvidence(signal);
      if (evidence.quiescent) {
        await manager.stopServices();
        return;
      }
      await delay(Math.min(1000, Math.max(0, deadline - performance.now())), undefined, { signal });
    } while (performance.now() < deadline);
    const reason = evidence.held > 0
      ? `Workload is still active (${evidence.held} retained slot claim(s)).`
      : "The workload has not confirmed a safe stop. Check for active work or a runner check.";
    throw new Error(`${reason} New admission is paused. Retry service stop after work finishes.`);
  });
}
