import { MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";

export type ReleasePin = {
  projectId: string;
  commitSha: string;
  packageName?: string | null;
  packageTag?: string | null;
  peeledSha?: string | null;
  materialDigest?: string | null;
  engineVersion?: string | null;
};
export type ReleaseTuple = { pins: ReleasePin[] };
export type ReleaseCellRole =
  "baseline" | "intermediate" | "target" | "graph_transition";
export type ReleaseCellOutcome =
  "pending" | "passed" | "failed" | "guarded_refusal" | "stale";
type ReleaseCell = {
  cellKey: string;
  cellRole: ReleaseCellRole;
  combination: ReleaseTuple;
  combinationDigest: string;
};
type ReleasePath = { order: string[]; intermediateCells: string[] };
type ReleaseMatrixPlan = {
  cells: ReleaseCell[];
  paths: ReleasePath[];
  coverageComplete: boolean;
};
type ObservedCell = Pick<ReleaseCell, "cellKey" | "combinationDigest"> & {
  outcome: ReleaseCellOutcome;
};

export function canonicalReleaseTuple(tuple: ReleaseTuple): ReleaseTuple {
  return {
    pins: [...tuple.pins]
      .sort((a, b) => a.projectId.localeCompare(b.projectId))
      .map((pin) => ({
        projectId: pin.projectId,
        commitSha: pin.commitSha,
        packageName: pin.packageName ?? null,
        packageTag: pin.packageTag ?? null,
        peeledSha: pin.peeledSha ?? null,
        materialDigest: pin.materialDigest ?? null,
        engineVersion: pin.engineVersion ?? null,
      })),
  };
}

export function nativeCompatibilityPins(tuple: ReleaseTuple): {
  platform: ReleasePin;
  pkg: ReleasePin;
} | null {
  const platform = tuple.pins.find((pin) => !pin.packageName);
  const pkg = tuple.pins.find((pin) => pin.packageName);

  if (
    tuple.pins.length !== 2 ||
    !platform ||
    !pkg?.packageTag ||
    platform.projectId === pkg.projectId ||
    !pkg.materialDigest ||
    pkg.commitSha !== pkg.peeledSha ||
    pkg.engineVersion
  )
    return null;

  return { platform, pkg };
}

export function supportsNativeReleaseQualification(
  baseline: ReleaseTuple,
  candidate: ReleaseTuple,
): boolean {
  const current = nativeCompatibilityPins(baseline);
  const proposed = nativeCompatibilityPins(candidate);

  return Boolean(
    current &&
    proposed &&
    current.platform.projectId === proposed.platform.projectId &&
    current.pkg.projectId === proposed.pkg.projectId &&
    current.pkg.packageName === proposed.pkg.packageName,
  );
}

export function planReleaseMatrix(
  baseline: ReleaseTuple,
  candidate: ReleaseTuple,
  declaredOrders: readonly (readonly string[])[] = [],
): ReleaseMatrixPlan {
  const current = canonicalReleaseTuple(baseline).pins;
  const proposed = canonicalReleaseTuple(candidate).pins;
  const ids = current.map(({ projectId }) => projectId);

  if (
    !ids.length ||
    ids.length > 50 ||
    ids.length !== proposed.length ||
    new Set(ids).size !== ids.length ||
    proposed.some((pin, index) => pin.projectId !== ids[index])
  ) {
    throw new MaisterError(
      "CONFIG",
      "Release tuples must contain the same distinct projects",
    );
  }
  const cells = new Map<string, ReleaseCell>();
  const updated = proposed
    .filter(
      (value, index) => contentDigest(value) !== contentDigest(current[index]),
    )
    .map((pin) => pin.projectId);
  const initialKey = ids.length === 2 ? "current/current" : "baseline";
  const targetKey = ids.length === 2 ? "candidate/candidate" : "target";

  function addCell(
    cellKey: string,
    cellRole: ReleaseCellRole,
    transitioned: readonly string[],
  ): void {
    const upgraded = new Set(transitioned);
    const combination = {
      pins: current.map((pin, index) =>
        upgraded.has(pin.projectId) ? proposed[index]! : pin,
      ),
    };

    cells.set(cellKey, {
      cellKey,
      cellRole,
      combination,
      combinationDigest: contentDigest(combination),
    });
  }

  addCell(initialKey, "baseline", []);
  addCell(targetKey, "target", ids);
  if (!updated.length)
    return { cells: [...cells.values()], paths: [], coverageComplete: false };
  if (ids.length === 2) {
    const packageProject = current.find((pin) => pin.packageName)?.projectId;
    const platformProject = current.find((pin) => !pin.packageName)?.projectId;
    const [first, second] =
      packageProject && platformProject
        ? [platformProject, packageProject]
        : (ids as [string, string]);

    addCell("candidate/current", "intermediate", [first]);
    addCell("current/candidate", "intermediate", [second]);

    const paths =
      updated.length === 1
        ? [{ order: updated, intermediateCells: [] }]
        : [
            {
              order: [first, second],
              intermediateCells: ["candidate/current"],
            },
            {
              order: [second, first],
              intermediateCells: ["current/candidate"],
            },
          ];
    const allowed =
      declaredOrders.length === 0
        ? paths
        : paths.filter((path) =>
            declaredOrders.some(
              (order) =>
                order.length === path.order.length &&
                order.every((id, index) => id === path.order[index]),
            ),
          );

    return {
      cells: [...cells.values()],
      paths: allowed,
      coverageComplete: allowed.length > 0,
    };
  }
  const orders = ids.length === 1 ? [updated] : declaredOrders;

  if (
    !orders.length ||
    orders.length > 16 ||
    orders.some(
      (order) =>
        order.length !== updated.length ||
        new Set(order).size !== updated.length ||
        order.some((id) => !updated.includes(id)),
    )
  ) {
    return { cells: [...cells.values()], paths: [], coverageComplete: false };
  }
  const paths: ReleasePath[] = [];

  for (const order of orders) {
    const intermediateCells: string[] = [];

    for (let i = 1; i < order.length; i++) {
      const transitioned = order.slice(0, i);
      const cellKey = `transition/${contentDigest([...transitioned].sort()).slice(0, 32)}`;

      if (!cells.has(cellKey)) {
        if (cells.size === 64)
          return {
            cells: [...cells.values()],
            paths: [],
            coverageComplete: false,
          };
        addCell(cellKey, "graph_transition", transitioned);
      }
      intermediateCells.push(cellKey);
    }
    paths.push({ order: [...order], intermediateCells });
  }

  return { cells: [...cells.values()], paths, coverageComplete: true };
}

export function deriveReleaseQualification(
  matrix: ReleaseMatrixPlan,
  observations: readonly ObservedCell[],
) {
  const recorded = new Map(observations.map((value) => [value.cellKey, value]));
  const valid = new Map(
    matrix.cells.map((cell) => {
      const observed = recorded.get(cell.cellKey);
      const outcome =
        observed?.combinationDigest === cell.combinationDigest
          ? observed.outcome
          : "stale";

      return [cell.cellKey, outcome] as const;
    }),
  );
  const target = matrix.cells.find(({ cellRole }) => cellRole === "target");
  const baseline = matrix.cells.find(({ cellRole }) => cellRole === "baseline");
  const targetOutcome = target && valid.get(target.cellKey);
  const targetPassed = targetOutcome === "passed";
  const intermediate = matrix.cells.filter(
    ({ cellRole }) =>
      cellRole === "intermediate" || cellRole === "graph_transition",
  );
  const safeIntermediateCount = intermediate.filter(
    ({ cellKey }) => valid.get(cellKey) === "passed",
  ).length;
  const evaluatedIntermediateCount = intermediate.filter(({ cellKey }) => {
    const outcome = valid.get(cellKey);

    return (
      outcome === "passed" ||
      outcome === "failed" ||
      outcome === "guarded_refusal"
    );
  }).length;
  const stats = {
    targetPassed,
    safeIntermediateCount,
    evaluatedIntermediateCount,
    selectedOrder: null,
  };

  if (targetOutcome === "failed" || targetOutcome === "guarded_refusal")
    return {
      ...stats,
      status: "target_failed" as const,
      heldReason: "target_cell_failed",
    };
  if (
    !matrix.coverageComplete ||
    !baseline ||
    valid.get(baseline.cellKey) !== "passed" ||
    !targetPassed ||
    evaluatedIntermediateCount !== intermediate.length
  ) {
    return {
      ...stats,
      status: "held" as const,
      heldReason: "incomplete_qualification",
    };
  }
  const path = matrix.paths.find((path) =>
    path.intermediateCells.every((key) => valid.get(key) === "passed"),
  );

  if (!path)
    return {
      ...stats,
      status: "no_safe_order" as const,
      heldReason: "no_safe_release_order",
    };

  return {
    ...stats,
    status: "qualified" as const,
    heldReason: null,
    selectedOrder: path.order,
  };
}
