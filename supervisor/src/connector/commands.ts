import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";

import { readInvitationStdin } from "../../../runtime/supervisor-console.mjs";
import { supervisorWebOrigin } from "../../../runtime/supervisor-start-controller.mjs";

import { withSqliteFileLock } from "../sqlite-file-lock";

import { confirmWorkloadQuiescence, enrollConnector, prepareConnectorConversion, prepareConnectorStart, workloadIdentity } from "./enrollment";
import { advanceConnectorBrowserAuthorization, beginConnectorBrowserAuthorization, bindConnectorBrowserAuthorization, cancelConnectorBrowserAuthorization } from "./browser-authorization";
import { connectorGenerationLive } from "./generation";
import { rotateConnectorCredential } from "./rotation";
import { unpairConnector } from "./unpair";
import {
  connectorDirectory,
  browserPresentationShape,
  readConnectorLeaseStatus,
  localClaimsCount,
  readLocalSlotClaims,
  readConnectorState,
  saveConnectorState,
  slotCount,
} from "./state";

function output(value: unknown): void {
  process.stdout.write(JSON.stringify(value) + "\n");
}

async function readBrowserControl(): Promise<unknown> {
  const parts: Buffer[]=[];
  let bytes=0;
  for await (const part of process.stdin) {
    const chunk=Buffer.from(part);
    bytes+=chunk.length;
    if (bytes>2048) throw new Error("The browser control frame is too large");
    parts.push(chunk);
  }
  return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(parts))) as unknown;
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error &&
        (error.code === "ESRCH" || error.code === "EPERM")) return false;
    throw error;
  }
}

