import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { BoundClient } from "@/lib/execution-host/client";
import type { OperationalResourceKind } from "@/lib/run-results/operational-types";

import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, readlink, realpath } from "node:fs/promises";
import path from "node:path";

import {
  OPERATIONAL_DIAGNOSIS_BUDGETS,
  OPERATIONAL_DIAGNOSIS_MANIFEST_NAME,
  OPERATIONAL_DIAGNOSIS_NDJSON_SCHEMA,
} from "../../../runtime/operational-workspace";
import { captureOperationalBaseline } from "@/lib/agents/operational-integrity";
import { MaisterError } from "@/lib/errors";
import { publishRuntimeObject } from "@/lib/execution-host/runtime-objects";
import { executeRepositoryGit } from "@/lib/project-config-persistence/git-process";
const CHUNK_BYTES = OPERATIONAL_DIAGNOSIS_BUDGETS.maxInlineFileBytes;
const PACK_BYTES = OPERATIONAL_DIAGNOSIS_BUDGETS.maxPartBytes;

function evidenceId(runId: string, bytes: Uint8Array): string {
  const digest = createHash("sha256").update(runId).update(bytes).digest("hex");

  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

/** A bounded, reversible NDJSON archive includes ignored/binary files and links.
 * Only opaque immutable objects leave the checkout; no source bytes enter DB.
 */
export async function preserveOperationalEvidence(input: {
  db: Db;
  resource?: "primary" | "context";
  runId: string;
  cwd: string;
  resourceKind: OperationalResourceKind;
  client: BoundClient;
  renew: () => Promise<void>;
}): Promise<string[]> {
  const snapshot = await captureOperationalBaseline(
    input.db,
    input.cwd,
    input.resourceKind,
    { stage: "evidence_capture", resource: input.resource },
  );
  const root = await realpath(input.cwd);
  const objectIds: string[] = [];
  let parts: string[] = [];
  let size = 0;
  let total = 0;
  let sharedBuffer: Buffer | null = null;
  const publish = async (
    bytes: Uint8Array,
    logicalName: string,
  ): Promise<string> => {
    await input.renew();
    const result = await publishRuntimeObject({
      client: input.client,
      objectId: evidenceId(input.runId, bytes),
      kind: "diagnostic",
      logicalName,
      mimeType: "application/x-ndjson",
      retentionClass: "run",
      bytes,
    });

    await input.renew();

    return result.objectId;
  };
  const flush = async (): Promise<void> => {
    if (size === 0) return;
    const id = await publish(
      new TextEncoder().encode(parts.join("")),
      `operational-diagnosis-${objectIds.length}.ndjson`,
    );

    objectIds.push(id);
    parts = [];
    size = 0;
  };
  const append = async (record: object): Promise<void> => {
    const line = `${JSON.stringify(record)}\n`;

    total += Buffer.byteLength(line);
    if (total > OPERATIONAL_DIAGNOSIS_BUDGETS.maxTotalEncodedBytes)
      throw new MaisterError(
        "PRECONDITION",
        "operational diagnosis exceeds the bounded archive limit",
        { details: { reason: "operational_evidence_limit" } },
      );
    if (size + Buffer.byteLength(line) > PACK_BYTES) await flush();
    parts.push(line);
    size += Buffer.byteLength(line);
  };

  for (const entry of snapshot.source) {
    const absolute = path.join(root, entry.path);

    if ((await realpath(path.dirname(absolute))) !== path.dirname(absolute))
      throw new MaisterError(
        "PRECONDITION",
        "diagnostic source path changed during preservation",
        { details: { reason: "operational_evidence_race" } },
      );
    if (entry.type === "symlink") {
      await append({ ...entry, target: await readlink(absolute) });
    } else if (entry.type === "file") {
      const handle = await open(
        absolute,
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
      const hash = createHash("sha256");
      let offset = 0;

      try {
        await append({ ...entry, record: "file" });
        const buffer = (sharedBuffer ??= Buffer.alloc(CHUNK_BYTES));

        while (true) {
          const read = await handle.read(buffer, 0, buffer.length, null);

          if (!read.bytesRead) break;
          hash.update(buffer.subarray(0, read.bytesRead));
          await append({
            path: entry.path,
            offset,
            bytes: buffer.subarray(0, read.bytesRead).toString("base64"),
          });
          offset += read.bytesRead;
          if (offset > OPERATIONAL_DIAGNOSIS_BUDGETS.maxSingleFileBytes)
            throw new MaisterError(
              "PRECONDITION",
              "diagnostic file exceeds preservation limit",
              { details: { reason: "operational_evidence_limit" } },
            );
        }
      } finally {
        await handle.close();
      }
      if (hash.digest("hex") !== entry.sha256)
        throw new MaisterError(
          "CONFLICT",
          "diagnostic bytes changed during preservation",
          { details: { reason: "operational_evidence_race" } },
        );
    } else await append(entry);
  }
  if (input.resourceKind !== "plain_directory") {
    const git = async (args: string[]): Promise<string> => {
      await input.renew();
      const result = await executeRepositoryGit(
        root,
        ["-c", "core.fsmonitor=false", ...args],
        {
          env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
          timeout: 30_000,
          maxBuffer: 16 * 1024 * 1024,
        },
      );

      return result.stdout;
    };
    const heads = [
      ...new Set(
        (await git(["reflog", "show", "--format=%H", "HEAD"]))
          .trim()
          .split("\n")
          .filter(Boolean),
      ),
    ];

    if (
      heads.length > OPERATIONAL_DIAGNOSIS_BUDGETS.maxReflogHeads ||
      heads.some((sha) => !/^[a-f0-9]{40,64}$/.test(sha))
    )
      throw new MaisterError(
        "PRECONDITION",
        "operational Git history exceeds the bounded diagnosis limit",
        { details: { reason: "operational_evidence_limit" } },
      );
    await append({ record: "git_reflog_heads", heads });
    const appendPatch = async (
      record: string,
      patch: string,
      sha?: string,
    ): Promise<void> => {
      const bytes = Buffer.from(patch);

      for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES)
        await append({
          record,
          sha,
          offset,
          bytes: bytes
            .subarray(offset, offset + CHUNK_BYTES)
            .toString("base64"),
        });
    };

    for (const sha of heads)
      await appendPatch(
        "git_commit_patch",
        await git([
          "show",
          "--format=fuller",
          "--binary",
          "--no-ext-diff",
          "--no-textconv",
          sha,
          "--",
        ]),
        sha,
      );
    await appendPatch(
      "git_index_patch",
      await git([
        "diff",
        "--cached",
        "--binary",
        "--no-ext-diff",
        "--no-textconv",
        "--",
      ]),
    );
  }
  await flush();
  const { capturedAt: _capturedAt, ...witness } = snapshot;
  const manifest = await publish(
    new TextEncoder().encode(
      `${JSON.stringify({ version: 1, format: OPERATIONAL_DIAGNOSIS_NDJSON_SCHEMA, runId: input.runId, witness, parts: objectIds })}\n`,
    ),
    OPERATIONAL_DIAGNOSIS_MANIFEST_NAME,
  );

  return [manifest, ...objectIds];
}
