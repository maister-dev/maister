import "server-only";

import { execFile } from "node:child_process";
import { promisify } from "node:util";

import {
  asError,
  cLocaleGitEnv,
  errorText,
  EXEC_MAX_BUFFER,
  GIT_TIMEOUT_MS,
  log,
  runGit,
  streamGitTruncatedTo,
  withIntentToAddTempIndex,
} from "./git-exec";
import {
  absolutePathSchema,
  branchNameSchema,
  gitCommitSchema,
  gitRefSchema,
  validate,
} from "./schemas";

import { MaisterError } from "@/lib/errors";

const execFileAsync = promisify(execFile);

export type DiffRunWorkspaceArgs = {
  projectRepoPath: string;
  baseCommit: string;
  branch: string;
};

export type DiffRunWorkspaceFileMetadata = {
  path: string;
  status: string;
  additions: number;
  deletions: number;
  oldOid: string;
  newOid: string;
};

type RawDiffMetadata = {
  path: string;
  status: string;
  oldOid: string;
  newOid: string;
};

export interface DiffFileEntry {
  path: string;
  status: string;
  oldPath?: string;
}

export interface DiffChangeStatEntry extends DiffFileEntry {
  additions: number;
  deletions: number;
  binary: boolean;
}

export type DiffNameStatusArgs = {
  worktreePath: string;
  baseRef: string;
  branch: string;
};

export type LogRangeArgs = {
  worktreePath: string;
  baseRef: string;
  branch: string;
};

export type DiffRangeArgs = {
  worktreePath: string;
  baseRef: string;
  branch: string;
};

// A diff plus whether it was cut at EXEC_MAX_BUFFER. `truncated` is the
// structured signal a partial diff carries instead of an in-band marker, so a
// promotion/review surface can block on it rather than silently render a prefix.
export type DiffResult = { text: string; truncated: boolean };

// M30 (ADR-082, `uncommitted` diff scope): HEAD vs working tree, with
// untracked files rendered as additions, WITHOUT ever mutating the real
// index. Mechanism: copy the worktree's real index file to a temp
// GIT_INDEX_FILE, run `git add -N .` (intent-to-add for untracked; respects
// .gitignore) against the COPY, then `git diff HEAD` under the copy. A bare
// `git add -N` against the real index would flip untracked files to
// intent-to-add and corrupt `git status` for every other consumer.
export type WorkingTreeDiffResult = DiffResult & {
  nameStatus: DiffFileEntry[];
};

type ParsedNumstatEntry = {
  path: string;
  oldPath?: string;
  additions: number;
  deletions: number;
  binary: boolean;
};

type NumstatParserOptions = {
  strict: boolean;
};

function splitNulTerminated(stdout: string, dropEmpty: boolean): string[] {
  if (stdout.length === 0) return [];

  if (dropEmpty) {
    return stdout.split("\0").filter((part) => part.length > 0);
  }

  const parts = stdout.split("\0");

  if (parts.length > 0 && parts[parts.length - 1] === "") {
    parts.pop();
  }

  return parts;
}

function parseNumstatCountStrict(raw: string, line: string): number {
  if (raw === "-") return 0;

  const parsed = Number.parseInt(raw, 10);

  if (Number.isNaN(parsed)) {
    throw new MaisterError(
      "CONFLICT",
      `git diff --numstat returned an invalid count: ${JSON.stringify(line)}`,
    );
  }

  return parsed;
}

function parseNumstatCountLenient(value: string | undefined): number {
  if (value === undefined || value === "-") return 0;

  const parsed = Number(value);

  return Number.isFinite(parsed) ? parsed : 0;
}