export async function runConnectorCommand(args: string[]): Promise<void> {
  if (process.platform !== "win32") process.umask(0o077);
  const [command, ...options] = args;
  const directory = await connectorDirectory();
  if (command === "prepare-start" && options.length === 1) {
    const origin = supervisorWebOrigin(options[0]);
    const result = await withSqliteFileLock(join(directory,"connector"),async () => {
      const enrollment = await prepareConnectorStart(directory,origin);
      const {startRevision} = await readConnectorState(directory);
      return {enrollment,...(startRevision ? {startRevision} : {})};
    });
    output(result);
    return;
  }
  if (["browser-begin","browser-step","browser-cancel","browser-bind"].includes(command) &&
    (options.length === 2 || (command==="browser-begin" && options.length===3 && options[2]==="desktop"))) {
    const origin = supervisorWebOrigin(options[0]);
    const expectedRevision = options[1];
    const attachment = options[2]==="desktop" ? browserPresentationShape.parse(await readBrowserControl()) : null;
    const candidate = command==="browser-bind" ? await readBrowserControl() : null;
    const result = await withSqliteFileLock(join(directory,"connector"),async () => {
      const state = await readConnectorState(directory);
      if ((state.startRevision??"initial") !== expectedRevision)
        throw new Error("This supervisor start was superseded by a service stop");
      if (command === "browser-begin")
        return beginConnectorBrowserAuthorization(directory,origin,attachment??{mode:"manual",previousLaunchGeneration:null});
      if (command === "browser-bind") {
        if (typeof candidate!=="string") throw new Error("The browser candidate format is invalid");
        await bindConnectorBrowserAuthorization(directory,origin,candidate);
        return {state:"bound"};
      }
      if (command === "browser-cancel") return cancelConnectorBrowserAuthorization(directory,origin);
      return advanceConnectorBrowserAuthorization(directory,origin);
    });
    output(result);
    return;
  }
  if (command === "stop-evidence" && options.length === 0) {
    const state = await readConnectorState(directory);
    const hostId = state.enrollment?.credential?.hostId;
    const held = hostId ? localClaimsCount(await readLocalSlotClaims(directory, hostId)) : 0;
    const quiescence = state.paused && held === 0 ? await confirmWorkloadQuiescence() : null;
    output({
      paused: state.paused,
      held,
      quiescent: quiescence !== null && (!state.enrollment ||
        (quiescence.storeId === state.enrollment.storeId && quiescence.hostKey === state.enrollment.hostKey)),
    });
    return;
  }
  if (command === "status" && options.length === 0) {
    const { enrollment, slots, paused, unpaired } =
      await readConnectorState(directory);
    const status = enrollment?.credential ? await readConnectorLeaseStatus(directory) : undefined;
    const current = status?.credentialId === enrollment?.credential?.credentialId &&
      status?.hostId === enrollment?.credential?.hostId ? status : undefined;
    let connection: "disconnected" | "connected" | "connecting" | "refused" = "disconnected";
    let lease: Readonly<{ mode: string; generation: string; checkedAt: string }> | undefined;
    if (current?.connection === "refused") connection = "refused";
    else if (current && current.checkedAt <= Date.now() &&
      connectorGenerationLive(directory, current.connectorBootId) && processExists(current.pid)) {
      connection = "connecting";
      if (current.connection === "connected" && current.expiresAt >= Date.now()) {
        const workload = await workloadIdentity().catch((error: unknown) => {
          if (error instanceof Error && "code" in error &&
              (error.code === "ENOENT" || error.code === "ECONNREFUSED")) return undefined;
          throw error;
        });
        if (workload?.bootId === current.bootId && workload.storeId === current.storeId &&
            workload.hostKey === enrollment?.hostKey) {
          connection = "connected";
          lease = { mode: current.mode, generation: current.generation, checkedAt: new Date(current.checkedAt).toISOString() };
        }
      }
    }
    output({
      connection,
      ...(lease ? {
        projectReadiness: "check_in_web",
        nextSteps: [
          ...(paused ? ["Host owner: run maister-supervisor resume to allow new work."] : []),
          "Personal host owner: offer the host in Settings > Personal execution hosts.",
          "Project administrator: approve repository access in Project settings > Execution hosts.",
          "Host operator: grant the workload account Git read access to the approved branch and configure the adapter.",
          "Project administrator: select the runner, confirm the provider request and choose Check runner on this host.",
          "When ready, select this host in the board Run dialog.",
        ],
      } : {}),
      ...(lease ? { lease } : {}),
      ...(current?.connection === "refused" ? { reason: current.reason, refusedAt: current.checkedAt } : {}),
      enrollment: unpaired
        ? "unpaired"
        : enrollment?.credential
          ? "enrolled"
          : enrollment
            ? ("kind" in enrollment ? "browser-pending" : "pending")
            : "unenrolled",
      instance: unpaired?.origin ?? enrollment?.origin,
      hostId: unpaired?.hostId ?? enrollment?.credential?.hostId,
      slots,
      paused,
    });
    return;
  }
  if (command === "enroll") {
    const { values } = parseArgs({
      args: options,
      options: {
        instance: { type: "string" },
        "invitation-stdin": { type: "boolean" },
        slots: { type: "string" },
      },
    });
    const slots = slotCount.safeParse(Number(values.slots));
    if (!values.instance || !values["invitation-stdin"] || !slots.success)
      throw new Error(
        "Usage: maister-supervisor enroll --instance HTTPS_ORIGIN --invitation-stdin --slots 1",
      );
    const origin = supervisorWebOrigin(values.instance);
    const invitation = await readInvitationStdin();
    const credential = await withSqliteFileLock(
      join(directory, "connector"),
      () => enrollConnector(directory, origin, invitation, slots.data),
    );
    output(credential);
    return;
  }
  if (command === "prepare-conversion") {
    const { values } = parseArgs({ args: options, options: { instance: { type: "string" } } });
    if (!values.instance)
      throw new Error("Usage: maister-supervisor prepare-conversion --instance HTTPS_ORIGIN");
    const origin = supervisorWebOrigin(values.instance);
    output(await withSqliteFileLock(join(directory, "connector"), () => prepareConnectorConversion(directory, origin)));
    return;
  }
  if (command === "rotate" && options.length === 0) {
    const credential = await withSqliteFileLock(
      join(directory, "connector"),
      () => rotateConnectorCredential(directory),
    );
    output(credential);
    return;
  }
  if (command === "unpair" && options.length === 0) {
    output(
      await withSqliteFileLock(join(directory, "connector"), () =>
        unpairConnector(directory),
      ),
    );
    return;
  }
  if (["pause", "resume", "pause-for-stop", "finish-stop"].includes(command) && options.length === 0) {
    const paused = await withSqliteFileLock(join(directory, "connector"), async () => {
      const state = await readConnectorState(directory);
      if (command === "finish-stop" && !state.pausedForStop) return state.paused;
      const interruptedBrowser = command === "pause-for-stop" && state.enrollment &&
        "kind" in state.enrollment && !state.enrollment.credential;
      if (command === "pause-for-stop" && state.paused && !interruptedBrowser) return true;
      const next = command === "pause" || command === "pause-for-stop";
      await saveConnectorState(directory, {
        ...state,
        ...(interruptedBrowser ? {startRevision:randomUUID()} : {}),
        paused:next,
        pausedForStop:command === "pause-for-stop" && (!state.paused || state.pausedForStop) ? true : undefined,
      });
      return next;
    });
    output({ paused });
    return;
  }
  if (command === "set-slots" && options.length === 1) {
    const slots = slotCount.safeParse(Number(options[0]));
    if (!slots.success)
      throw new Error("Set the number of workload slots from 1 through 1024");
    await withSqliteFileLock(join(directory, "connector"), async () => {
      const state = await readConnectorState(directory);
      await saveConnectorState(directory, { ...state, slots: slots.data });
    });
    output({ slots: slots.data });
    return;
  }
  throw new Error(
    "Usage: maister-supervisor enroll|prepare-conversion|rotate|unpair|status|pause|resume|set-slots",
  );
}
