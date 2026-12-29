import "server-only";

import type { SqlTransaction } from "@/lib/db/sql-types";

import { sql } from "drizzle-orm";
import pino from "pino";

import { getDb } from "@/lib/db/client";
import {
  matchingFlowRefs,
  publicFlowRef,
  type FlowReference,
} from "@/lib/flows/package-flow-ref";

const log = pino({
  name: "flows-resolve-ref",
  level: process.env.LOG_LEVEL ?? "info",
});

export type FlowRefMismatch = {
  field: "flowId";
  expected: string;
  received: string;
  validRefs: string[];
};

export type FlowRefResolution =
  { ok: true; flowId: string } | { ok: false; detail: FlowRefMismatch };

const EXPECTED =
  "a Flow UUID (flows.id), package:local name, physical alias (flows.flow_ref_id), or unambiguous local name";

export async function readProjectFlowReferences(
  db: SqlTransaction,
  projectId: string,
): Promise<FlowReference[]> {
  const { rows } = await db.execute(sql`
    SELECT f.id, f.flow_ref_id AS "flowRefId", p.name AS "packageName",
           f.manifest->>'name' AS "manifestName", f.enabled_revision_id AS "enabledRevisionId"
    FROM flows f LEFT JOIN package_installs p ON p.id=f.package_install_id
    WHERE f.project_id=${projectId}
  `);

  return rows as FlowReference[];
}

/**
 * Resolve a body-controlled flow reference to the flow's `flows.id`, scoped to
 * `projectId`.
 *
 * An exact id takes precedence over a sibling ref. A bare name needs an
 * unambiguous member or a matching parent package for in-package delegation.
 *
 * Returns a discriminated result rather than throwing: each call site maps a
 * miss onto its own error taxonomy (`CONFIG` for triage/task writes,
 * `PRECONDITION` for launch) while surfacing the same self-correcting detail.
 */
export async function resolveFlowRef(
  projectId: string,
  ref: string,
  db?: SqlTransaction,
  packageName?: string | null,
  evaluationRevisionId?: string,
): Promise<FlowRefResolution> {
  const _db = db ?? getDb();

  log.debug({ projectId, ref }, "resolve-flow-ref");

  const rows = await readProjectFlowReferences(_db, projectId);
  const matches = matchingFlowRefs(rows, ref, packageName);

  if (matches.length === 1) {
    const flowId = matches[0].id;

    log.debug({ projectId, ref, flowId }, "resolve-flow-ref hit");

    return { ok: true, flowId };
  }

  const ambiguous = matches.length > 1;

  // A retained recipe may predate qualification. Only its exact enabled
  // revision can disambiguate two matching members, never their shared SHA.
  if (ambiguous && evaluationRevisionId) {
    const pinned = matches.filter(
      (row) => row.enabledRevisionId === evaluationRevisionId,
    );

    if (pinned.length === 1) return { ok: true, flowId: pinned[0].id };
  }
  const validRefs = (ambiguous ? matches : rows)
    .map((row) => (ambiguous && !row.packageName ? row.id : publicFlowRef(row)))
    .sort();
  const expected = ambiguous
    ? "a qualified Flow reference or UUID (ambiguous local name)"
    : EXPECTED;

  log.debug({ projectId, ref, validRefs }, "resolve-flow-ref miss");

  return {
    ok: false,
    detail: { field: "flowId", expected, received: ref, validRefs },
  };
}

/**
 * Render a mismatch as the message text carried by the caller's MaisterError.
 *
 * On a miss `validRefs` lists every ref INSTALLED in the project, which is deliberately
 * wider than `flow_list` (launchable-only): task creation accepts any installed
 * flow, so filtering here would hide legitimate choices. Launchability is a
 * separate gate with its own message, so the wording promises existence — not
 * assignability — to avoid steering a caller onto a disabled flow.
 */
export function formatFlowRefError(detail: FlowRefMismatch): string {
  const refs =
    detail.validRefs.length > 0 ? detail.validRefs.join(", ") : "(none)";

  return `invalid ${detail.field}: expected ${detail.expected}; received "${detail.received}"; refs installed in this project: ${refs} (a triage verdict additionally requires the flow to be launchable)`;
}
