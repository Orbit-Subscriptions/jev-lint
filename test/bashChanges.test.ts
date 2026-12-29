import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bashChanges, MAX_BASH_FILES, saveBashSnapshot } from "../src/bashChanges";

function git(repo: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: repo, stdout: "pipe" });
  return result.stdout.toString();
}

describe("bashChanges: the code a Bash command added", () => {
  let repo: string;
  let call = 0;
  const event = (command: string) => ({
    session_id: "s",
    tool_use_id: `toolu_bash_test_${process.pid}_${call}`,
    tool_input: { command },
    cwd: repo,
  });

  beforeEach(() => {
    call += 1;
    repo = realpathSync(mkdtempSync(join(tmpdir(), "jev-lint-bash-")));
    git(repo, "init", "-q");
    writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
    writeFileSync(join(repo, "notes.bin"), "x");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "base");
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  test("an in-place edit and a new untracked file each become a patch of their added lines", () => {
    const e = event("sed -i 's/1/2/' a.ts && cat > b.ts <<'EOF'");
    saveBashSnapshot(e);
    writeFileSync(join(repo, "a.ts"), "export const a = 2;\n");
    writeFileSync(join(repo, "b.ts"), "export const b = 3;\n");
    expect(bashChanges(e)).toEqual([
      { filePath: join(repo, "a.ts"), addedCode: "export const a = 2;", changeKind: "patch", removedCode: "export const a = 1;" },
      { filePath: join(repo, "b.ts"), addedCode: "export const b = 3;", changeKind: "patch" },
    ]);
  });

  test("an added line that starts with ++ is code, not a file header", () => {
    const e = event("printf '++ counter;\\n' >> a.ts");
    saveBashSnapshot(e);
    writeFileSync(join(repo, "a.ts"), "export const a = 1;\n++ counter;\n");
    expect(bashChanges(e)).toEqual([{ filePath: join(repo, "a.ts"), addedCode: "++ counter;", changeKind: "patch" }]);
  });

  test("a change that only removes lines produces nothing", () => {
    writeFileSync(join(repo, "a.ts"), "export const a = 1;\nexport const gone = 2;\n");
    git(repo, "commit", "-qam", "two lines");
    const e = event("sed -i '/gone/d' a.ts");
    saveBashSnapshot(e);
    writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
    expect(bashChanges(e)).toEqual([]);
  });

  test("a renamed file adds only the lines it changed", () => {
    const e = event("git mv a.ts renamed.ts && echo 'export const r = 1;' >> renamed.ts");
    saveBashSnapshot(e);
    git(repo, "mv", "a.ts", "renamed.ts");
    writeFileSync(join(repo, "renamed.ts"), "export const a = 1;\nexport const r = 1;\n");
    expect(bashChanges(e)).toEqual([{ filePath: join(repo, "renamed.ts"), addedCode: "export const r = 1;", changeKind: "patch" }]);
  });

  test("a path with a space, a non-ASCII character, or a quotation mark keeps its name", () => {
    const e = event("printf ... > 'my file.ts' café.ts 'say \"hi\".ts'");
    saveBashSnapshot(e);
    writeFileSync(join(repo, "my file.ts"), "export const spaced = 1;\n");
    writeFileSync(join(repo, "café.ts"), "export const accented = 1;\n");
    writeFileSync(join(repo, 'say "hi".ts'), "export const quoted = 1;\n");
    const paths = bashChanges(e).map((c) => c.filePath);
    expect(paths.sort()).toEqual([join(repo, "café.ts"), join(repo, "my file.ts"), join(repo, 'say "hi".ts')].sort());
  });

  test("a file that no rule set covers is left out", () => {
    const e = event("echo y > notes.bin");
    saveBashSnapshot(e);
    writeFileSync(join(repo, "notes.bin"), "y");
    expect(bashChanges(e)).toEqual([]);
  });

  test("the snapshot leaves the repo's index and status as they were", () => {
    writeFileSync(join(repo, "a.ts"), "export const a = 5;\n");
    const status = git(repo, "status", "--porcelain");
    const e = event("true");
    saveBashSnapshot(e);
    expect(git(repo, "status", "--porcelain")).toBe(status);
    expect(git(repo, "diff", "--cached", "--name-only")).toBe("");
    expect(bashChanges(e)).toEqual([]);
  });

  test("a file that git checkout restores to the HEAD commit is skipped", () => {
    writeFileSync(join(repo, "a.ts"), "export const a = 7;\n");
    const e = event("git checkout -- a.ts");
    saveBashSnapshot(e);
    git(repo, "checkout", "--", "a.ts");
    expect(bashChanges(e)).toEqual([]);
  });

  test("a compound command that runs git and then writes a file still checks the written file", () => {
    writeFileSync(join(repo, "a.ts"), "export const a = 8;\n");
    const e = event("git stash && cat > b.ts <<'EOF'");
    saveBashSnapshot(e);
    git(repo, "stash");
    writeFileSync(join(repo, "b.ts"), "export const b = 9;\n");
    expect(bashChanges(e)).toEqual([{ filePath: join(repo, "b.ts"), addedCode: "export const b = 9;", changeKind: "patch" }]);
  });

  test("a file written and committed in one command is checked", () => {
    const e = event("cat > b.ts <<'EOF' ... && git add b.ts && git commit -m b");
    saveBashSnapshot(e);
    writeFileSync(join(repo, "b.ts"), "export const b = 10;\n");
    git(repo, "add", "b.ts");
    git(repo, "commit", "-qm", "b");
    expect(bashChanges(e)).toEqual([{ filePath: join(repo, "b.ts"), addedCode: "export const b = 10;", changeKind: "patch" }]);
  });

  test("a file edited and amended into the last commit in one command is checked", () => {
    const e = event("sed -i 's/1/11/' a.ts && git commit -a --amend --no-edit");
    saveBashSnapshot(e);
    writeFileSync(join(repo, "a.ts"), "export const a = 11;\n");
    git(repo, "commit", "-qa", "--amend", "--no-edit");
    expect(bashChanges(e)).toEqual([
      { filePath: join(repo, "a.ts"), addedCode: "export const a = 11;", changeKind: "patch", removedCode: "export const a = 1;" },
    ]);
  });

  test("a file that git stash pop restores is skipped", () => {
    writeFileSync(join(repo, "a.ts"), "export const a = 12;\n");
    git(repo, "stash");
    const e = event("git stash pop");
    saveBashSnapshot(e);
    git(repo, "stash", "pop");
    expect(bashChanges(e)).toEqual([]);
  });

  test("a file that git checkout brings from another branch is skipped", () => {
    git(repo, "checkout", "-qb", "other");
    writeFileSync(join(repo, "a.ts"), "export const a = 13;\n");
    git(repo, "commit", "-qam", "other");
    git(repo, "checkout", "-q", "-");
    const e = event("git checkout other");
    saveBashSnapshot(e);
    git(repo, "checkout", "-q", "other");
    expect(bashChanges(e)).toEqual([]);
  });

  test("a file that git pull brings from an earlier commit is skipped", () => {
    const upstream = realpathSync(mkdtempSync(join(tmpdir(), "jev-lint-bash-upstream-")));
    try {
      git(upstream, "clone", "-q", repo, ".");
      writeFileSync(join(upstream, "a.ts"), "export const a = 14;\n");
      const env = { ...process.env, GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z" };
      Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qam", "upstream"], { cwd: upstream, env });
      const e = event(`git pull ${upstream}`);
      saveBashSnapshot(e);
      git(repo, "pull", "-q", "--ff-only", upstream, "HEAD");
      expect(bashChanges(e)).toEqual([]);
    } finally {
      rmSync(upstream, { recursive: true, force: true });
    }
  });

  test("a bulk change of more files than the cap is skipped", () => {
    const e = event("bun run generate");
    saveBashSnapshot(e);
    for (let i = 0; i <= MAX_BASH_FILES; i += 1) writeFileSync(join(repo, `generated${i}.ts`), `export const g${i} = ${i};\n`);
    expect(bashChanges(e)).toEqual([]);
  });

  test("disjoint diff hunks are separated by a blank line while contiguous lines stay together", () => {
    writeFileSync(
      join(repo, "a.ts"),
      ["export const one = 1;", "export const keepA = 2;", "export const keepB = 3;", "export const two = 4;", ""].join("\n"),
    );
    git(repo, "commit", "-qam", "multi-line");
    const e = event("update two disjoint regions");
    saveBashSnapshot(e);
    writeFileSync(
      join(repo, "a.ts"),
      [
        "export const one = 10;",
        "export const oneExtra = 11;",
        "export const keepA = 2;",
        "export const keepB = 3;",
        "export const two = 40;",
        "",
      ].join("\n"),
    );
    expect(bashChanges(e)).toEqual([
      {
        filePath: join(repo, "a.ts"),
        addedCode: "export const one = 10;\nexport const oneExtra = 11;\n\nexport const two = 40;",
        changeKind: "patch",
        removedCode: "export const one = 1;\n\nexport const two = 4;",
      },
    ]);
  });

  test("without a snapshot from PreToolUse there is nothing to diff", () => {
    writeFileSync(join(repo, "a.ts"), "export const a = 6;\n");
    expect(bashChanges(event("sed -i 's/1/6/' a.ts"))).toEqual([]);
  });
});
