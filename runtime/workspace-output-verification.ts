import { createHash } from "node:crypto";

import { executionHostCommandIdPattern } from "./execution-host-reads.ts";
import { isPublicWorkspaceFilePath } from "./repository-path.ts";
import { isPublicChangePath } from "./workspace-change-preview.ts";
import { WORKSPACE_MAX_ARTIFACTS } from "./workspace-prepare.ts";

export const WORKSPACE_OUTPUT_VERIFICATION_SCHEMA =
  "maister.workspace.output-verification.v1" as const;
export const WORKSPACE_OUTPUT_VERIFICATION_MAX_FILES = WORKSPACE_MAX_ARTIFACTS;
export const WORKSPACE_OUTPUT_VERIFICATION_MAX_SECTIONS = 25;
export const WORKSPACE_OUTPUT_VERIFICATION_MAX_ID_CHARS = 128;
export const WORKSPACE_OUTPUT_VERIFICATION_MAX_PATH_CHARS = 1024;
export const WORKSPACE_OUTPUT_VERIFICATION_MAX_SECTION_CHARS = 160;
export const WORKSPACE_OUTPUT_VERIFICATION_MAX_ATTEMPT_ID_CHARS = 192;

const HANDLE_RE = /^ws_[a-f0-9]{32}$/u;
const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;
const HEX64_RE = /^[a-f0-9]{64}$/u;

export const WORKSPACE_OUTPUT_VERIFICATION_STATUSES = [
  "baseline",
  "sealed",
  "missing",
  "empty_file",
  "missing_sections",
  "invalid_encoding",
  "stale_unchanged",
  "symlink_or_escape",
  "hardlink_anomaly",
  "not_regular_file",
  "too_large",
  "changed_during_read",
  "unreadable",
  "workspace_root_unverified",
  "storage_unavailable",
] as const;

export type WorkspaceOutputVerificationStatus =
  (typeof WORKSPACE_OUTPUT_VERIFICATION_STATUSES)[number];

export type WorkspaceOutputVerificationMode = "baseline" | "verify";

export type WorkspaceOutputPriorCandidate = Readonly<{
  objectId: string;
  sha256: string;
}>;

export type WorkspaceOutputVerificationFileRequest = Readonly<{
  id: string;
  path: string;
  allowEmpty: boolean;
  requiredSections?: readonly string[];
  baselineSha256?: string | null;
  priorCandidate?: WorkspaceOutputPriorCandidate;
}>;

export type WorkspaceOutputVerificationPayload = Readonly<{
  mode: WorkspaceOutputVerificationMode;
  workspaceGeneration: number;
  nodeAttemptId: string;
  promptOrdinal: number;
  files: readonly WorkspaceOutputVerificationFileRequest[];
}>;

export type WorkspaceOutputVerificationRequest = Readonly<{
  commandId: string;
  runId: string;
  assignmentId: string;
  assignmentEpoch: number;
  storeId: string;
  payload: WorkspaceOutputVerificationPayload;
}>;

export type WorkspaceOutputVerificationEntry = Readonly<{
  id: string;
  path: string;
  status: WorkspaceOutputVerificationStatus;
  sizeBytes?: number;
  sha256?: string;
  mimeType?: string;
  objectId?: string;
  missingSections?: readonly string[];
  reusedCandidate?: boolean;
}>;

export type WorkspaceOutputVerificationResponse = Readonly<{
  commandId: string;
  mode: WorkspaceOutputVerificationMode;
  workspaceGeneration: number;
  replayed: boolean;
  entries: readonly WorkspaceOutputVerificationEntry[];
}>;

export type RuntimeObjectSealOutcomeStatus =
  | "sealed"
  | "already_sealed"
  | "revision_sealed"
  | "missing"
  | "invalid"
  | "storage_unavailable";

export type RuntimeObjectSealOutcome = Readonly<{
  objectId: string;
  status: RuntimeObjectSealOutcomeStatus;
  revisionObjectId?: string;
  metadata?: unknown;
  reason?: string;
}>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
}

function hasOnlyKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): boolean {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) return false;
  }
  return true;
}

const REQUEST_KEYS = new Set([
  "commandId",
  "runId",
  "assignmentId",
  "assignmentEpoch",
  "storeId",
  "payload",
]);
const PAYLOAD_KEYS = new Set([
  "mode",
  "workspaceGeneration",
  "nodeAttemptId",
  "promptOrdinal",
  "files",
]);
const FILE_KEYS = new Set([
  "id",
  "path",
  "allowEmpty",
  "requiredSections",
  "baselineSha256",
  "priorCandidate",
]);
const PRIOR_KEYS = new Set(["objectId", "sha256"]);

