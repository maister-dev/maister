import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { z } from "zod";

const sessionRecordSchema = z
  .object({
    sessionId: z.uuid(),
    acpSessionId: z.string().min(1),
    request: z
      .object({
        runId: z.string().min(1),
        agentKind: z.enum(["operational", "code_delivery"]).optional(),
        readOnlySession: z.boolean().optional(),
        autoApprovePermissions: z.boolean().optional(),
        runner: z
          .object({
            runnerId: z.string().optional(),
            model: z.string().optional(),
            adapter: z.string().optional(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough(),
    prompts: z.array(z.object({ prompt: z.string() }).passthrough()),
  })
  .passthrough();

export type StubSessionRecord = z.infer<typeof sessionRecordSchema>;

export class StubSessionRecordError extends Error {
  readonly name = "StubSessionRecordError";
}

/** Readers may already hold a descriptor for the previous complete record. */
export function writeStubSessionRecord(
  file: string,
  record: Readonly<{ sessionId: string; acpSessionId: string; request: unknown; prompts: readonly unknown[] }>,
): void {
  const staging = `${file}.${randomUUID()}.tmp`;

  try {
    writeFileSync(staging, JSON.stringify(record, null, 2), { flag: "wx" });
    renameSync(staging, file);
  } finally {
    rmSync(staging, { force: true });
  }
}

export function appendStubSessionPrompt(file: string, prompt: unknown): void {
  // A resumed session can predate this controlled supervisor's record directory.
  if (!existsSync(file)) return;
  const record = readStubSessionRecord(file);

  writeStubSessionRecord(file, { ...record, prompts: [...record.prompts, prompt] });
}

function readStubSessionRecord(file: string): StubSessionRecord {
  const name = path.basename(file);
  const source = readFileSync(file, "utf8");
  const message = `Invalid controlled supervisor session record: ${name}`;
  let decoded: unknown;

  try {
    decoded = JSON.parse(source);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new StubSessionRecordError(message);
  }
  const parsed = sessionRecordSchema.safeParse(decoded);

  if (!parsed.success || parsed.data.sessionId !== name.slice(0, -5))
    throw new StubSessionRecordError(message);

  return parsed.data;
}

/** Both controlled supervisors write UUID.json session records. Other typed
 * fixture files share this directory but are not session records. A malformed
 * canonical file is a fixture failure, never a record to silently skip.
 */
export function readStubSessionRecords(directory: string): StubSessionRecord[] {
  if (!existsSync(directory)) return [];

  return readdirSync(directory)
    .filter((name) =>
      /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json$/.test(name),
    )
    .map((name) => readStubSessionRecord(path.join(directory, name)));
}