function parseNumstatZOutput(
  stdout: string,
  options: NumstatParserOptions,
): Map<string, ParsedNumstatEntry> {
  const parts = splitNulTerminated(stdout, !options.strict);
  const entries = new Map<string, ParsedNumstatEntry>();

  for (let index = 0; index < parts.length; index += 1) {
    const record = parts[index];

    if (record.length === 0) continue;

    const fields = record.split("\t");
    const additionsRaw = fields[0];
    const deletionsRaw = fields[1];

    if (
      options.strict &&
      (!additionsRaw || !deletionsRaw || fields.length < 3)
    ) {
      throw new MaisterError(
        "CONFLICT",
        `git diff --numstat -z returned an invalid row: ${JSON.stringify(record)}`,
      );
    }

    const binary = additionsRaw === "-" || deletionsRaw === "-";
    const additions = options.strict
      ? parseNumstatCountStrict(additionsRaw, record)
      : parseNumstatCountLenient(additionsRaw);
    const deletions = options.strict
      ? parseNumstatCountStrict(deletionsRaw, record)
      : parseNumstatCountLenient(deletionsRaw);
    const pathTail = fields.length >= 3 ? fields.slice(2).join("\t") : "";

    if (pathTail.length > 0) {
      entries.set(pathTail, {
        path: pathTail,
        additions,
        deletions,
        binary,
      });
      continue;
    }

    if (!options.strict && fields.length < 2) continue;

    const oldPath = parts[index + 1];
    const filePath = parts[index + 2];

    if (!oldPath || !filePath) {
      if (options.strict) {
        throw new MaisterError(
          "CONFLICT",
          `git diff --numstat -z returned an invalid rename row: ${JSON.stringify(record)}`,
        );
      }

      continue;
    }

    if (options.strict) {
      const entry: ParsedNumstatEntry = {
        path: filePath,
        oldPath,
        additions,
        deletions,
        binary,
      };

      entries.set(entry.path, entry);
      entries.set(oldPath, entry);
    } else {
      entries.set(filePath, {
        path: filePath,
        additions,
        deletions,
        binary,
      });
    }

    index += 2;
  }

  return entries;
}

function parseRawDiff(stdout: string): RawDiffMetadata[] {
  const result: RawDiffMetadata[] = [];
  const parts = splitNulTerminated(stdout, true);

  for (let index = 0; index < parts.length; index += 1) {
    const meta = parts[index];

    if (!meta.startsWith(":")) continue;

    const tokens = meta.split(" ");
    const statusToken = tokens[4] ?? "M";
    const status = statusToken.slice(0, 1);
    const oldOid = tokens[2] ?? "";
    const newOid = tokens[3] ?? "";
    const pathPartCount = status === "R" || status === "C" ? 2 : 1;
    const filePath =
      pathPartCount === 2
        ? (parts[index + 2] ?? parts[index + 1] ?? "")
        : (parts[index + 1] ?? "");

    if (filePath.length > 0) {
      result.push({ path: filePath, status, oldOid, newOid });
    }

    index += pathPartCount;
  }

  return result;
}

function parseNameStatusZOutput(stdout: string): DiffFileEntry[] {
  const parts = splitNulTerminated(stdout, false);
  const entries: DiffFileEntry[] = [];

  for (let index = 0; index < parts.length;) {
    const statusRaw = parts[index];

    if (statusRaw.length === 0) {
      index += 1;
      continue;
    }

    const status = statusRaw.charAt(0);

    if (status === "R" || status === "C") {
      const oldPath = parts[index + 1];
      const filePath = parts[index + 2];

      if (!oldPath || !filePath) {
        throw new MaisterError(
          "CONFLICT",
          `git diff --name-status -z returned an invalid rename row: ${JSON.stringify(statusRaw)}`,
        );
      }

      entries.push({ path: filePath, status, oldPath });
      index += 3;
      continue;
    }

    const filePath = parts[index + 1];

    if (!filePath) {
      throw new MaisterError(
        "CONFLICT",
        `git diff --name-status -z returned an invalid row: ${JSON.stringify(statusRaw)}`,
      );
    }

    entries.push({ path: filePath, status });
    index += 2;
  }

  return entries;
}

function combineNameStatusWithNumstat(
  nameStatus: DiffFileEntry[],
  numstatByPath: Map<string, ParsedNumstatEntry>,
): DiffChangeStatEntry[] {
  return nameStatus.map((entry) => {
    const stats =
      numstatByPath.get(entry.path) ??
      (entry.oldPath ? numstatByPath.get(entry.oldPath) : undefined);

    return {
      ...entry,
      additions: stats?.additions ?? 0,
      deletions: stats?.deletions ?? 0,
      binary: stats?.binary ?? false,
    };
  });
}

