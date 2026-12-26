import type {
  BudgetAxis,
  BudgetLimits,
  BudgetScope,
} from "@/lib/runs/execution-policy";

// effective(scope, meter) = ceilingOverride?.[scope]?.[meter] ?? snapshot[scope]?.[meter].
export function effectiveLimit(
  snapshotBudget: BudgetAxis,
  override: BudgetAxis | undefined,
  scope: BudgetScope,
  meter: keyof BudgetLimits,
): number | null {
  const fromOverride = override?.[scope]?.[meter];

  if (typeof fromOverride === "number") return fromOverride;
  const fromSnapshot = snapshotBudget[scope]?.[meter];

  return typeof fromSnapshot === "number" ? fromSnapshot : null;
}

// A positive, finite limit is "set". 0 / null / negative = unlimited (fail-open).
export function isSetLimit(value: number | null): value is number {
  return value !== null && Number.isFinite(value) && value > 0;
}
