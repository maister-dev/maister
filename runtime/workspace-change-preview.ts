import { createHash } from "node:crypto";

import { redactEvidenceText } from "./evidence-redaction.ts";
import { isLiteralRepositoryPath } from "./repository-path.ts";
import { GIT_OBJECT_ID } from "./wait-head.ts";
import { MAX_OBJECT_RESPONSE_BYTES } from "./object-integrity.ts";

export { isLiteralRepositoryPath } from "./repository-path.ts";

export const TEXT_PREVIEW_MAX_BYTES = 65_536;
export const WORKSPACE_PREVIEW_TTL_MS = 5 * 60_000;
export const WORKSPACE_MEDIA_OBJECT_NAME = "workspace-media-preview";
export const WORKSPACE_CAPTURE_OBJECT_NAME = "workspace-attachment";
export const TEXT_PREVIEW_LOOKAHEAD_BYTES = TEXT_PREVIEW_MAX_BYTES + 4096;
const INVENTORY_MAX_BYTES = 256 * 1024;

export type TextPreview = Readonly<{
  text: string;
  truncated: boolean;
  bytesReturned: number;
  byteLimit: typeof TEXT_PREVIEW_MAX_BYTES;
}>;

export type WorkspaceChangeMode = "changes" | "diff" | "file" | "literal";
export type WorkspaceChangeSelection = Readonly<{
  mode: WorkspaceChangeMode;
  path?: string;
  sourceWitness?: string;
  cursor?: string;
  limit?: number;
  includeIndexWitness?: boolean;
}>;
export type WorkspaceChangeQuery = WorkspaceChangeSelection & Readonly<{
  generation: number;
  base: string;
}>;
export type WorkspaceFileMediaQuery = Readonly<{
  generation: number;
  base: string;
  sourceWitness: string;
  path: string;
  side: "base" | "worktree";
}>;

export type RetainedCaptureClaim = Readonly<{
  claimId: string;
  fence: number;
  storeId: string;
  expiresAt: string;
}>;

/** Receipt lookup cannot read workspace bytes or change the original capture identity. */
export function workspaceCaptureIdentity(input: WorkspaceAttachmentCapture) {
  const { receiptOnly: _receiptOnly, ...original } = input;
  return original;
}

export type WorkspaceAttachmentCapture = Readonly<{
  receiptOnly?: true;
  retained?: RetainedCaptureClaim;
  commandId: string;
  runId: string;
  assignmentId: string;
  assignmentEpoch: number;
  payload: Readonly<{
    intentKey: string;
    workspaceGeneration: number;
    base: string;
    witness: string;
    path: string;
    side: "base" | "index" | "worktree";
    declaredOutput?: true;
  }>;
}>;

export type WorkspaceAttachmentSeal = Readonly<{
  objectId: string;
  generation: 1;
  sha256: string;
  byteSize: number;
}>;
export type WorkspaceChangeEntry = Readonly<{
  path: string;
  oldPath?: string;
  status: "added" | "modified" | "deleted" | "renamed" | "type_changed";
}>;
type ChangeSource = Readonly<{ workspaceId: string; sourceWitness: string }>;
export type WorkspaceChangePreview = ChangeSource & (
  | { items: WorkspaceChangeEntry[]; nextCursor: string | null; indexWitness?: string }
  | { preview: TextPreview; entry?: WorkspaceChangeEntry }
);
export type WorkspacePreviewReason =
  | "resource_unavailable"
  | "workspace_released"
  | "changed_file_deleted"
  | "unsupported_representation"
  | "stale_source"
  | "invalid_request"
  | "change_inventory_too_large";

type ReadGit = (args: readonly string[], maxBytes: number) => Promise<{
  bytes: Buffer;
  truncated: boolean;
}>;
export type WorkspaceChangeSource = {
  workspaceId: string;
  identity: readonly (string | number | null)[];
  base: string;
  tree: string;
  indexTree?: string;
  git: ReadGit;
  fail: (reason: WorkspacePreviewReason) => never;
};

