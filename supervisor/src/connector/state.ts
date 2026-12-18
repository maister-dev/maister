import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, rename, rm, type FileHandle } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

import { z } from "zod";

import { readDirectHostConversion, type DirectHostConversion } from "../../../runtime/execution-host-conversion";
import { readProjectSettlement, type ProjectSettlement } from "../../../runtime/execution-host-project-operation";
import { LOCAL_SLOT_PROOF_MAX_BYTES, MAX_LOCAL_SLOT_CLAIMS } from "../../../runtime/execution-host-slot-claims";

export const slotCount = z.number().int().min(1).max(1024);
export const credentialShape = z.strictObject({
  instanceId: z.uuid(),
  hostId: z.string().min(1).max(128),
  credentialId: z.string().min(1).max(128),
  credentialGeneration: z.string().regex(/^[1-9][0-9]{0,18}$/u),
});
export const pendingRotationShape = z.strictObject({
  kind: z.literal("pending"),
  attemptId: z.uuid(),
  credentialId: z.string().min(1).max(128),
  credentialGeneration: z.string().regex(/^[1-9][0-9]{0,18}$/u),
  expiresAt: z.iso.datetime(),
});

const enrollmentIdentity = {
  origin: z.string().url(),
  instanceId: z.uuid(),
  attemptId: z.uuid(),
  hostKey: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/u),
  storeId: z.string().min(1).max(128),
  publicKey: z.string().regex(/^[A-Za-z0-9_-]{59}$/u),
  privateKey: z.string().regex(/^[A-Za-z0-9_-]{64}$/u),
  credential: credentialShape.optional(),
};
const invitationEnrollmentShape = z.strictObject({
  ...enrollmentIdentity,
  invitationDigest: z.string().regex(/^[a-f0-9]{64}$/u),
});
const browserReference = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
export const browserPresentationShape = z.discriminatedUnion("mode", [
  z.strictObject({ mode:z.literal("manual"), previousLaunchGeneration:browserReference.nullable() }),
  z.strictObject({ mode:z.literal("loopback"), previousLaunchGeneration:browserReference.nullable(),
    launchGeneration:browserReference, loopbackPort:z.number().int().min(1024).max(65535) }),
]);
const browserAttemptShape = z.strictObject({
  discoveryAt: z.iso.datetime(),
  policyRevision: z.string().regex(/^[1-9][0-9]{0,18}$/u),
  protocolVersion: z.literal(1),
  label: z.string().min(1).max(128).regex(/^[^\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]+$/u),
  platform: z.enum(["darwin", "linux", "win32"]),
  arch: z.enum(["arm64", "x64"]),
  presentation: browserPresentationShape,
  authorizationId: z.uuid().optional(),
  expiresAt: z.iso.datetime().optional(),
  presentationPending: z.literal(true).optional(),
  replacement: browserPresentationShape.optional(),
  cancelRequested: z.literal(true).optional(),
}).refine(({ authorizationId, presentation, presentationPending, replacement }) =>
  !replacement || (Boolean(authorizationId) && !presentationPending && presentation.mode === "loopback" &&
    replacement.previousLaunchGeneration === presentation.launchGeneration));
const browserEnrollmentShape = z.strictObject({
  ...enrollmentIdentity,
  kind: z.literal("browser"),
  browser: browserAttemptShape.optional(),
}).refine((enrollment) => Boolean(enrollment.credential) !== Boolean(enrollment.browser));

const stateShape = z.strictObject({
  version: z.literal(1),
  slots: slotCount,
  paused: z.boolean(),
  pausedForStop: z.literal(true).optional(),
  startRevision: z.uuid().optional(),
  pendingConversion: z.strictObject({
    origin: z.url(),
    witness: z.custom<DirectHostConversion>((value) => readDirectHostConversion(value) !== null),
    privateKey: z.string().regex(/^[A-Za-z0-9_-]{64}$/u),
  }).optional(),
  unpaired: z
    .strictObject({
      origin: z.string().url(),
      hostId: z.string().min(1).max(128),
    })
    .optional(),
  rotation: z
    .strictObject({
      attemptId: z.uuid(),
      publicKey: z.string().regex(/^[A-Za-z0-9_-]{59}$/u),
      privateKey: z.string().regex(/^[A-Za-z0-9_-]{64}$/u),
      pending: pendingRotationShape.optional(),
    })
    .optional(),
  enrollment: z.union([invitationEnrollmentShape, browserEnrollmentShape]).optional(),
});

