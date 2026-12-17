import type {
  ProjectLookup,
  ProjectObject,
  ProjectReceipt,
} from "./execution-host-project-operation";
import { approvedGitLocator } from "./execution-host-project-binding";
import { exactRecord } from "./execution-host-reads";
import {
  isWorkspaceSourceRef,
  workspaceEvidenceDigest,
} from "./workspace-prepare";
import { GIT_OBJECT_ID } from "./wait-head";

export type Discovery = ProjectLookup &
  Readonly<{
    intentId: string;
    actorId: string;
    previewRevision: number;
    consentEpoch: number;
    step: "preview" | "confirm";
    deadline: string;
    authorityDigest: string;
    locator: string;
  }>;
export type DiscoveryPreview = Readonly<{
  intentId: string;
  previewRevision: number;
  ref: string;
  commit: string;
  previewDigest: string;
}> &
  (
    | { manifestState: "absent" }
    | { manifestState: "present"; manifest: ProjectObject }
  );

type Inspection = Omit<Discovery, "requestDigest">;
const identifier = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;
const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const digest = /^[a-f0-9]{64}$/u;
function matches(v: unknown, pattern: RegExp): v is string {
  return typeof v === "string" && pattern.test(v);
}
function integer(v: unknown, min: number): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= min;
}

export function registrationLocator(input: unknown): string | null {
  if (typeof input !== "string" || /[\u0000-\u001f\u007f?#]/u.test(input))
    return null;
  const canonical = approvedGitLocator(input);
  if (!canonical || canonical !== input) return null;
  if (canonical.startsWith("https://") || canonical.startsWith("ssh://")) {
    const parsed = new URL(canonical);
    if (
      parsed.port === "0" ||
      !/^(?:[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?|\[[0-9A-Fa-f:]+\])$/u.test(
        parsed.hostname,
      )
    )
      return null;
  }
  return canonical;
}

export function discoveryDigest(input: Inspection): string {
  return workspaceEvidenceDigest([
    "project-operation.v1",
    "registration_inspect",
    input,
  ]);
}
export function readDiscovery(input: unknown): Discovery {
  const r = exactRecord(input, [
    "intentId",
    "actorId",
    "previewRevision",
    "consentEpoch",
    "operationId",
    "hostId",
    "storeId",
    "requestDigest",
    "authorityDigest",
    "deadline",
    "locator",
    "step",
  ]);
  if (
    !r ||
    !matches(r.intentId, identifier) ||
    !matches(r.actorId, identifier) ||
    !matches(r.operationId, uuid) ||
    !matches(r.hostId, identifier) ||
    !matches(r.storeId, identifier) ||
    !matches(r.authorityDigest, digest) ||
    !integer(r.previewRevision, 1) ||
    !integer(r.consentEpoch, 0) ||
    (r.step !== "preview" && r.step !== "confirm") ||
    typeof r.deadline !== "string" ||
    !Number.isFinite(Date.parse(r.deadline)) ||
    new Date(r.deadline).toISOString() !== r.deadline ||
    typeof r.locator !== "string" ||
    !registrationLocator(r.locator)
  )
    throw new Error("Invalid project inspection scope");
  const scope: Inspection = {
    operationId: r.operationId,
    hostId: r.hostId,
    storeId: r.storeId,
    authorityDigest: r.authorityDigest,
    deadline: r.deadline,
    actorId: r.actorId,
    intentId: r.intentId,
    previewRevision: r.previewRevision,
    consentEpoch: r.consentEpoch,
    locator: r.locator,
    step: r.step,
  };
  if (
    !matches(r.requestDigest, digest) ||
    r.requestDigest !== discoveryDigest(scope)
  )
    throw new Error("Invalid project inspection digest");
  return { ...scope, requestDigest: r.requestDigest };
}
export function buildDiscoveryPreview(
  intentId: string,
  previewRevision: number,
  ref: string,
  commit: string,
  manifest?: ProjectObject,
): DiscoveryPreview {
  const previewDigest = workspaceEvidenceDigest([
    "project-preview.v1",
    intentId,
    previewRevision,
    ref,
    commit,
    manifest?.sha256 ?? null,
    manifest?.byteLength ?? null,
  ]);
  const identity = { intentId, previewRevision, ref, commit, previewDigest };
  return manifest
    ? { ...identity, manifestState: "present", manifest }
    : { ...identity, manifestState: "absent" };
}
export function readDiscoveryPreview(value: unknown): DiscoveryPreview {
  const names = [
    "intentId",
    "previewRevision",
    "ref",
    "commit",
    "manifestState",
    "previewDigest",
  ];
  const r =
    exactRecord(value, names) ?? exactRecord(value, [...names, "manifest"]);
  if (
    !r ||
    !matches(r.intentId, identifier) ||
    !integer(r.previewRevision, 1) ||
    typeof r.ref !== "string" ||
    r.ref.length > 512 ||
    !isWorkspaceSourceRef(r.ref) ||
    !matches(r.commit, GIT_OBJECT_ID)
  )
    throw new Error("Invalid registration preview");
  let manifest: ProjectObject | undefined;
  if (r.manifestState === "present") {
    const item = exactRecord(r.manifest, ["objectId", "byteLength", "sha256"]);
    if (
      !item ||
      !matches(item.objectId, uuid) ||
      !matches(item.sha256, digest) ||
      !integer(item.byteLength, 1) ||
      item.byteLength > 1_048_576
    )
      throw new Error("Invalid registration manifest");
    manifest = {
      objectId: item.objectId,
      sha256: item.sha256,
      byteLength: item.byteLength,
    };
  } else if (r.manifestState !== "absent" || "manifest" in r)
    throw new Error("Invalid registration manifest state");
  const preview = buildDiscoveryPreview(
    r.intentId,
    r.previewRevision,
    r.ref,
    r.commit,
    manifest,
  );
  if (preview.previewDigest !== r.previewDigest)
    throw new Error("Invalid registration preview digest");
  return preview;
}
export function discoveryReceipt(
  key: ProjectLookup,
  preview: DiscoveryPreview,
): ProjectReceipt {
  const { operationId, requestDigest, storeId, hostId } = key;
  const result =
    preview.manifestState === "present"
      ? preview.manifest
      : {
          objectId: operationId,
          sha256:
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
          byteLength: 0,
        };
  return {
    operationId,
    requestDigest,
    storeId,
    hostId,
    phase: "completed",
    preview,
    result,
  };
}
