// Finds the code a Bash command added. A Bash command can change files (`sed -i`, a heredoc, a
// redirect, a script), but its tool input names no file, so extract.ts can't see the change.
// Instead, the PreToolUse hook snapshots the working tree, and the PostToolUse hook diffs the
// working tree against that snapshot. Each changed file's added lines become one "patch" change,
// like a Codex apply_patch.
//
// A snapshot is a tree written from a temporary copy of the index, so the repo's own index,
// stash, and refs never change. It only adds unreferenced objects, which `git gc` removes.
// Concurrent Bash commands in one repo see each other's changes, because both diffs cover the
// whole working tree.
//
// The check skips a changed file whose content existed before the command: in the base commit, or
// in a stash entry. Such a file holds code that `git checkout`, `git pull`, `git reset`, or
// `git stash pop` wrote, not code the agent wrote.

import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { ChangedFile } from "./extract";
import { ruleSetFor } from "./lint";

type BashEvent = { tool_use_id?: string; tool_input?: Record<string, unknown>; cwd?: string };
type Tree = { root: string; tree: string };
// Before the command: `tips` are the commits that HEAD and every ref pointed at, `stashes` the stash
// entries, and `time` the start time in Unix seconds.
type Snapshot = Tree & { tips: string[]; stashes: string[]; time: number };

const SNAPSHOT_DIR = join(homedir(), ".local/state/jev-lint/bash-snapshots");
// The next PreToolUse deletes a snapshot older than this, such as one whose PostToolUse never
// ran because the user denied the command.
const SNAPSHOT_TTL_MS = 24 * 60 * 60_000;
// More files with added lines than this is a bulk operation, such as a code generator or a
// formatter run, not code the agent wrote.
export const MAX_BASH_FILES = 20;

function git(args: string[], cwd: string, env?: Record<string, string>, stdin?: string): string | undefined {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    env: { ...process.env, ...env },
    stdin: stdin === undefined ? undefined : new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "ignore",
  });
  return result.exitCode === 0 ? result.stdout.toString() : undefined;
}

function lines(output: string | undefined): string[] {
  return (output ?? "").split("\n").filter(Boolean);
}

// The repo root and a tree id for the working tree as it is now, untracked files included and
// ignored files excluded.
export function snapshotTree(cwd: string): Tree | undefined {
  const root = git(["rev-parse", "--show-toplevel"], cwd)?.trim();
  const indexPath = git(["rev-parse", "--git-path", "index"], cwd)?.trim();
  if (!root || !indexPath) return undefined;
  const scratch = mkdtempSync(join(tmpdir(), "jev-lint-index-"));
  try {
    const index = join(scratch, "index");
    // Starting from the real index lets `git add` skip every file whose stat data is unchanged.
    const realIndex = isAbsolute(indexPath) ? indexPath : resolve(cwd, indexPath);
    if (existsSync(realIndex)) copyFileSync(realIndex, index);
    const env = { GIT_INDEX_FILE: index };
    if (git(["add", "--all", "--", "."], root, env) === undefined) return undefined;
    const tree = git(["write-tree"], root, env)?.trim();
    return tree ? { root, tree } : undefined;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

// Git quotes a path that holds a quotation mark, a backslash, or a control character, and
// escapes those characters as in C.
const ESCAPES: Record<string, string> = { n: "\n", t: "\t", '"': '"', "\\": "\\" };
function unquotePath(path: string): string {
  if (!path.startsWith('"')) return path;
  return path
    .slice(1, -1)
    .replace(/\\([0-7]{3}|.)/g, (_, escaped: string) =>
      escaped.length === 3 ? String.fromCharCode(Number.parseInt(escaped, 8)) : (ESCAPES[escaped] ?? escaped),
    );
}

// The added and removed lines of each added or modified file, from `git diff -U0` output.
function parseUnifiedDiff(diff: string, root: string): ChangedFile[] {
  const files: ChangedFile[] = [];
  let current:
    | {
        filePath: string;
        addedHunks: string[][];
        removedHunks: string[][];
        added: string[];
        removed: string[];
      }
    | undefined;
  // Header lines run from "diff --git" to the first "@@". An added line can itself start with "++ ".
  let inHeader = false;
  const flushHunk = () => {
    if (!current) return;
    if (current.added.length) current.addedHunks.push(current.added);
    if (current.removed.length) current.removedHunks.push(current.removed);
    current.added = [];
    current.removed = [];
  };
  const flush = () => {
    flushHunk();
    if (current?.addedHunks.length)
      files.push({
        filePath: current.filePath,
        addedCode: current.addedHunks.map((hunk) => hunk.join("\n")).join("\n\n"),
        changeKind: "patch",
        ...(current.removedHunks.length ? { removedCode: current.removedHunks.map((hunk) => hunk.join("\n")).join("\n\n") } : {}),
      });
    current = undefined;
  };
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      flush();
      inHeader = true;
      continue;
    }
    if (line.startsWith("@@")) {
      if (inHeader) inHeader = false;
      else flushHunk();
      continue;
    }
    if (inHeader && line.startsWith("+++ ")) {
      // Git ends the header with a tab when the path has a space.
      const path = unquotePath(line.slice(4).replace(/\t$/, ""));
      current = path.startsWith("b/")
        ? { filePath: join(root, path.slice(2)), addedHunks: [], removedHunks: [], added: [], removed: [] }
        : undefined;
      continue;
    }
    if (!inHeader && current && line.startsWith("+")) current.added.push(line.slice(1));
    if (!inHeader && current && line.startsWith("-")) current.removed.push(line.slice(1));
  }
  flush();
  return files;
}

