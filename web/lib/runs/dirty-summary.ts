export type DirtyFileState = "staged" | "unstaged" | "untracked";

export interface DirtySummary {
  files: Array<{ path: string; states: DirtyFileState[] }>;
  staged: number;
  unstaged: number;
  untracked: number;
  total: number;
}

// Parse `git status --porcelain=v1 --untracked-files=all` into the review
// payload (ADR-082). XY columns: X = index (staged), Y = working tree
// (unstaged); `??` = untracked. A file can be both staged and unstaged.
export function computeDirtySummary(porcelain: string): DirtySummary {
  const files: Array<{ path: string; states: DirtyFileState[] }> = [];
  let staged = 0;
  let unstaged = 0;
  let untracked = 0;

  for (const line of porcelain.split("\n")) {
    if (line.trim() === "") continue;
    const x = line.charAt(0);
    const y = line.charAt(1);
    // Rename lines are `XY old -> new`; keep the NEW path.
    const rawPath = line.slice(3);
    const path = rawPath.includes(" -> ")
      ? rawPath.slice(rawPath.indexOf(" -> ") + 4)
      : rawPath;
    const states: DirtyFileState[] = [];

    if (x === "?" && y === "?") {
      states.push("untracked");
      untracked += 1;
    } else {
      if (x !== " " && x !== "?") {
        states.push("staged");
        staged += 1;
      }
      if (y !== " " && y !== "?") {
        states.push("unstaged");
        unstaged += 1;
      }
    }

    files.push({ path, states });
  }

  return { files, staged, unstaged, untracked, total: files.length };
}