export async function boundedGitPreviewOutput(
  execute: () => Promise<Buffer>,
  maxBytes: number,
): Promise<{ bytes: Buffer; truncated: boolean }> {
  try {
    const bytes = await execute();
    return { bytes: bytes.subarray(0, maxBytes), truncated: bytes.byteLength > maxBytes };
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
        || !("stdout" in error) || !Buffer.isBuffer(error.stdout) || error.stdout.byteLength < maxBytes)
      throw error;
    return { bytes: error.stdout.subarray(0, maxBytes), truncated: true };
  }
}

const statusByGit = {
  A: "added", C: "added", D: "deleted",
  M: "modified", R: "renamed", T: "type_changed",
} as const;

export function isPublicChangePath(path: string): boolean {
  if (!isLiteralRepositoryPath(path) || redactEvidenceText(path).redactions > 0) return false;
  const parts = path.toLowerCase().split("/");
  if (parts.some((name) =>
    [".git", ".maister", ".npmrc", ".netrc", ".git-credentials", ".pypirc"].includes(name)
    || name.startsWith(".env")
    || /\.(?:key|pem|p12|pfx)$/.test(name)
    || /^id_(?:rsa|dsa|ecdsa|ed25519)$/.test(name)
  )) return false;
  return !/^\.claude\/(?:agents\/|skills\/|settings\.local\.json(?:\.maister-owned)?$)/i.test(path);
}

export function retainedArtifactTextType(
  filename: string | null,
): string | null {
  if (!filename || !isPublicChangePath(filename)) return null;
  if (/\.json$/i.test(filename)) return "application/json";

  return /\.(?:md|markdown|txt|log|csv|tsv|diff|patch|yaml|yml)$/i.test(
    filename,
  )
    ? "text/plain"
    : null;
}

export const REPOSITORY_TREE_MAX_BYTES = 2 * 1024 * 1024;

export const repositoryTreeArgs = (base: string): readonly string[] =>
  ["ls-tree", "-r", "-z", "--full-tree", "--end-of-options", base];

export function publicRepositoryTreePaths(raw: Buffer): string[] {
  return raw.toString("utf8").split("\0").flatMap((row) => {
    const separator = row.indexOf("\t");
    if (separator < 0 || !/^100(?:644|755) blob [a-f0-9]+$/.test(row.slice(0, separator)))
      return [];
    const name = row.slice(separator + 1);

    return isPublicChangePath(name) ? [name] : [];
  });
}

function decodeText(
  bytes: Uint8Array,
  cut: boolean,
  fail: WorkspaceChangeSource["fail"],
): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes, { stream: cut });
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return fail("unsupported_representation");
  }
}

/** Screen the bounded lookahead before releasing a complete UTF-8 prefix. */
export function screenedTextPreview(
  bytes: Uint8Array,
  cut: boolean,
  fail: WorkspaceChangeSource["fail"],
): TextPreview {
  const full = decodeText(bytes, cut, fail);
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\uFFFD]/u.test(full)
      || /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|https?:\/\/[^/\s@]+:[^/\s@]+@/u.test(full)
      || redactEvidenceText(full).redactions > 0)
    fail("unsupported_representation");
  const truncated = cut || bytes.byteLength > TEXT_PREVIEW_MAX_BYTES;
  const text = truncated
    ? decodeText(bytes.subarray(0, TEXT_PREVIEW_MAX_BYTES), true, fail)
    : full;
  return { text, truncated, byteLimit: TEXT_PREVIEW_MAX_BYTES, bytesReturned: Buffer.byteLength(text, "utf8") };
}

type BlobChange = WorkspaceChangeEntry & { blob: string | null; eligible: boolean };