// The snapshot file for one Bash call. Claude Code gives its PreToolUse and PostToolUse hooks the
// same tool_use_id.
function snapshotPath(event: BashEvent): string | undefined {
  return event.tool_use_id ? join(SNAPSHOT_DIR, event.tool_use_id.replace(/[^\w.-]/g, "_")) : undefined;
}

function removeStaleSnapshots(now = Date.now()) {
  for (const name of readdirSync(SNAPSHOT_DIR)) {
    const path = join(SNAPSHOT_DIR, name);
    // A concurrent PostToolUse can delete the snapshot between the listing and this read.
    const modified = statSync(path, { throwIfNoEntry: false })?.mtimeMs;
    if (modified !== undefined && now - modified > SNAPSHOT_TTL_MS) rmSync(path, { force: true });
  }
}

// PreToolUse: record the working tree before the command runs.
export function saveBashSnapshot(event: BashEvent) {
  const path = snapshotPath(event);
  const tree = path && snapshotTree(event.cwd ?? process.cwd());
  if (!path || !tree) return;
  const snapshot: Snapshot = {
    ...tree,
    tips: [
      ...new Set(
        lines(git(["for-each-ref", "--format=%(objectname)"], tree.root)).concat(
          lines(git(["rev-parse", "--verify", "--quiet", "HEAD"], tree.root)),
        ),
      ),
    ],
    stashes: lines(git(["stash", "list", "--format=%H"], tree.root)),
    time: Math.floor(Date.now() / 1000),
  };
  mkdirSync(SNAPSHOT_DIR, { recursive: true });
  removeStaleSnapshots();
  writeFileSync(path, JSON.stringify(snapshot));
}

// The newest commit on HEAD's first-parent chain that the command didn't create. The command
// created a commit when no ref reached it before the command, it was committed after the command
// started, and it has one parent, as with `git commit` or `git commit --amend`. A pulled commit is
// new to the repo, but it was committed before the command.
function baseCommit(before: Snapshot): string | undefined {
  const unreached = new Set(
    lines(git(["rev-list", "--stdin"], before.root, undefined, ["HEAD", ...before.tips.map((tip) => `^${tip}`)].join("\n"))),
  );
  for (const line of lines(git(["log", "--first-parent", "--format=%H %ct %P", "-n", "100", "HEAD"], before.root))) {
    const [commit, committed, ...parents] = line.split(" ");
    if (!unreached.has(commit) || Number(committed) < before.time || parents.length !== 1) return commit;
  }
  return undefined;
}

// The absolute paths whose content in `tree` matches their content in one of `commits`.
function pathsFromCommits(root: string, tree: string, commits: string[], paths: string[]): Set<string> {
  const relativePaths = paths.map((path) => relative(root, path)).filter((path) => !path.includes("\n"));
  const queries = relativePaths.flatMap((path) => [tree, ...commits].map((source) => `${source}:${path}`));
  const objects = (git(["cat-file", "--batch-check=%(objectname)"], root, undefined, `${queries.join("\n")}\n`) ?? "").split("\n");
  const matching = new Set<string>();
  relativePaths.forEach((path, i) => {
    const [current, ...earlier] = objects.slice(i * (commits.length + 1), (i + 1) * (commits.length + 1));
    if (current && earlier.includes(current)) matching.add(join(root, path));
  });
  return matching;
}

// PostToolUse: the files the command changed whose content matches neither the base commit nor a
// stash entry, and that a rule set covers. Returns nothing when more than MAX_BASH_FILES such
// files have added lines, whether or not a rule set covers them.
export function bashChanges(event: BashEvent): ChangedFile[] {
  const path = snapshotPath(event);
  if (!path || !existsSync(path)) return [];
  const before = JSON.parse(readFileSync(path, "utf8")) as Snapshot;
  rmSync(path, { force: true });
  const after = snapshotTree(before.root);
  if (!after || after.tree === before.tree) return [];
  const diff = git(
    // A renamed file adds only the lines it changed. `core.quotePath=false` keeps non-ASCII paths unquoted.
    [
      "-c",
      "core.quotePath=false",
      "diff",
      "--find-renames",
      "--no-ext-diff",
      "--no-color",
      "--diff-filter=AMR",
      "-U0",
      before.tree,
      after.tree,
    ],
    before.root,
  );
  if (!diff) return [];
  const added = parseUnifiedDiff(diff, before.root);
  const base = baseCommit(before);
  const existing = pathsFromCommits(
    before.root,
    after.tree,
    base ? [base, ...before.stashes] : before.stashes,
    added.map((c) => c.filePath),
  );
  const changes = added.filter((c) => !existing.has(c.filePath));
  if (changes.length > MAX_BASH_FILES) return [];
  return changes.filter((c) => ruleSetFor(c.filePath, undefined, before.root));
}