export async function diffRunWorkspaceFileMetadata(
  args: DiffRunWorkspaceArgs,
): Promise<DiffRunWorkspaceFileMetadata[]> {
  const repo = validate(
    absolutePathSchema,
    args.projectRepoPath,
    "projectRepoPath",
  );
  const baseCommit = validate(gitCommitSchema, args.baseCommit, "baseCommit");
  const branch = validate(branchNameSchema, args.branch, "branch");
  const range = `${baseCommit}..${branch}`;

  try {
    const [raw, numstat] = await Promise.all([
      runGit(repo, ["diff", "--raw", "--no-abbrev", "-z", range]),
      runGit(repo, ["diff", "--numstat", "-z", range]),
    ]);
    const countsByPath = parseNumstatZOutput(numstat.stdout, { strict: false });

    return parseRawDiff(raw.stdout).map((metadata) => {
      const counts = countsByPath.get(metadata.path);

      return {
        ...metadata,
        additions: counts?.additions ?? 0,
        deletions: counts?.deletions ?? 0,
      };
    });
  } catch (err) {
    throw new MaisterError(
      "CONFLICT",
      `git diff metadata failed: ${errorText(err) || asError(err).message}`,
      { cause: asError(err) },
    );
  }
}

export async function diffRunWorkspace(
  args: DiffRunWorkspaceArgs,
): Promise<DiffResult> {
  const repo = validate(
    absolutePathSchema,
    args.projectRepoPath,
    "projectRepoPath",
  );
  const baseCommit = validate(gitCommitSchema, args.baseCommit, "baseCommit");
  const branch = validate(branchNameSchema, args.branch, "branch");
  const diffArgs = [
    "diff",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--end-of-options",
    `${baseCommit}..${branch}`,
  ];
  const label = "git diff";

  log.debug(
    { worktreePath: repo, baseRef: baseCommit, branch },
    "diffRunWorkspace",
  );

  // 2-dot: the literal stored-base -> branch tree delta. A 3-dot range diffs
  // from merge-base(base, branch), which under-reports the branch when its
  // history is rewritten off its stored base (rebase/reset). Matches the
  // documented contract (workbench.md) and the M18 review-panel `diffRange`.
  const result = await streamGitTruncatedTo(
    repo,
    diffArgs,
    EXEC_MAX_BUFFER,
    label,
    cLocaleGitEnv(),
  );

  if (result.truncated) {
    log.info(
      { worktreePath: repo, maxBuffer: EXEC_MAX_BUFFER, label },
      "diffRunWorkspace truncated — diff exceeded EXEC_MAX_BUFFER",
    );
  }

  return result;
}

export async function logRange(args: LogRangeArgs): Promise<string> {
  const wt = validate(absolutePathSchema, args.worktreePath, "worktreePath");
  const base = validate(gitRefSchema, args.baseRef, "baseRef");
  const br = validate(branchNameSchema, args.branch, "branch");

  log.debug({ worktreePath: wt, baseRef: base, branch: br }, "logRange");

  try {
    const { stdout } = await runGit(wt, [
      "log",
      "--oneline",
      "--no-color",
      "--end-of-options",
      `${base}..${br}`,
    ]);

    const commitCount = stdout.split("\n").filter((l) => l.length > 0).length;

    log.info({ worktreePath: wt, commitCount }, "logRange done");

    return stdout;
  } catch (err) {
    throw new MaisterError(
      "CONFLICT",
      `git log ${base}..${br} failed: ${errorText(err)}`,
      { cause: asError(err) },
    );
  }
}

function prepareDiffRange(args: DiffRangeArgs) {
  const wt = validate(absolutePathSchema, args.worktreePath, "worktreePath");
  const base = validate(gitRefSchema, args.baseRef, "baseRef");
  const br = validate(branchNameSchema, args.branch, "branch");
  const diffArgs = [
    "diff",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--end-of-options",
    `${base}..${br}`,
  ];

  return { wt, base, br, diffArgs };
}

export async function diffRange(args: DiffRangeArgs): Promise<DiffResult> {
  const { wt, base, br, diffArgs } = prepareDiffRange(args);
  const label = `git diff ${base}..${br}`;

  log.debug({ worktreePath: wt, baseRef: base, branch: br }, "diffRange");

  const result = await streamGitTruncatedTo(
    wt,
    diffArgs,
    EXEC_MAX_BUFFER,
    label,
    cLocaleGitEnv(),
  );

  if (result.truncated) {
    log.info(
      { worktreePath: wt, maxBuffer: EXEC_MAX_BUFFER, label },
      "diffRange truncated — diff exceeded EXEC_MAX_BUFFER",
    );
  }

  return result;
}

