import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Finding, formatFeedback, lintChange, type RuleSet } from "../src/lint";
import { codeBlocks, locateFindings, markdownBlocks } from "../src/locate";

describe("markdownBlocks", () => {
  test("paragraphs split at blank lines, headings stand alone, and fenced code is skipped", () => {
    const text = [
      "# Title",
      "The worker retries.",
      "It stops after three attempts.",
      "",
      "```ts",
      "const a = 1;",
      "",
      "const b = 2;",
      "```",
      "- one",
      "- two",
      "",
      "",
      "Last paragraph.",
    ].join("\n");
    expect(markdownBlocks(text)).toEqual([
      { line: 1, text: "# Title" },
      { line: 2, text: "The worker retries.\nIt stops after three attempts." },
      { line: 10, text: "- one\n- two" },
      { line: 14, text: "Last paragraph." },
    ]);
  });

  test("a longer closing fence closes the fence; a shorter one does not", () => {
    expect(markdownBlocks("````\n```\nstill code\n`````\nProse.")).toEqual([{ line: 5, text: "Prose." }]);
  });
});

// A fake Jev server: a rule's probability is 0.95 for text with ", and the", or with both "first" and
// "second". It is 0.5, below every cutoff, for text with only one of "first" and "second". Otherwise it
// is 0.1. It answers text with "unanswered", or text that starts with "Unanswered", with an error.
const asked: string[] = [];
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const body = (await req.json()) as { state: { added_code: string }; questions: Record<string, unknown> };
    asked.push(body.state.added_code);
    const text = body.state.added_code;
    if (text.includes("unanswered") || text.startsWith("Unanswered")) return new Response("error", { status: 500 });
    const first = text.includes("first");
    const second = text.includes("second");
    const noul = text.includes(", and the") || (first && second) ? 0.95 : first || second ? 0.5 : 0.1;
    const answers = Object.fromEntries(Object.keys(body.questions).map((id) => [id, { type: "noul", noul }]));
    return Response.json({ model: "fake", answers, usage: { input_tokens: 1, output_tokens: 0 } });
  },
});
afterAll(() => server.stop(true));
const baseUrl = `http://127.0.0.1:${server.port}`;

const rule = {
  id: "md-compound",
  question: "q",
  true: "t",
  false: "f",
  fix: "Split the sentence.",
  thresholds: { high: 0.85, medium: 0.65 },
};
const gated = { ...rule, id: "md-gated", when: ["\\bthen\\b"] };
const ruleSet: RuleSet = { language: "markdown", extensions: [".md"], rules: [rule, gated] };
const finding = (ruleId: string): Finding => ({ ruleId, probability: 0.9, tier: "high", fix: "Split the sentence." });
const doc = [
  "# Plan",
  "",
  "Not started. The owner decided, and the standard records it.",
  "",
  "Each step runs once.",
  "",
  "The job retries.",
  "It waits a minute.",
  "Then it fails, and the queue keeps it.",
  "",
  "- The first step reads.",
  "- The second step writes.",
].join("\n");

describe("codeBlocks", () => {
  test("paragraphs split at blank lines, and a line that starts with # or a fence stays code", () => {
    const text = ["#!/usr/bin/env bun", "const a = 1;", "", "", "```", "  const b = 2;", "  return b;"].join("\n");
    expect(codeBlocks(text)).toEqual([
      { line: 1, text: "#!/usr/bin/env bun\nconst a = 1;" },
      { line: 5, text: "```\n  const b = 2;\n  return b;" },
    ]);
  });
});

