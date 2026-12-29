import { packageFlowAlias } from "../../../runtime/package-names";

/** Match the reviewed member against either generation of a stored reference. */
export function matchesPackageFlowRef(
  packageName: string,
  localId: string | null,
  ref: string,
): boolean {
  return (
    localId !== null &&
    (ref === localId || ref === packageFlowAlias(packageName, localId))
  );
}

export type FlowReference = {
  id: string;
  enabledRevisionId?: string | null;
  flowRefId: string;
  packageName: string | null;
  manifestName: string | null;
};

// The manifest owns the local name of an aliased member. For older installs
// the stored ref is the local id, even if the YAML name used to differ.
export function localFlowId(row: FlowReference): string {
  return row.packageName &&
    row.manifestName &&
    packageFlowAlias(row.packageName, row.manifestName) === row.flowRefId
    ? row.manifestName
    : row.flowRefId;
}

export function publicFlowRef(row: FlowReference): string {
  return row.packageName
    ? `${row.packageName}:${localFlowId(row)}`
    : row.flowRefId;
}

/** A standalone name can also be an installed package's local name. */
export function distinctFlowRef(
  rows: readonly FlowReference[],
  row: FlowReference,
): string {
  if (row.packageName) return publicFlowRef(row);

  return rows.some(
    (other) => other.id !== row.id && localFlowId(other) === row.flowRefId,
  )
    ? row.id
    : row.flowRefId;
}

/** Never resolve a bare name by row order, including during rolling upgrades. */
export function matchingFlowRefs(
  rows: readonly FlowReference[],
  ref: string,
  packageName?: string | null,
): FlowReference[] {
  const byId = rows.find((row) => row.id === ref);

  if (byId) return [byId];
  const qualified = rows.filter(
    (row) => row.packageName && publicFlowRef(row) === ref,
  );

  if (qualified.length) return qualified;
  const local = rows.filter((row) => localFlowId(row) === ref);
  const own =
    packageName && local.filter((row) => row.packageName === packageName);

  if (own && own.length) return own;
  const aliases = rows.filter(
    (row) => row.flowRefId === ref && localFlowId(row) !== ref,
  );

  return [...aliases, ...local];
}

/** Event filters can carry an old bare name, an alias or a qualified name. */
export function flowEventRefs(
  rows: readonly FlowReference[],
  id: string,
): string[] {
  const row = rows.find((candidate) => candidate.id === id);

  if (!row) return [id];
  const refs = new Set([
    row.flowRefId,
    publicFlowRef(row),
    localFlowId(row),
    id,
  ]);

  return [...refs].filter((ref) => {
    const matches = matchingFlowRefs(rows, ref);

    return matches.length === 1 && matches[0].id === id;
  });
}