export type ConnectorState = z.infer<typeof stateShape>;
export type Enrollment = NonNullable<ConnectorState["enrollment"]>;
export type InvitationEnrollment = z.infer<typeof invitationEnrollmentShape>;
export type BrowserEnrollment = z.infer<typeof browserEnrollmentShape>;
export type BrowserPresentation = z.infer<typeof browserPresentationShape>;

const transportPreferenceShape = z.strictObject({
  version: z.literal(1),
  instanceId: z.uuid(),
  hostId: z.string().min(1).max(128),
  fallback: z
    .strictObject({
      observation: z.strictObject({
        reason: z.literal("upgrade_unavailable_observed"),
        observedStatus: z.number().int().min(100).max(599).optional(),
      }),
      probeAfter: z.number().int().nonnegative(),
    })
    .optional(),
});
export type ConnectorFallback = NonNullable<
  z.infer<typeof transportPreferenceShape>["fallback"]
>;
type ConnectorFile = "state.json" | "transport.json" | "slots.json" | "lease-status.json";
const leaseStatusBase = {
  hostId: z.string().min(1).max(128),
  credentialId: z.string().min(1).max(128),
  pid: z.number().int().positive(),
  connectorBootId: z.uuid(),
  checkedAt: z.number().int().positive(),
};
const leaseStatusShape = z.discriminatedUnion("connection", [
  z.strictObject({
    ...leaseStatusBase,
    connection: z.literal("connected"),
    bootId: z.string().min(1).max(128),
    storeId: z.string().min(1).max(128),
    sessionId: z.string().min(1).max(128),
    generation: z.string().regex(/^[1-9][0-9]{0,18}$/u),
    mode: z.enum(["wss", "httpsPoll"]),
    expiresAt: z.number().int().positive(),
  }),
  z.strictObject({
    ...leaseStatusBase,
    connection: z.literal("refused"),
    reason: z.string().regex(/^[a-z0-9_]{1,128}$/u),
  }),
  z.strictObject({ ...leaseStatusBase, connection: z.literal("connecting") }),
]);
export type ConnectorLeaseStatus = z.infer<typeof leaseStatusShape>;

export async function readConnectorLeaseStatus(directory: string): Promise<ConnectorLeaseStatus | undefined> {
  const status = await readConnectorRecord(directory, "lease-status.json");
  return status === undefined ? undefined : leaseStatusShape.parse(status);
}

export async function saveConnectorLeaseStatus(directory: string, status: ConnectorLeaseStatus): Promise<void> {
  await writeConnectorRecord(directory, "lease-status.json", leaseStatusShape.parse(status));
}
const projectSettlementShape = z.custom<ProjectSettlement>((value) => {
  try {
    readProjectSettlement(value);
    return true;
  } catch {
    return false;
  }
});
const localSlotShape = z.strictObject({
  version: z.literal(1),
  hostId: z.string().min(1).max(128),
  held: z.array(z.uuid()).max(MAX_LOCAL_SLOT_CLAIMS),
  projects: z.array(z.string().regex(/^[a-f0-9]{64}$/u)).max(MAX_LOCAL_SLOT_CLAIMS).optional(),
  projectSettlements: z.record(z.string().regex(/^[a-f0-9]{64}$/u), projectSettlementShape).optional(),
});
type LocalSlotClaims = z.infer<typeof localSlotShape>;

export async function connectorDirectory(): Promise<string> {
  const directory = process.env.MAISTER_CONNECTOR_STATE_DIRECTORY;
  if (!directory || !isAbsolute(directory))
    throw new Error(
      "Set MAISTER_CONNECTOR_STATE_DIRECTORY to the installed connector state directory",
    );
  if (process.platform === "win32") {
    runProtectedWindowsState(["verify-state", directory]);
    return directory;
  }
  const info = await lstat(directory);
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o077) !== 0
  )
    throw new Error(
      "Connector state directory must be private and owned by the connector account",
    );
  return directory;
}

function runProtectedWindowsState(args: readonly string[]): string {
  const native = process.env.MAISTER_WINDOWS_NATIVE;
  if (!native || !isAbsolute(native))
    throw new Error("The Windows connector requires its installed native service");
  return execFileSync(native, args, {
    encoding: "utf8", windowsHide: true, maxBuffer: LOCAL_SLOT_PROOF_MAX_BYTES + 1024, timeout: 4000,
  });
}

