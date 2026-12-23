import type { TestResult, TestStep } from "@playwright/test/reporter";

import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";

import AdmZip from "adm-zip";
import { z } from "zod";

import { MAISTER_ERROR_CODES } from "../../runtime/maister-error.ts";

const maxRequests = 12;
const counter = z.number().int().nonnegative().safe();
const method = z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const networkRecord = z.object({
  method,
  operation: z.enum([
    "take-over",
    "release",
    "claim",
    "persist-config",
    "abandon",
    "api",
    "document",
    "other",
  ]),
  startMs: counter,
  durationMs: counter.nullable(),
  status: z.number().int().min(100).max(599).nullable(),
  failure: z.enum(["aborted", "timeout", "network"]).nullable(),
});

// Parse again at the public CI boundary. No arbitrary text, URLs or payloads.
const actionStep = z.object({
  line: counter,
  startMs: counter,
  durationMs: counter.nullable(),
  failed: z.boolean(),
});

const serverSource = z.enum([
  "api-run-abandon",
  "execution-host",
  "flow-driver",
  "flow-runner",
  "flow-runner-graph",
  "hitl-service",
  "workspace-checkpoint",
  "other",
]);
const sqlState = z.string().regex(/^(?=.*\d)[0-9A-Z]{5}$/u);
const domainCode = z.enum(MAISTER_ERROR_CODES);
const serverSummary = z.object({
  log: z.enum(["read", "tail", "missing", "unreadable"]),
  omitted: counter,
  errors: z
    .array(
      z.object({
        atMs: counter,
        source: serverSource,
        code: domainCode.optional(),
        level: z.literal([40, 50, 60]),
        status: z.number().int().min(500).max(599).nullable(),
        sqlState: sqlState.nullable(),
      }),
    )
    .max(6),
});

export const browserFailure = z.object({
  steps: z.array(actionStep).max(6),
  declaration: counter,
  durationMs: counter,
  status: z.enum(["failed", "timedOut", "interrupted"]),
  trace: z.enum(["read", "missing", "oversize", "unreadable"]),
  omitted: counter,
  requests: z.array(networkRecord).max(maxRequests),
  server: serverSummary.optional(),
});

