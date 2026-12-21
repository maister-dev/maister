// The standalone Run stream emits unclassified ticks. Comparing snapshots
// detects status and step transitions that need a fresh server-rendered view.

export interface RunViewSnapshot {
  runStatus?: string | null;
  currentStepId?: string | null;
  preparationStage?: string | null;
  outputRepairKey?: string | null;
}

export function runViewKey(snap: RunViewSnapshot): string {
  const base = `${snap.runStatus ?? ""}::${snap.currentStepId ?? ""}::${snap.preparationStage ?? ""}`;

  return snap.outputRepairKey ? `${base}::${snap.outputRepairKey}` : base;
}

export function shouldRefreshRunView(
  seenKey: string,
  snap: RunViewSnapshot,
): boolean {
  return runViewKey(snap) !== seenKey;
}