export async function diffRangeBounded(
  args: DiffRangeArgs,
  maxBytes: number,
): Promise<DiffResult> {
  const { wt, base, br, diffArgs } = prepareDiffRange(args);

  return streamGitTruncatedTo(
    wt,
    diffArgs,
    maxBytes,
    `git diff ${base}..${br}`,
    cLocaleGitEnv(),
  );
}

// ADR-120 (Codex #2): a git-log read bounded to `maxBytes` for prompt injection —
// streams `git log` and TRUNCATES at the bound instead of throwing on overflow
// (unlike `logRange`, which caps the child buffer at EXEC_MAX_BUFFER and throws
// `CONFLICT` when exceeded). The uncapped `logRange` stays for the payload route.
export async function logRangeBounded(
  args: LogRangeArgs,
  maxBytes: number,
): Promise<DiffResult> {
  const wt = validate(absolutePathSchema, args.worktreePath, "worktreePath");
  const base = validate(gitRefSchema, args.baseRef, "baseRef");
  const br = validate(branchNameSchema, args.branch, "branch");

  log.debug(
    { worktreePath: wt, baseRef: base, branch: br, maxBytes },
    "logRangeBounded",
  );

  return streamGitTruncatedTo(
    wt,
    ["log", "--oneline", "--no-color", "--end-of-options", `${base}..${br}`],
    maxBytes,
    `git log ${base}..${br}`,
    cLocaleGitEnv(),
  );
}

export async function diffWorkingTree(
  worktreePath: string,
  baseRef: string = "HEAD",
): Promise<WorkingTreeDiffResult> {
  const wt = validate(absolutePathSchema, worktreePath, "worktreePath");
  const base =
    baseRef === "HEAD" ? "HEAD" : validate(gitRefSchema, baseRef, "baseRef");

  log.debug({ worktreePath: wt, baseRef: base }, "diffWorkingTree");

  return await withIntentToAddTempIndex(wt, async (env) => {
    const gitEnv = { ...env, LC_ALL: "C" };
    const diffArgs = [
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--end-of-options",
      base,
    ];
    const label = `git diff ${base}`;
    const { text, truncated } = await streamGitTruncatedTo(
      wt,
      diffArgs,
      EXEC_MAX_BUFFER,
      label,
      gitEnv,
    );

    if (truncated) {
      log.info(
        { worktreePath: wt, maxBuffer: EXEC_MAX_BUFFER, label },
        "diffWorkingTree truncated — diff exceeded EXEC_MAX_BUFFER",
      );
    }

    let nameStatusRaw: string;

    try {
      ({ stdout: nameStatusRaw } = await execFileAsync(
        "git",
        [
          "-C",
          wt,
          "diff",
          "--name-status",
          "-z",
          "--find-renames",
          "--no-color",
          "--end-of-options",
          base,
        ],
        {
          signal: AbortSignal.timeout(GIT_TIMEOUT_MS),
          maxBuffer: EXEC_MAX_BUFFER,
          env: gitEnv,
        },
      ));
    } catch (err) {
      if (err instanceof MaisterError) throw err;
      throw new MaisterError(
        "CONFLICT",
        `git diff --name-status ${base} failed: ${errorText(err) || asError(err).message}`,
        { cause: asError(err) },
      );
    }
    const nameStatus = parseNameStatusZOutput(nameStatusRaw);

    return { text, truncated, nameStatus };
  });
}