// Correlate by time only. Concurrent cases can share this Web process.
// Never include messages, SQL, exception objects or arbitrary logger names.
export function browserServerErrors(
  path: string,
  result: Pick<TestResult, "startTime" | "duration">,
): z.infer<typeof serverSummary> {
  const errors: z.infer<typeof serverSummary>["errors"] = [];
  const start = result.startTime.getTime();
  let fd: number | undefined;

  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size, 512 * 1024));
    const offset = size - buffer.length;
    const length = readSync(fd, buffer, 0, buffer.length, offset);

    for (const line of buffer.toString("utf8", 0, length).split("\n")) {
      if (!line.startsWith("{")) continue;
      let row: Record<string, unknown>;

      try {
        row = JSON.parse(line);
      } catch (error) {
        // Next and Pino share stdout. A concurrent write can also end mid-line.
        if (error instanceof SyntaxError) continue;
        throw error;
      }
      const { time, level, status } = row;

      if (
        typeof time !== "number" ||
        !Number.isSafeInteger(time) ||
        time < start ||
        time > start + result.duration
      )
        continue;
      const http =
        typeof status === "number" &&
        Number.isInteger(status) &&
        status >= 500 &&
        status <= 599
          ? status
          : null;

      if (level !== 50 && level !== 60 && !(level === 40 && http)) continue;
      errors.push({
        atMs: time - start,
        level,
        source: serverSource.safeParse(row.name).data ?? "other",
        code: domainCode.safeParse(row.code).data,
        status: http,
        sqlState: sqlState.safeParse(row.sqlState).data ?? null,
      });
    }

    return {
      log: offset ? "tail" : "read",
      omitted: Math.max(0, errors.length - 6),
      errors: errors.length > 6 ? [errors[0], ...errors.slice(-5)] : errors,
    };
  } catch (error) {
    return {
      log:
        (error as NodeJS.ErrnoException).code === "ENOENT"
          ? "missing"
          : "unreadable",
      errors: [],
      omitted: 0,
    };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// Source lines correlate a pending waiter with the click or assertion that
// ran alongside it. Playwright step titles and parameters can include secrets.
export function browserSteps(result: TestResult): z.infer<typeof actionStep>[] {
  const actions: z.infer<typeof actionStep>[] = [];

  function visit(steps: TestStep[]): void {
    for (const step of steps) {
      if (
        step.location &&
        (step.category === "pw:api" || step.category === "expect")
      ) {
        actions.push({
          line: step.location.line,
          startMs: Math.max(
            0,
            step.startTime.getTime() - result.startTime.getTime(),
          ),
          durationMs: step.duration < 0 ? null : step.duration,
          failed: !!step.error,
        });
      }
      visit(step.steps);
    }
  }

  visit(result.steps);

  return actions.slice(-6);
}

type NetworkRecord = z.infer<typeof networkRecord>;
type NetworkSummary = Pick<
  z.infer<typeof browserFailure>,
  "trace" | "omitted" | "requests"
>;

const snapshot = z.object({
  startedDateTime: z.string(),
  time: z.number(),
  _resourceType: z.string().optional(),
  request: z.object({ method: z.string(), url: z.string() }),
  response: z.object({
    status: z.number(),
    _failureText: z.string().optional(),
  }),
});

function operation(
  path: string,
  resourceType?: string,
): NetworkRecord["operation"] {
  const action = /^\/api\/assignments\/[^/]+\/([^/]+)$/u.exec(path)?.[1];

  if (action === "take-over" || action === "claim" || action === "release")
    return action;
  if (/^\/api\/projects\/[^/]+\/persist-config$/u.test(path))
    return "persist-config";
  if (/^\/api\/runs\/[^/]+\/abandon$/u.test(path)) return "abandon";
  if (path.startsWith("/api/")) return "api";

  return resourceType === "document" ? "document" : "other";
}

function summarize(raw: unknown, start: number): NetworkRecord | null {
  const row = snapshot.parse(raw);
  const verb = method.safeParse(row.request.method);

  if (!verb.success) return null;
  const path = new URL(row.request.url).pathname;
  const status = row.response.status > 0 ? row.response.status : null;
  const error = row.response._failureText;

  if (
    verb.data === "GET" &&
    row._resourceType !== "document" &&
    !error &&
    !path.startsWith("/api/") &&
    (status === null || status < 400)
  )
    return null;

  return networkRecord.parse({
    method: verb.data,
    operation: operation(path, row._resourceType),
    startMs: Math.max(0, Date.parse(row.startedDateTime) - start),
    durationMs: row.time < 0 ? null : Math.round(row.time),
    status,
    failure: !error
      ? null
      : /aborted|cancel/i.test(error)
        ? "aborted"
        : /timed?[_ ]?out/i.test(error)
          ? "timeout"
          : "network",
  });
}

// Only the local Playwright trace is inspected. Pending requests are flushed
// at teardown and may appear after newer, completed requests in the archive.
export function browserNetwork(
  result: Pick<TestResult, "attachments" | "startTime">,
): NetworkSummary {
  const path = result.attachments.find(
    (item) => item.name === "trace" && item.contentType === "application/zip",
  )?.path;
  const empty = { omitted: 0, requests: [] };

  if (!path) return { ...empty, trace: "missing" };
  try {
    if (statSync(path).size > 32 * 1024 * 1024)
      return { ...empty, trace: "oversize" };
    const archive = new AdmZip(path);
    const files = archive
      .getEntries()
      .filter((file) => file.entryName.endsWith(".network"));

    if (!files.length) return { ...empty, trace: "missing" };
    if (
      files.reduce((sum, file) => sum + file.header.size, 0) >
      4 * 1024 * 1024
    )
      return { ...empty, trace: "oversize" };

    const observed: NetworkRecord[] = [];

    for (const file of files) {
      for (const line of file.getData().toString("utf8").split("\n")) {
        if (!line) continue;
        const event: { type?: unknown; snapshot?: unknown } = JSON.parse(line);

        if (event.type !== "resource-snapshot") continue;
        const record = summarize(event.snapshot, result.startTime.getTime());

        if (record) observed.push(record);
      }
    }
    // Teardown can cancel dozens of prefetches after a single missed click.
    const priority = (row: NetworkRecord): number => {
      if (row.method !== "GET") return 3;
      if (row.operation === "other" && row.failure === "aborted") return 0;
      if (row.failure || (row.status ?? 0) >= 400) return 2;

      return 1;
    };
    const requests = observed
      .sort((a, b) => priority(b) - priority(a) || b.startMs - a.startMs)
      .slice(0, maxRequests)
      .sort((a, b) => a.startMs - b.startMs);

    return {
      trace: "read",
      omitted: observed.length - requests.length,
      requests,
    };
  } catch {
    // A damaged archive must not replace the test failure or expose parser input.
    return { ...empty, trace: "unreadable" };
  }
}