describe("locateFindings", () => {
  test("a write quotes the sentence that breaks the rule, or the paragraph when no sentence does alone", async () => {
    const { located } = await locateFindings({ filePath: "/x/plan.md", addedCode: doc, changeKind: "write" }, ruleSet, [finding(rule.id)], {
      timeoutMs: 5000,
      judge: { baseUrl },
    });
    expect(located.get(rule.id)?.locations.map((l) => [l.line, l.quote])).toEqual([
      [3, "The owner decided, and the standard records it."],
      [9, "Then it fails, and the queue keeps it."],
      [11, "- The first step reads. - The second step writes."],
    ]);
  });

  test("an edit finds each sentence's line in the file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jev-locate-"));
    const file = join(dir, "plan.md");
    writeFileSync(file, `# Intro\n\nOld text.\n\n${doc}\n`);
    const { located } = await locateFindings({ filePath: file, addedCode: doc, changeKind: "edit" }, ruleSet, [finding(rule.id)], {
      timeoutMs: 5000,
      judge: { baseUrl },
    });
    expect(located.get(rule.id)?.locations.map((l) => l.line)).toEqual([7, 13, 15]);
  });

  test("one paragraph skips the paragraph round and quotes the sentence that breaks the rule, or the paragraph", async () => {
    asked.length = 0;
    const paragraph = "- The worker retries.\n- Then it fails, and the queue keeps it.";
    const { located } = await locateFindings(
      { filePath: "/x/plan.md", addedCode: paragraph, changeKind: "write" },
      ruleSet,
      [finding(rule.id)],
      {
        timeoutMs: 5000,
        judge: { baseUrl },
      },
    );
    expect(asked).toEqual(["- The worker retries.", "- Then it fails, and the queue keeps it."]);
    expect(located.get(rule.id)?.locations.map((l) => [l.line, l.quote])).toEqual([[2, "- Then it fails, and the queue keeps it."]]);

    // No sentence breaks the rule alone, so the flag quotes the paragraph: an edit's reader cannot tell where it is.
    const dir = mkdtempSync(join(tmpdir(), "jev-locate-"));
    const file = join(dir, "plan.md");
    const list = "- The first step reads.\n- The second step writes.";
    writeFileSync(file, `# Plan\n\n${list}\n`);
    const { located: whole } = await locateFindings({ filePath: file, addedCode: list, changeKind: "patch" }, ruleSet, [finding(rule.id)], {
      timeoutMs: 5000,
      judge: { baseUrl },
    });
    expect(whole.get(rule.id)?.locations.map((l) => [l.line, l.quote])).toEqual([[3, "- The first step reads. - The second step writes."]]);
  });

  test("a document with more paragraphs than the cap groups them, so a late paragraph is still found", async () => {
    asked.length = 0;
    const paragraphs = Array.from({ length: 60 }, (_, index) => `Step ${index} runs, then stops.`);
    paragraphs[57] = "Step 57 runs, and the queue keeps it.";
    const long = paragraphs.join("\n\n");
    const { located } = await locateFindings(
      { filePath: "/x/plan.md", addedCode: long, changeKind: "write" },
      ruleSet,
      [finding(rule.id)],
      {
        timeoutMs: 5000,
        judge: { baseUrl },
      },
    );
    expect(asked.length).toBeLessThanOrEqual(24 + 36);
    expect(located.get(rule.id)?.locations.map((l) => [l.line, l.quote])).toEqual([[115, "Step 57 runs, and the queue keeps it."]]);
  });

  test("a group hit with no breaking sentence names the paragraph that breaks the rule, or the likeliest one", async () => {
    const paragraphs = Array.from({ length: 60 }, (_, index) => `Step ${index} runs, then stops.`);
    // Groups hold three paragraphs, so paragraphs 57 to 59 form the last group.
    paragraphs[58] = "- The first step reads.\n- The second step writes.";
    const { located } = await locateFindings(
      { filePath: "/x/plan.md", addedCode: paragraphs.join("\n\n"), changeKind: "write" },
      ruleSet,
      [finding(rule.id)],
      { timeoutMs: 5000, judge: { baseUrl } },
    );
    expect(located.get(rule.id)?.locations.map((l) => [l.line, l.quote])).toEqual([
      [117, "- The first step reads. - The second step writes."],
    ]);

    // Only the group's paragraphs together break the rule, so the flag names the likeliest paragraph.
    paragraphs[58] = "The first step reads.";
    paragraphs[59] = "The second step writes.";
    const { located: likeliest } = await locateFindings(
      { filePath: "/x/plan.md", addedCode: paragraphs.join("\n\n"), changeKind: "write" },
      ruleSet,
      [finding(rule.id)],
      { timeoutMs: 5000, judge: { baseUrl } },
    );
    expect(likeliest.get(rule.id)?.locations.map((l) => [l.line, l.quote])).toEqual([[117, "The first step reads."]]);
  });

  test("a document in which no paragraph breaks the rule alone names its likeliest paragraph", async () => {
    const { located } = await locateFindings(
      { filePath: "/x/plan.md", addedCode: "Step 1 runs.\n\nThe second step writes.\n\nStep 3 runs.", changeKind: "write" },
      ruleSet,
      [finding(rule.id)],
      { timeoutMs: 5000, judge: { baseUrl } },
    );
    expect(located.get(rule.id)?.locations.map((l) => [l.line, l.quote])).toEqual([[3, "The second step writes."]]);
  });

  test("a location's key hashes its whole paragraph, past its shortened quote", async () => {
    const opening = `Step one runs, and the queue keeps it ${"while the worker waits ".repeat(5)}`;
    const locate = (ending: string) =>
      locateFindings(
        { filePath: "/x/plan.md", addedCode: `# Plan\n\n${opening}${ending}`, changeKind: "write" },
        ruleSet,
        [finding(rule.id)],
        {
          timeoutMs: 5000,
          judge: { baseUrl },
        },
      );
    const [week] = (await locate("for a week.")).located.get(rule.id)?.locations ?? [];
    const [day] = (await locate("for a day.")).located.get(rule.id)?.locations ?? [];
    expect(week?.quote).toHaveLength(120);
    expect(day?.quote).toBe(week?.quote);
    expect(day?.key).not.toBe(week?.key);
    expect((await locate("for a week.")).located.get(rule.id)?.locations[0]?.key).toBe(week?.key);
  });

  test("an edit or patch inside a paragraph keys its location to the file's whole paragraph, as a whole-file check does", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jev-locate-"));
    const file = join(dir, "plan.md");
    const fileText = "# Plan\n\nA reads.\nB waits, and the queue keeps it.\nC stops.\n";
    writeFileSync(file, fileText);
    const keyFor = async (addedCode: string, changeKind: "write" | "edit" | "patch") =>
      (
        await locateFindings({ filePath: file, addedCode, changeKind }, ruleSet, [finding(rule.id)], {
          timeoutMs: 5000,
          judge: { baseUrl },
        })
      ).located.get(rule.id)?.locations[0]?.key;
    const checked = await keyFor(fileText, "write");
    expect(checked).toBeDefined();
    expect(await keyFor("B waits, and the queue keeps it.", "edit")).toBe(checked);
    expect(await keyFor("waits, and the queue keeps it", "edit")).toBe(checked);
    expect(await keyFor("B waits, and the queue keeps it.\nC stops.", "patch")).toBe(checked);
  });

  test("a sentence's key changes when another sentence of its paragraph changes", async () => {
    const locate = (other: string) =>
      locateFindings(
        { filePath: "/x/plan.md", addedCode: `# Plan\n\nA reads, and the queue keeps it. ${other}`, changeKind: "write" },
        ruleSet,
        [finding(rule.id)],
        { timeoutMs: 5000, judge: { baseUrl } },
      );
    const [before] = (await locate("B waits.")).located.get(rule.id)?.locations ?? [];
    const [after] = (await locate("B retries.")).located.get(rule.id)?.locations ?? [];
    expect(after?.quote).toBe("A reads, and the queue keeps it.");
    expect(after?.quote).toBe(before?.quote);
    expect(after?.key).not.toBe(before?.key);
  });

  test("marks a finding's locations partial when the cap cuts them", async () => {
    const paragraphs = (breaking: number) =>
      Array.from({ length: 6 }, (_, index) =>
        index < breaking ? `Step ${index} runs, and the queue keeps it.` : `Step ${index} runs.`,
      ).join("\n\n");
    const locate = (breaking: number) =>
      locateFindings({ filePath: "/x/plan.md", addedCode: paragraphs(breaking), changeKind: "write" }, ruleSet, [finding(rule.id)], {
        timeoutMs: 5000,
        judge: { baseUrl },
      });
    expect((await locate(3)).located.get(rule.id)?.partial).toBe(false);
    const cut = (await locate(4)).located.get(rule.id);
    expect(cut?.locations).toHaveLength(3);
    expect(cut?.partial).toBe(true);
  });

  test("marks a finding's locations partial when a paragraph's ask fails", async () => {
    const { located } = await locateFindings(
      { filePath: "/x/plan.md", addedCode: "A runs, and the queue keeps it.\n\nB runs unanswered.", changeKind: "write" },
      ruleSet,
      [finding(rule.id)],
      { timeoutMs: 5000, judge: { baseUrl } },
    );
    expect(located.get(rule.id)?.locations.map((l) => [l.line, l.quote])).toEqual([[1, "A runs, and the queue keeps it."]]);
    expect(located.get(rule.id)?.partial).toBe(true);
  });

  test("several flagged rules on a long document still reach each paragraph's last sentence", async () => {
    const paragraphs = Array.from({ length: 60 }, (_, index) => `Step ${index} runs, then stops.`);
    const breaking = "A reads. B checks. C waits. D retries. E runs, and the queue keeps it.";
    for (const index of [10, 30, 50]) paragraphs[index] = breaking;
    const other = { ...rule, id: "md-other" };
    const twoRules: RuleSet = { ...ruleSet, rules: [rule, other] };
    const { located } = await locateFindings(
      { filePath: "/x/plan.md", addedCode: paragraphs.join("\n\n"), changeKind: "write" },
      twoRules,
      [finding(rule.id), finding(other.id)],
      { timeoutMs: 5000, judge: { baseUrl } },
    );
    const expected = [21, 61, 101].map((line) => [line, "E runs, and the queue keeps it."]);
    expect(located.get(rule.id)?.locations.map((l) => [l.line, l.quote])).toEqual(expected);
    expect(located.get(other.id)?.locations.map((l) => [l.line, l.quote])).toEqual(expected);
  });

  test("a group with two breaking paragraphs locates the breaking sentence of each", async () => {
    const paragraphs = Array.from({ length: 60 }, (_, index) => `Step ${index} runs, then stops.`);
    // Groups hold three paragraphs, so paragraphs 57 to 59 form the last group.
    paragraphs[57] = "A reads. B runs, and the queue keeps it.";
    paragraphs[59] = "C waits. D fails, and the table keeps it.";
    const { located } = await locateFindings(
      { filePath: "/x/plan.md", addedCode: paragraphs.join("\n\n"), changeKind: "write" },
      ruleSet,
      [finding(rule.id)],
      { timeoutMs: 5000, judge: { baseUrl } },
    );
    expect(located.get(rule.id)?.locations.map((l) => [l.line, l.quote])).toEqual([
      [115, "B runs, and the queue keeps it."],
      [119, "D fails, and the table keeps it."],
    ]);
  });

  test("an edit whose lines the file holds apart still gets each sentence's line", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jev-locate-"));
    const file = join(dir, "plan.md");
    writeFileSync(file, "# Plan\n\nThe job retries.\nOld line.\nThen it fails, and the queue keeps it.\n\nNew paragraph.\n");
    const added = "The job retries.\nThen it fails, and the queue keeps it.\n\nNew paragraph.";
    const { located } = await locateFindings({ filePath: file, addedCode: added, changeKind: "patch" }, ruleSet, [finding(rule.id)], {
      timeoutMs: 5000,
      judge: { baseUrl },
    });
    expect(located.get(rule.id)?.locations.map((l) => [l.line, l.quote])).toEqual([[5, "Then it fails, and the queue keeps it."]]);
  });

  test("a sentence that repeats an earlier line's opening words gets its own line", async () => {
    const paragraph = "The worker reads the queue and the table rows.\nThe worker reads the queue, and the job keeps it.";
    const { located } = await locateFindings(
      { filePath: "/x/plan.md", addedCode: `# Plan\n\n${paragraph}`, changeKind: "write" },
      ruleSet,
      [finding(rule.id)],
      { timeoutMs: 5000, judge: { baseUrl } },
    );
    expect(located.get(rule.id)?.locations.map((l) => l.line)).toEqual([4]);
  });

  test("asks only flagged rules, only about paragraphs and sentences that the rule's gate matches", async () => {
    asked.length = 0;
    const { located } = await locateFindings(
      { filePath: "/x/plan.md", addedCode: doc, changeKind: "write" },
      ruleSet,
      [finding(gated.id)],
      {
        timeoutMs: 5000,
        judge: { baseUrl },
      },
    );
    expect(asked).toEqual([
      "The job retries.\nIt waits a minute.\nThen it fails, and the queue keeps it.",
      "Then it fails, and the queue keeps it.",
    ]);
    expect(located.get(gated.id)?.locations.map((l) => l.line)).toEqual([9]);
  });

  test("quotes a one-sentence paragraph without asking Jev", async () => {
    asked.length = 0;
    const { located } = await locateFindings(
      { filePath: "/x/plan.md", addedCode: "One, and the other.", changeKind: "write" },
      ruleSet,
      [finding(rule.id)],
      {
        timeoutMs: 5000,
        judge: { baseUrl },
      },
    );
    expect(located.get(rule.id)?.locations.map((l) => [l.line, l.quote])).toEqual([[1, "One, and the other."]]);
    expect(asked).toEqual([]);
  });

  const typescript: RuleSet = { language: "typescript", extensions: [".ts"], rules: [{ ...rule, id: "ts-compound" }] };
  const code = ["const first = 1;", "", "function run() {", "  // first. second.", "  return 2;", "}", "", "const last = 3;"].join("\n");

  test("a TypeScript write quotes the paragraph that breaks the rule, without asking about sentences", async () => {
    asked.length = 0;
    const { located, unconfirmed } = await locateFindings(
      { filePath: "/x/a.ts", addedCode: code, changeKind: "write" },
      typescript,
      [finding("ts-compound")],
      { timeoutMs: 5000, judge: { baseUrl } },
    );
    expect(located.get("ts-compound")?.locations.map((l) => [l.line, l.quote])).toEqual([
      [3, "function run() { // first. second. return 2; }"],
    ]);
    expect(unconfirmed.size).toBe(0);
    expect(asked).toEqual(["const first = 1;", "function run() {\n  // first. second.\n  return 2;\n}", "const last = 3;"]);
  });

  test("a TypeScript edit finds its paragraph's line in the file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jev-locate-"));
    const file = join(dir, "a.ts");
    writeFileSync(file, `import { x } from "./x";\n\n${code}\n`);
    const { located } = await locateFindings(
      { filePath: file, addedCode: code, changeKind: "edit" },
      typescript,
      [finding("ts-compound")],
      {
        timeoutMs: 5000,
        judge: { baseUrl },
      },
    );
    expect(located.get("ts-compound")?.locations.map((l) => l.line)).toEqual([5]);
  });

  test("a TypeScript rule that no paragraph confirms names its likeliest paragraph and stays confirmed", async () => {
    const { located, unconfirmed } = await locateFindings(
      { filePath: "/x/a.ts", addedCode: "const first = 1;\n\nconst second = 2;\n\nconst third = 3;", changeKind: "write" },
      typescript,
      [finding("ts-compound")],
      { timeoutMs: 5000, judge: { baseUrl } },
    );
    expect(located.get("ts-compound")?.locations.map((l) => [l.line, l.quote])).toEqual([[1, "const first = 1;"]]);
    expect(unconfirmed.size).toBe(0);
  });

  test("skips a re-check and a short deadline", async () => {
    asked.length = 0;
    const findings = [finding(rule.id)];
    const runs = [
      locateFindings({ filePath: "/x/plan.md", addedCode: doc, changeKind: "recheck" }, ruleSet, findings, {
        timeoutMs: 5000,
        judge: { baseUrl },
      }),
      locateFindings({ filePath: "/x/a.ts", addedCode: code, changeKind: "recheck" }, typescript, [finding("ts-compound")], {
        timeoutMs: 5000,
        judge: { baseUrl },
      }),
      locateFindings({ filePath: "/x/plan.md", addedCode: doc, changeKind: "write" }, ruleSet, findings, {
        timeoutMs: 100,
        judge: { baseUrl },
      }),
    ];
    for (const { located, unconfirmed } of await Promise.all(runs)) {
      expect(located.size).toBe(0);
      expect(unconfirmed.size).toBe(0);
    }
    expect(asked).toEqual([]);
  });

  test("a server error leaves the finding without locations", async () => {
    const { located } = await locateFindings({ filePath: "/x/plan.md", addedCode: doc, changeKind: "write" }, ruleSet, [finding(rule.id)], {
      timeoutMs: 5000,
      judge: { baseUrl: "http://127.0.0.1:1" },
    });
    expect(located.size).toBe(0);
  });
});