export function readWorkspaceOutputVerificationRequest(
  value: unknown,
): WorkspaceOutputVerificationRequest | null {
  if (!isPlainObject(value) || !hasOnlyKeys(value, REQUEST_KEYS)) return null;
  if (
    typeof value.commandId !== "string" ||
    !executionHostCommandIdPattern.test(value.commandId) ||
    typeof value.runId !== "string" ||
    !RUN_ID_RE.test(value.runId) ||
    typeof value.assignmentId !== "string" ||
    !executionHostCommandIdPattern.test(value.assignmentId) ||
    typeof value.assignmentEpoch !== "number" ||
    !Number.isInteger(value.assignmentEpoch) ||
    value.assignmentEpoch < 1 ||
    value.assignmentEpoch > 2_147_483_647 ||
    typeof value.storeId !== "string" ||
    !executionHostCommandIdPattern.test(value.storeId)
  ) {
    return null;
  }
  const payload = value.payload;
  if (!isPlainObject(payload) || !hasOnlyKeys(payload, PAYLOAD_KEYS)) {
    return null;
  }
  if (
    (payload.mode !== "baseline" && payload.mode !== "verify") ||
    typeof payload.workspaceGeneration !== "number" ||
    !Number.isSafeInteger(payload.workspaceGeneration) ||
    payload.workspaceGeneration < 1 ||
    typeof payload.nodeAttemptId !== "string" ||
    payload.nodeAttemptId.length < 1 ||
    payload.nodeAttemptId.length >
      WORKSPACE_OUTPUT_VERIFICATION_MAX_ATTEMPT_ID_CHARS ||
    typeof payload.promptOrdinal !== "number" ||
    !Number.isSafeInteger(payload.promptOrdinal) ||
    payload.promptOrdinal < 0 ||
    !Array.isArray(payload.files) ||
    payload.files.length < 1 ||
    payload.files.length > WORKSPACE_OUTPUT_VERIFICATION_MAX_FILES
  ) {
    return null;
  }

  const seenPaths = new Set<string>();
  const seenIds = new Set<string>();
  const files: WorkspaceOutputVerificationFileRequest[] = [];
  for (const rawFile of payload.files) {
    if (!isPlainObject(rawFile) || !hasOnlyKeys(rawFile, FILE_KEYS)) {
      return null;
    }
    if (
      typeof rawFile.id !== "string" ||
      rawFile.id.length < 1 ||
      rawFile.id.length > WORKSPACE_OUTPUT_VERIFICATION_MAX_ID_CHARS ||
      typeof rawFile.path !== "string" ||
      rawFile.path.length < 1 ||
      rawFile.path.length > WORKSPACE_OUTPUT_VERIFICATION_MAX_PATH_CHARS ||
      !isPublicChangePath(rawFile.path) ||
      !isPublicWorkspaceFilePath(rawFile.path) ||
      typeof rawFile.allowEmpty !== "boolean"
    ) {
      return null;
    }
    const lowerPath = rawFile.path.toLowerCase();
    if (seenIds.has(rawFile.id) || seenPaths.has(lowerPath)) return null;
    seenIds.add(rawFile.id);
    seenPaths.add(lowerPath);

    let requiredSections: string[] | undefined;
    if (rawFile.requiredSections !== undefined) {
      if (
        !Array.isArray(rawFile.requiredSections) ||
        rawFile.requiredSections.length < 1 ||
        rawFile.requiredSections.length >
          WORKSPACE_OUTPUT_VERIFICATION_MAX_SECTIONS
      ) {
        return null;
      }
      requiredSections = [];
      for (const section of rawFile.requiredSections) {
        if (
          typeof section !== "string" ||
          section.length < 1 ||
          section.length > WORKSPACE_OUTPUT_VERIFICATION_MAX_SECTION_CHARS
        ) {
          return null;
        }
        requiredSections.push(section);
      }
    }

    let baselineSha256: string | null | undefined;
    if (rawFile.baselineSha256 !== undefined) {
      if (
        rawFile.baselineSha256 !== null &&
        (typeof rawFile.baselineSha256 !== "string" ||
          !HEX64_RE.test(rawFile.baselineSha256))
      ) {
        return null;
      }
      baselineSha256 = rawFile.baselineSha256;
    }

    let priorCandidate: WorkspaceOutputPriorCandidate | undefined;
    if (rawFile.priorCandidate !== undefined) {
      if (
        !isPlainObject(rawFile.priorCandidate) ||
        !hasOnlyKeys(rawFile.priorCandidate, PRIOR_KEYS) ||
        typeof rawFile.priorCandidate.objectId !== "string" ||
        !executionHostCommandIdPattern.test(rawFile.priorCandidate.objectId) ||
        typeof rawFile.priorCandidate.sha256 !== "string" ||
        !HEX64_RE.test(rawFile.priorCandidate.sha256)
      ) {
        return null;
      }
      priorCandidate = {
        objectId: rawFile.priorCandidate.objectId,
        sha256: rawFile.priorCandidate.sha256,
      };
    }

    files.push({
      id: rawFile.id,
      path: rawFile.path,
      allowEmpty: rawFile.allowEmpty,
      ...(requiredSections ? { requiredSections } : {}),
      ...(baselineSha256 !== undefined ? { baselineSha256 } : {}),
      ...(priorCandidate ? { priorCandidate } : {}),
    });
  }

  return {
    commandId: value.commandId,
    runId: value.runId,
    assignmentId: value.assignmentId,
    assignmentEpoch: value.assignmentEpoch,
    storeId: value.storeId,
    payload: {
      mode: payload.mode,
      workspaceGeneration: payload.workspaceGeneration,
      nodeAttemptId: payload.nodeAttemptId,
      promptOrdinal: payload.promptOrdinal,
      files,
    },
  };
}

