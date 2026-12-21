// The standalone Run stream emits unclassified ticks. Comparing snapshots
// detects status and step transitions that need a fresh server-rendered view.

export interface RunViewSnapshot {
  runStatus?: string | null;
  currentStepId?: string | null;
  preparationStage?: string | null;
}

export function runViewKey(snap: RunViewSnapshot): string {
  return `${snap.runStatus ?? ""}::${snap.currentStepId ?? ""}::${snap.preparationStage ?? ""}`;
}

export function shouldRefreshRunView(
  seenKey: string,
  snap: RunViewSnapshot,
): boolean {
  return runViewKey(snap) !== seenKey;
}