// M22 Phase 5 (T5.1): the changed-files summary for the workbench diff. 2-dot
// (`base..branch`) to match diffRunWorkspace's literal stored-base -> branch tree
// delta so the file list lines up with the rendered diff (and with the M18
// review-panel `diffRange`). Uses `-z --find-renames` so git emits literal
// NUL-delimited UTF-8 paths without C-quoting or brace abbreviation.
export async function diffNameStatus(
  args: DiffNameStatusArgs,
): Promise<DiffFileEntry[]> {
  const wt = validate(absolutePathSchema, args.worktreePath, "worktreePath");
  const base = validate(gitRefSchema, args.baseRef, "baseRef");
  const br = validate(branchNameSchema, args.branch, "branch");

  log.debug({ worktreePath: wt, baseRef: base, branch: br }, "diffNameStatus");

  try {
    const { stdout } = await runGit(wt, [
      "diff",
      "--name-status",
      "-z",
      "--find-renames",
      "--no-color",
      "--end-of-options",
      `${base}..${br}`,
    ]);

    return parseNameStatusZOutput(stdout);
  } catch (err) {
    if (err instanceof MaisterError) throw err;

    throw new MaisterError(
      "CONFLICT",
      `git diff --name-status ${base}..${br} failed: ${errorText(err)}`,
      { cause: asError(err) },
    );
  }
}

export async function diffChangeStats(
  args: DiffNameStatusArgs,
): Promise<DiffChangeStatEntry[]> {
  const wt = validate(absolutePathSchema, args.worktreePath, "worktreePath");
  const base = validate(gitRefSchema, args.baseRef, "baseRef");
  const br = validate(branchNameSchema, args.branch, "branch");

  log.debug({ worktreePath: wt, baseRef: base, branch: br }, "diffChangeStats");

  try {
    const [nameStatus, { stdout: numstatRaw }] = await Promise.all([
      diffNameStatus({ worktreePath: wt, baseRef: base, branch: br }),
      runGit(wt, [
        "diff",
        "--numstat",
        "-z",
        "--find-renames",
        "--no-color",
        "--end-of-options",
        `${base}..${br}`,
      ]),
    ]);

    return combineNameStatusWithNumstat(
      nameStatus,
      parseNumstatZOutput(numstatRaw, { strict: true }),
    );
  } catch (err) {
    if (err instanceof MaisterError) throw err;

    throw new MaisterError(
      "CONFLICT",
      `git diff --numstat ${base}..${br} failed: ${errorText(err)}`,
      { cause: asError(err) },
    );
  }
}

// HEAD-vs-working-tree change stats (untracked rendered as additions). Pass
// `baseRef` to diff an arbitrary commit → working tree instead of HEAD — used
// by the scratch inspector to show base→worktree changes (committed +
// uncommitted + untracked) since a scratch agent edits files without
// committing, so the commit-range `base..branch` diff would be empty.
export async function diffWorkingTreeChangeStats(
  worktreePath: string,
  baseRef: string = "HEAD",
): Promise<DiffChangeStatEntry[]> {
  const wt = validate(absolutePathSchema, worktreePath, "worktreePath");
  const base =
    baseRef === "HEAD" ? "HEAD" : validate(gitRefSchema, baseRef, "baseRef");

  log.debug({ worktreePath: wt, baseRef: base }, "diffWorkingTreeChangeStats");

  return await withIntentToAddTempIndex(wt, async (env) => {
    const gitEnv = { ...env, LC_ALL: "C" };

    try {
      const [nameStatusResult, numstatResult] = await Promise.all([
        execFileAsync(
          "git",
          [
            "-C",
            wt,
            "diff",
            "--name-status",
            "-z",
            "--find-renames",
            "--no-color",
            "--end-of-options",
            base,
          ],
          {
            signal: AbortSignal.timeout(GIT_TIMEOUT_MS),
            maxBuffer: EXEC_MAX_BUFFER,
            env: gitEnv,
          },
        ),
        execFileAsync(
          "git",
          [
            "-C",
            wt,
            "diff",
            "--numstat",
            "-z",
            "--find-renames",
            "--no-color",
            "--end-of-options",
            base,
          ],
          {
            signal: AbortSignal.timeout(GIT_TIMEOUT_MS),
            maxBuffer: EXEC_MAX_BUFFER,
            env: gitEnv,
          },
        ),
      ]);

      return combineNameStatusWithNumstat(
        parseNameStatusZOutput(nameStatusResult.stdout),
        parseNumstatZOutput(numstatResult.stdout, { strict: true }),
      );
    } catch (err) {
      if (err instanceof MaisterError) throw err;

      throw new MaisterError(
        "CONFLICT",
        `git diff --numstat ${base} failed: ${errorText(err)}`,
        { cause: asError(err) },
      );
    }
  });
}
