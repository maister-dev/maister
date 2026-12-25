import "server-only";

import { readFile, stat } from "node:fs/promises";
import path from "node:path";

import { MaisterError } from "@/lib/errors";

export type RawNodeOutputPayload =
  | { kind: "absent" }
  | { kind: "invalid"; reason: string }
  | { kind: "value"; value: unknown };

function stripBom(s: string): string {
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

export function parseRawNodeOutputPayload(
  raw: string,
  maxBytes: number,
  label: string,
): RawNodeOutputPayload {
  const bytes = Buffer.byteLength(raw, "utf8");

  if (bytes > maxBytes) {
    return {
      kind: "invalid",
      reason: `${label} is ${bytes} bytes — exceeds MAISTER_NODE_OUTPUT_MAX_BYTES (${maxBytes})`,
    };
  }

  const text = stripBom(raw).trim();

  if (text.length === 0) {
    return { kind: "invalid", reason: `${label} is empty` };
  }

  try {
    return { kind: "value", value: JSON.parse(text) as unknown };
  } catch (err) {
    return {
      kind: "invalid",
      reason: `${label} is not valid JSON: ${(err as Error).message}`,
    };
  }
}

// node.id comes from the manifest, so it must satisfy the filename-segment
// invariant before it is embedded in a run-dir path — a separator would let a
// manifest escape the run directory (mirrors the resolveOutputResultSchema
// escape-guard).
const NODE_ID_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

// Per-attempt cli/check output transport file. Single source of truth for the
// path: runner-cli injects it as MAISTER_OUTPUT_FILE, the seam reads it back.
export function cliOutputFilePath(args: {
  runtimeRoot: string;
  projectSlug: string;
  runId: string;
  nodeId: string;
  attempt: number;
}): string {
  if (!NODE_ID_SEGMENT_RE.test(args.nodeId)) {
    throw new MaisterError(
      "CONFIG",
      `node id "${args.nodeId}" is not a valid filename segment — MAISTER_OUTPUT_FILE path would escape the run directory`,
    );
  }

  return path.join(
    args.runtimeRoot,
    ".maister",
    args.projectSlug,
    "runs",
    args.runId,
    `output-${args.nodeId}-${args.attempt}.json`,
  );
}

export async function readCliOutputFile(
  filePath: string,
  maxBytes: number,
): Promise<RawNodeOutputPayload> {
  let st: Awaited<ReturnType<typeof stat>>;

  try {
    st = await stat(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;

    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "absent" };

    return {
      kind: "invalid",
      reason: `cannot stat MAISTER_OUTPUT_FILE: ${(err as Error).message}`,
    };
  }

  if (!st.isFile()) {
    return {
      kind: "invalid",
      reason: "MAISTER_OUTPUT_FILE path is not a regular file",
    };
  }

  if (st.size > maxBytes) {
    return {
      kind: "invalid",
      reason: `MAISTER_OUTPUT_FILE is ${st.size} bytes — exceeds MAISTER_NODE_OUTPUT_MAX_BYTES (${maxBytes})`,
    };
  }

  let raw: string;

  try {
    raw = await readFile(filePath, "utf8");
  } catch (err) {
    return {
      kind: "invalid",
      reason: `cannot read MAISTER_OUTPUT_FILE: ${(err as Error).message}`,
    };
  }

  return parseRawNodeOutputPayload(raw, maxBytes, "MAISTER_OUTPUT_FILE");
}