async function readConnectorRecord(
  directory: string,
  filename: ConnectorFile,
): Promise<unknown> {
  if (process.platform === "win32") {
    const data = runProtectedWindowsState(["read-state", directory, filename]);
    return data.length === 0 ? undefined : JSON.parse(data) as unknown;
  }
  let handle: FileHandle;
  try {
    handle = await open(
      join(directory, filename),
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const info = await handle.stat();
    if (
      !info.isFile() ||
      info.uid !== process.getuid?.() ||
      (info.mode & 0o077) !== 0 ||
      info.size > (filename === "slots.json" ? LOCAL_SLOT_PROOF_MAX_BYTES : 4096)
    )
      throw new Error("Connector state must be an owner-only regular file");
    const contents = await handle.readFile("utf8");
    try {
      return JSON.parse(contents) as unknown;
    } catch {
      throw new Error(
        "Connector state is malformed. Preserve it for recovery.",
      );
    }
  } finally {
    await handle.close();
  }
}

export async function readConnectorState(
  directory: string,
): Promise<ConnectorState> {
  const value = await readConnectorRecord(directory, "state.json");
  if (value === undefined) return { version: 1, slots: 1, paused: false };
  const parsed = stateShape.safeParse(value);
  if (!parsed.success)
    throw new Error("Connector state is invalid. Preserve it for recovery.");
  return parsed.data;
}

/** Reject a first workspace effect offered under an obsolete capacity observation. */
export async function assertConnectorPreparationCapacity(
  directory: string,
  advertisedSlots: number,
): Promise<void> {
  const current = await readConnectorState(directory);

  if (current.unpaired || current.paused || current.slots < advertisedSlots)
    throw new Error("Local supervisor capacity changed. Reconnect before preparing more work.");
}

export async function readConnectorFallback(
  directory: string,
  identity: Readonly<{ instanceId: string; hostId: string }>,
): Promise<ConnectorFallback | undefined> {
  const value = await readConnectorRecord(directory, "transport.json");
  if (value === undefined) return;
  const saved = transportPreferenceShape.parse(value);
  if (
    saved.instanceId === identity.instanceId &&
    saved.hostId === identity.hostId
  )
    return saved.fallback;
}

export async function saveConnectorState(
  directory: string,
  state: ConnectorState,
): Promise<void> {
  const checked = stateShape.safeParse(state);
  if (!checked.success) throw new Error("Refusing to persist invalid connector state");
  if (Buffer.byteLength(JSON.stringify(checked.data) + "\n", "utf8") > 4096)
    throw new Error("Refusing to persist connector state beyond its byte limit");
  await writeConnectorRecord(directory, "state.json", checked.data);
}

export function localClaimsCount(claims: LocalSlotClaims): number {
  return claims.held.length + (claims.projects?.length ?? 0);
}

export async function readLocalSlotClaims(directory: string, hostId: string): Promise<LocalSlotClaims> {
  const record = await readConnectorRecord(directory, "slots.json");
  if (record === undefined) return { version: 1, hostId, held: [] };
  const claims = localSlotShape.parse(record);
  if (claims.hostId !== hostId && localClaimsCount(claims) > 0)
    throw new Error("This supervisor retains slot claims from a different enrolled host. Reconcile that owner before reuse.");
  return { ...claims, hostId };
}

export async function saveLocalSlotClaims(directory: string, claims: LocalSlotClaims): Promise<void> {
  await writeConnectorRecord(directory, "slots.json", localSlotShape.parse(claims));
}

export async function saveConnectorFallback(
  directory: string,
  identity: Readonly<{ instanceId: string; hostId: string }>,
  fallback: ConnectorFallback | undefined,
): Promise<void> {
  await writeConnectorRecord(directory, "transport.json", {
    version: 1,
    instanceId: identity.instanceId,
    hostId: identity.hostId,
    fallback,
  });
}

async function writeConnectorRecord(
  directory: string,
  filename: ConnectorFile,
  record: unknown,
): Promise<void> {
  const temp = join(directory, ".state-" + randomUUID());
  try {
    const handle = await open(temp, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(record) + "\n");
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (process.platform === "win32") {
      runProtectedWindowsState(["replace", temp, join(directory, filename)]);
      return;
    }
    await rename(temp, join(directory, filename));
    const parent = await open(directory, "r");
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
  } finally {
    await rm(temp, { force: true });
  }
}
