// Compatibility decoder for fully unstamped legacy ephemeral credentials.
// New machine-token authority comes from immutable server-owned columns.
export function parseBoundRunId(name: string): string | null {
  const match = /^(?:orchestrator-run|agent-run):(.+)$/.exec(name);

  return match ? match[1] : null;
}