function parseChanges(
  bytes: Buffer,
  fail: WorkspaceChangeSource["fail"],
): BlobChange[] {
  if (bytes.byteLength === 0) return [];
  const fields = decodeText(bytes, false, fail).split("\0");
  if (fields.pop() !== "") fail("unsupported_representation");
  const changes: BlobChange[] = [];
  for (let index = 0; index < fields.length;) {
    const record = /^:([0-7]{6}) ([0-7]{6}) ([a-f0-9]+) ([a-f0-9]+) ([ACDMRT])\d*$/.exec(fields[index++]);
    if (!record) return fail("unsupported_representation");
    const [, oldMode, mode, , blob, code] = record;
    const firstPath = fields[index++];
    const oldPath = code === "R" || code === "C" ? firstPath : undefined;
    const path = oldPath === undefined ? firstPath : fields[index++];
    if (!path) return fail("unsupported_representation");
    if (!GIT_OBJECT_ID.test(blob)) return fail("unsupported_representation");
    changes.push({
      path,
      ...(oldPath ? { oldPath } : {}),
      status: statusByGit[code as keyof typeof statusByGit],
      blob: mode === "000000" ? null : blob,
      eligible: isPublicChangePath(path) && (oldPath === undefined || isPublicChangePath(oldPath))
        && [oldMode, mode].every((value) => /^(?:100644|100755|000000)$/.test(value)),
    });
  }
  return changes.sort((left, right) => Buffer.compare(Buffer.from(left.path), Buffer.from(right.path)));
}

function cursorOffset(value: string, sourceWitness: string, fail: WorkspaceChangeSource["fail"]): number {
  const decoded = Buffer.from(value, "base64url").toString("utf8");
  const supplied = /^([a-f0-9]{64}):([0-9]{1,6})$/.exec(decoded);
  if (!supplied) return fail("invalid_request");
  if (supplied[1] !== sourceWitness) return fail("stale_source");
  return Number(supplied[2]);
}

async function readRegularTreeBlob(
  source: WorkspaceChangeSource,
  tree: string,
  path: string,
  maximum: number,
): Promise<{ bytes: Buffer; truncated: boolean }> {
  const { git, fail } = source;
  if (!isPublicChangePath(path)) return fail("resource_unavailable");
  const listing = await git(
    ["--literal-pathspecs", "ls-tree", "-z", "--full-tree", tree, "--", path],
    8192,
  );
  if (listing.truncated) return fail("resource_unavailable");
  const entry = decodeText(listing.bytes, false, fail);
  const tab = entry.indexOf("\t");
  const header = /^100(?:644|755) blob ([a-f0-9]+)$/.exec(entry.slice(0, tab));

  if (
    tab < 0 ||
    entry.slice(tab + 1) !== path + "\0" ||
    !header ||
    !GIT_OBJECT_ID.test(header[1])
  ) {
    return fail("resource_unavailable");
  }

  return git(["cat-file", "blob", header[1]], maximum);
}

export function workspaceSourceWitness(source: WorkspaceChangeSource): string {
  const { workspaceId, identity, base, tree } = source;

  return createHash("sha256")
    .update(JSON.stringify([workspaceId, ...identity, base, tree]))
    .digest("hex");
}

function workspaceIndexWitness(source: WorkspaceChangeSource): string {
  return createHash("sha256")
    .update(JSON.stringify([workspaceSourceWitness(source), source.indexTree]))
    .digest("hex");
}

/** Read binary bytes from a protected Git tree under the selected source witness. */
export async function readWitnessedGitSide(
  source: WorkspaceChangeSource,
  input: { path: string; sourceWitness: string; side: "base" | "index" | "worktree" },
  maximum: number = MAX_OBJECT_RESPONSE_BYTES,
): Promise<Buffer> {
  const indexed = input.side === "index";
  const witness = indexed ? workspaceIndexWitness(source) : workspaceSourceWitness(source);
  if (witness !== input.sourceWitness) return source.fail("stale_source");
  const tree = indexed ? source.indexTree : input.side === "base" ? source.base : source.tree;
  if (!tree || !GIT_OBJECT_ID.test(tree)) return source.fail("stale_source");
  const result = await readRegularTreeBlob(source, tree, input.path, maximum);
  if (result.truncated) return source.fail("unsupported_representation");

  return result.bytes;
}

