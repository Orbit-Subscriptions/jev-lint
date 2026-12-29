import { describe, expect, test } from "bun:test";
import { extractChanges, parseApplyPatch } from "../src/extract";
import { formatFeedback, ruleSetFor, tierFor } from "../src/lint";

describe("extractChanges", () => {
  test("Write returns full content", () => {
    expect(extractChanges({ tool_name: "Write", tool_input: { file_path: "a.ts", content: "x" } })).toEqual([
      { filePath: "a.ts", addedCode: "x", changeKind: "write" },
    ]);
  });

  test("Edit returns new_string as the added code and old_string as the removed code", () => {
    const [change] = extractChanges({ tool_name: "Edit", tool_input: { file_path: "a.ts", old_string: "old", new_string: "new" } });
    expect([change.addedCode, change.removedCode]).toEqual(["new", "old"]);
  });

  test("MultiEdit joins every new_string", () => {
    const [change] = extractChanges({
      tool_name: "MultiEdit",
      tool_input: {
        file_path: "a.swift",
        edits: [
          { old_string: "a", new_string: "b" },
          { old_string: "c", new_string: "d" },
        ],
      },
    });
    expect([change.addedCode, change.removedCode]).toEqual(["b\n\nd", "a\n\nc"]);
  });

  test("unrelated tools produce nothing", () => {
    expect(extractChanges({ tool_name: "Bash", tool_input: { command: "ls" } })).toEqual([]);
  });
});

describe("parseApplyPatch", () => {
  test("keeps + lines per file as added code and - lines as removed code, and skips deletes and context", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: src/a.ts",
      "@@ function f",
      " context",
      "-removed",
      "+added one",
      "+added two",
      "*** Add File: src/b.ts",
      "+new file",
      "*** Delete File: src/c.ts",
      "*** End Patch",
    ].join("\n");
    expect(parseApplyPatch(patch)).toEqual([
      { filePath: "src/a.ts", addedCode: "added one\nadded two", changeKind: "patch", removedCode: "removed" },
      { filePath: "src/b.ts", addedCode: "new file", changeKind: "patch" },
    ]);
  });

  test("CRLF patches parse like LF patches", () => {
    const patch = "*** Begin Patch\r\n*** Update File: src/a.ts\r\n@@\r\n-old\r\n+new line\r\n*** End Patch\r\n";
    expect(parseApplyPatch(patch)).toEqual([{ filePath: "src/a.ts", addedCode: "new line", changeKind: "patch", removedCode: "old" }]);
  });

  test("separates disjoint hunks with a blank line and adjusts unchangedFlagLines offsets", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: src/a.ts",
      "@@",
      "-old one",
      "+added one",
      "+added two",
      " unchanged context",
      "-const prev = run(true, false);",
      "+const next = run(true, false);",
      "*** End Patch",
    ].join("\n");
    expect(parseApplyPatch(patch)).toEqual([
      {
        filePath: "src/a.ts",
        addedCode: "added one\nadded two\n\nconst next = run(true, false);",
        changeKind: "patch",
        removedCode: "old one\n\nconst prev = run(true, false);",
        unchangedFlagLines: [3],
      },
    ]);
  });

  test("a patch with only removals yields nothing", () => {
    expect(parseApplyPatch("*** Begin Patch\n*** Update File: a.ts\n-x\n*** End Patch")).toEqual([]);
  });
});

describe("lint helpers", () => {
  test("language routing by extension", () => {
    expect(ruleSetFor("/x/App.swift")?.language).toBe("swift");
    expect(ruleSetFor("/x/page.TSX")?.language).toBe("typescript");
    expect(ruleSetFor("/x/README.md")).toBeUndefined();
  });

  test("tiers", () => {
    const t = { high: 0.8, medium: 0.5 };
    expect(tierFor(0.95, t)).toBe("high");
    expect(tierFor(0.6, t)).toBe("medium");
    expect(tierFor(0.2, t)).toBeUndefined();
  });

  test("feedback is empty when there are no findings", () => {
    const base = {
      filePath: "a.ts",
      changeKind: "edit" as const,
      language: "typescript",
      probabilities: {},
      latencyMs: 1,
      inputTokens: 1,
      model: "m",
      asked: 1,
      gatedOut: 0,
      ruleRevision: "r1",
      evaluatedRules: [],
    };
    expect(formatFeedback([{ ...base, findings: [] }])).toBe("");
    const text = formatFeedback([{ ...base, findings: [{ ruleId: "r", probability: 0.6, tier: "medium", fix: "do x" }] }]);
    expect(text).toContain("double-check");
    expect(text).toContain("r (p=0.60): do x");
    expect(text).toContain("only the code this edit added");
    const whole = formatFeedback([{ ...base, changeKind: "write", findings: [{ ruleId: "r", probability: 0.9, tier: "high", fix: "x" }] }]);
    expect(whole).toContain("whole file");
  });

  test("feedback ends with JEV_LINT_DISMISS_HINT when it is set", () => {
    const result = {
      filePath: "a.ts",
      changeKind: "edit" as const,
      language: "typescript",
      probabilities: {},
      latencyMs: 1,
      inputTokens: 1,
      model: "m",
      asked: 1,
      gatedOut: 0,
      ruleRevision: "r1",
      evaluatedRules: [],
      findings: [{ ruleId: "r", probability: 0.9, tier: "high" as const, fix: "x" }],
    };
    const saved = process.env.JEV_LINT_DISMISS_HINT;
    try {
      delete process.env.JEV_LINT_DISMISS_HINT;
      expect(formatFeedback([result])).toEndWith("Fix real issues.");
      process.env.JEV_LINT_DISMISS_HINT = "When a flag is wrong, record why: dismiss <rule>";
      expect(formatFeedback([result])).toEndWith("Fix real issues.\nWhen a flag is wrong, record why: dismiss <rule>");
      expect(formatFeedback([{ ...result, findings: [] }])).toBe("");
    } finally {
      if (saved === undefined) delete process.env.JEV_LINT_DISMISS_HINT;
      else process.env.JEV_LINT_DISMISS_HINT = saved;
    }
  });
});

describe("rule gate", () => {
  test("a rule with no matching `when` pattern is skipped; rules without `when` always apply", async () => {
    const { gateRules } = await import("../src/lint");
    const set = {
      language: "typescript",
      extensions: [".ts"],
      rules: [
        { id: "effect", question: "q", true: "t", false: "f", fix: "x", when: ["useEffect"] },
        { id: "always", question: "q", true: "t", false: "f", fix: "x" },
        { id: "broken", question: "q", true: "t", false: "f", fix: "x", when: ["(unclosed"] },
      ],
    };
    expect(gateRules(set, "const a = 1;").rules.map((r) => r.id)).toEqual(["always", "broken"]);
    expect(gateRules(set, "useEffect(() => {}, [])").rules.map((r) => r.id)).toEqual(["effect", "always", "broken"]);
  });
});