export function readWorkspaceOutputVerificationArguments(
  value: unknown,
): [handle: string, input: WorkspaceOutputVerificationRequest] {
  if (
    !Array.isArray(value) ||
    value.length !== 2 ||
    typeof value[0] !== "string" ||
    !HANDLE_RE.test(value[0])
  ) {
    throw new Error("Invalid workspace output verification handle");
  }
  const request = readWorkspaceOutputVerificationRequest(value[1]);
  if (!request) {
    throw new Error("Invalid workspace output verification request");
  }
  return [value[0], request];
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) out[key] = canonicalize(entry);
    }
    return out;
  }
  return value;
}

export function workspaceOutputVerificationRequestDigest(
  handle: string,
  input: WorkspaceOutputVerificationRequest,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify(
        canonicalize({
          schema: WORKSPACE_OUTPUT_VERIFICATION_SCHEMA,
          handle,
          request: input,
        }),
      ),
    )
    .digest("hex");
}

/** Deterministic RFC-4122-shaped UUIDv5 derived from a base output objectId and prompt commandId. */
export function deterministicRevisionObjectId(
  objectId: string,
  commandId: string,
): string {
  const hash = createHash("sha256")
    .update("maister.runtime-object-revision.v1\0")
    .update(objectId)
    .update("\0")
    .update(commandId)
    .digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function normalizeHeading(raw: string): string {
  return raw
    .trim()
    .replace(/^#{1,6}\s+/u, "")
    .replace(/\s+#+\s*$/u, "")
    .replace(/\s+/gu, " ")
    .toLowerCase();
}

/**
 * Returns required Markdown section headings absent from `markdown`.
 * Ignores headings inside fenced code blocks (``` or ~~~) and matches ATX and
 * Setext headings case-insensitively with collapsed whitespace.
 */
export function findMissingMarkdownSections(
  markdown: string,
  requiredSections: readonly string[],
): string[] {
  if (requiredSections.length === 0) return [];
  const headings = new Set<string>();
  const lines = markdown.replace(/\r\n?/gu, "\n").split("\n");
  let startIndex = 0;

  // Skip leading YAML frontmatter (`---` ... `---` / `...`) so its closing
  // delimiter cannot turn the last metadata key into a false Setext H2 heading.
  if (lines.length >= 2 && /^---[ \t]*$/u.test(lines[0])) {
    for (let j = 1; j < lines.length; j++) {
      if (/^(?:---|\.\.\.)[ \t]*$/u.test(lines[j])) {
        startIndex = j + 1;
        break;
      }
    }
  }

  let fenceChar: string | null = null;
  let fenceLen = 0;

  for (let i = startIndex; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/u.exec(line);
    if (fenceMatch) {
      const ch = fenceMatch[1][0];
      const len = fenceMatch[1].length;
      if (fenceChar === null) {
        fenceChar = ch;
        fenceLen = len;
      } else if (fenceChar === ch && len >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    if (fenceChar !== null) continue;

    const atx = /^ {0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/u.exec(line);
    if (atx) {
      const norm = normalizeHeading(atx[1]);
      if (norm) headings.add(norm);
      continue;
    }
    if (i > startIndex && /^ {0,3}(?:=+|-+)[ \t]*$/u.test(line)) {
      const prev = lines[i - 1].trim();
      if (prev.length > 0 && !/^ {0,3}(?:`{3,}|~{3,}|>|\s*$)/u.test(prev)) {
        const norm = normalizeHeading(prev);
        if (norm) headings.add(norm);
      }
    }
  }

  return requiredSections.filter(
    (section) => !headings.has(normalizeHeading(section)),
  );
}