export async function readGitChangePreview(
  source: WorkspaceChangeSource,
  query: WorkspaceChangeSelection,
): Promise<WorkspaceChangePreview> {
  const { workspaceId, base, tree, git, fail } = source;
  if (!GIT_OBJECT_ID.test(base) || !GIT_OBJECT_ID.test(tree)) fail("stale_source");
  if (query.path !== undefined && !isLiteralRepositoryPath(query.path)) fail("invalid_request");
  if ((query.mode === "file" || query.mode === "literal") && (!query.path || !query.sourceWitness)) fail("invalid_request");

  const sourceWitness = workspaceSourceWitness(source);
  if (query.sourceWitness !== undefined && query.sourceWitness !== sourceWitness) fail("stale_source");
  if (query.mode === "literal") {
    if (!query.path || query.cursor !== undefined || query.limit !== undefined)
      return fail("invalid_request");

    const { bytes, truncated } = await readRegularTreeBlob(source, tree, query.path, TEXT_PREVIEW_LOOKAHEAD_BYTES);
    return { workspaceId, sourceWitness, preview: screenedTextPreview(bytes, truncated, fail) };
  }
  const range = [base, tree, "--"];
  const native = await git(["diff", "--raw", "--no-ext-diff", "--no-textconv", "--no-abbrev", "--find-renames", "-z", ...range], INVENTORY_MAX_BYTES);
  if (native.truncated) fail("change_inventory_too_large");
  const all = parseChanges(native.bytes, fail);
  const entries = all.filter((entry) => entry.eligible);
  if (query.mode === "changes") {
    if (query.path) {
      if (query.cursor || query.limit !== undefined || query.includeIndexWitness) fail("invalid_request");
      const target = entries.find(({ path }) => path === query.path);
      if (!target) return fail("resource_unavailable");
      const { blob: _blob, eligible: _eligible, ...entry } = target;
      return { workspaceId, sourceWitness, items: [entry], nextCursor: null };
    }
    const offset = query.cursor ? cursorOffset(query.cursor, sourceWitness, fail) : 0;
    const upper = offset + (query.limit ?? 20);
    return {
      workspaceId, sourceWitness,
      ...(query.includeIndexWitness && source.indexTree && { indexWitness: workspaceIndexWitness(source) }),
      items: entries.slice(offset, upper).map(({ blob: _blob, eligible: _eligible, ...entry }) => entry),
      nextCursor: upper < entries.length
        ? Buffer.from(sourceWitness + ":" + upper).toString("base64url")
        : null,
    };
  }

  const selected = query.path ? entries.filter((entry) => entry.path === query.path || entry.oldPath === query.path) : entries;
  if (query.path && selected.length === 0) fail("resource_unavailable");
  if (query.mode === "file") {
    const target = selected.find(({ path }) => path === query.path);
    if (!target) return fail("resource_unavailable");
    const { blob, eligible: _eligible, ...entry } = target;
    if (!blob) return fail("changed_file_deleted");
    const { bytes, truncated } = await git(["cat-file", "blob", blob], TEXT_PREVIEW_LOOKAHEAD_BYTES);
    return { workspaceId, sourceWitness, entry, preview: screenedTextPreview(bytes, truncated, fail) };
  }

  const patches: Buffer[] = [];
  let available = TEXT_PREVIEW_LOOKAHEAD_BYTES;
  let truncated = false;
  const allPaths = all.flatMap((entry) => entry.oldPath ? [entry.path, entry.oldPath] : [entry.path]);
  for (const [index, entry] of selected.entries()) {
    const paths = entry.oldPath ? [entry.oldPath, entry.path] : [entry.path];
    // Literal Git pathspecs still recurse if a former file is now a directory.
    if (paths.some((path) => allPaths.some((candidate) => candidate.startsWith(path + "/"))))
      fail("unsupported_representation");
    if (index === 64) {
      truncated = true;
      break;
    }
    const patch = await git(
      ["--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", "--no-color", "--find-renames", "--src-prefix=a/", "--dst-prefix=b/", ...range, ...paths],
      available,
    );
    if (/(?:^|\n)(?:Binary files .* differ|GIT binary patch)(?:\n|$)/u.test(patch.bytes.toString("utf8")))
      fail("unsupported_representation");
    patches.push(patch.bytes);
    available -= patch.bytes.byteLength;
    if (patch.truncated || (available === 0 && index < selected.length - 1)) {
      truncated = true;
      break;
    }
  }

  return { workspaceId, sourceWitness, preview: screenedTextPreview(Buffer.concat(patches), truncated, fail) };
}