describe("lintChange", () => {
  const repo = mkdtempSync(join(tmpdir(), "jev-lint-demote-"));
  mkdirSync(join(repo, ".jev-lint"));
  // `md-spanning`'s gate matches the whole text below but no single paragraph of it.
  const spanning = { ...rule, id: "md-spanning", when: ["reads\\.\\s+The second"] };
  writeFileSync(
    join(repo, ".jev-lint/markdown.rules.json"),
    JSON.stringify({ language: "markdown", extensions: [".md"], rules: [rule, spanning] }),
  );
  const tiers = async (addedCode: string) => {
    const result = await lintChange(
      { filePath: join(repo, "plan.md"), addedCode, changeKind: "write" },
      { packs: ["repo"], baseUrl, timeoutMs: 5000 },
    );
    return Object.fromEntries((result?.findings ?? []).map((f) => [f.ruleId, f.tier]));
  };

  test("a change that names the text it replaced is judged on its new sentences only", async () => {
    const before = "The owner decided, and the standard records it. Each step runs once.";
    const after = "The owner decided, and the standard records it. Each step runs twice.";
    const judge = async (removedCode?: string) => {
      asked.length = 0;
      const result = await lintChange(
        { filePath: join(repo, "plan.md"), addedCode: after, changeKind: "patch", ...(removedCode === undefined ? {} : { removedCode }) },
        { packs: ["repo"], baseUrl, timeoutMs: 5000 },
      );
      return { flagged: (result?.findings ?? []).map((f) => f.ruleId), asked: [...asked] };
    };
    expect((await judge()).flagged).toEqual(["md-compound"]);
    expect(await judge(before)).toEqual({ flagged: [], asked: ["Each step runs twice."] });
    expect(
      await lintChange({ filePath: join(repo, "plan.md"), addedCode: before, changeKind: "patch", removedCode: before }),
    ).toBeUndefined();
  });

  test("a high flag that no paragraph or sentence confirms comes out medium", async () => {
    expect(await tiers("The first step reads.\n\nThe second step writes.")).toEqual({ "md-compound": "medium", "md-spanning": "medium" });
  });

  test("a high flag stays high when a paragraph confirms it, or when a paragraph or sentence ask to locate it fails", async () => {
    expect(await tiers("Step one runs, and the queue keeps it.\n\nStep two runs.")).toEqual({ "md-compound": "high" });
    // Only md-compound is asked about the failed paragraph: md-spanning's gate skips every paragraph.
    expect(await tiers("The first step reads.\n\nThe second step writes.\n\nUnanswered step waits.")).toEqual({
      "md-compound": "high",
      "md-spanning": "medium",
    });
    // A sentence of the likeliest paragraph fails.
    expect(await tiers("The first step reads. Unanswered sentence waits.\n\nThe second step writes.")).toEqual({ "md-compound": "high" });
  });
});

describe("formatFeedback", () => {
  test("lists a finding's paragraphs under it", () => {
    const feedback = formatFeedback([
      {
        filePath: "plan.md",
        changeKind: "write",
        language: "markdown",
        probabilities: {},
        findings: [
          {
            ...finding(rule.id),
            located: {
              locations: [
                { line: 3, quote: "The owner decided, and the standard records it.", key: "k1", probability: 0.95 },
                { quote: "No line.", key: "k2", probability: 0.9 },
              ],
              partial: false,
            },
          },
        ],
        latencyMs: 0,
        inputTokens: 0,
        model: "fake",
        asked: 1,
        gatedOut: 0,
        ruleRevision: "r1",
        evaluatedRules: [],
      },
    ]);
    expect(feedback).toContain(
      '  - md-compound (p=0.90): Split the sentence.\n    Where:\n      line 3: "The owner decided, and the standard records it."\n      "No line."',
    );
  });
});
