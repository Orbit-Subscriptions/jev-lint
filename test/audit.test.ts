import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CheckRecord, toRecords } from "../src/findingsLog";
import { formatFeedback, lintChange } from "../src/lint";
import { unresolved } from "../src/recheck";

// A fake Jev server that answers 0.9 for every rule, and leaves out the rule `unanswered`.
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const body = (await req.json()) as { questions: Record<string, unknown> };
    const ids = Object.keys(body.questions).filter((id) => id !== "unanswered");
    const answers = Object.fromEntries(ids.map((id) => [id, { type: "noul", noul: 0.9 }]));
    return Response.json({ model: "fake", answers, usage: { input_tokens: 1, output_tokens: 0 } });
  },
});
afterAll(() => server.stop(true));
const baseUrl = `http://127.0.0.1:${server.port}`;

const repo = mkdtempSync(join(tmpdir(), "jev-lint-audit-"));
mkdirSync(join(repo, ".jev-lint"));
const ruleOf = (id: string, extra: object = {}) => ({
  id,
  question: `Does the code break ${id}?`,
  true: "t",
  false: "f",
  fix: `Fix ${id}.`,
  ...extra,
});
writeFileSync(
  join(repo, ".jev-lint/typescript.rules.json"),
  JSON.stringify({
    language: "typescript",
    extensions: [".ts"],
    rules: [ruleOf("shown"), ruleOf("audited", { reportOnly: true }), ruleOf("unanswered"), ruleOf("gated", { when: ["never-matches"] })],
  }),
);
const change = { filePath: join(repo, "a.ts"), addedCode: "const x = 1;\n", changeKind: "edit" as const };
const check = () => lintChange(change, { packs: ["repo"], baseUrl, timeoutMs: 5000 });

describe("audit", () => {
  test("a report-only rule's finding is marked, and the result names the rule revision and evaluated rules", async () => {
    const result = await check();
    expect(result?.findings.map((f) => [f.ruleId, f.reportOnly ?? false])).toEqual([
      ["shown", false],
      ["audited", true],
    ]);
    expect(result?.ruleRevision).toMatch(/^[0-9a-f]{64}$/);
    expect(result?.evaluatedRules).toEqual(["shown", "audited"]);
    expect((await check())?.ruleRevision).toBe(result?.ruleRevision);
  });

  test("the feedback leaves out report-only findings, and the findings log keeps them", async () => {
    const result = await check();
    if (!result) throw new Error("no result");
    const feedback = formatFeedback([result]);
    expect(feedback).toContain("shown (p=0.90)");
    expect(feedback).not.toContain("audited");
    expect(formatFeedback([{ ...result, findings: result.findings.filter((f) => f.reportOnly) }])).toBe("");

    const [record] = toRecords([result], [change], { session_id: "s1", cwd: repo });
    expect(record.flagged.map((f) => [f.rule, f.reportOnly ?? false])).toEqual([
      ["shown", false],
      ["audited", true],
    ]);
    expect(record.ruleRevision).toBe(result.ruleRevision);
    expect(record.evaluatedRules).toEqual(["shown", "audited"]);
  });

  test("the end-of-turn re-check does not ask a report-only rule again", () => {
    const record: CheckRecord = {
      ts: "2026-09-27T12:00:00.000Z",
      session: "s1",
      repo: "/r",
      file: "a.ts",
      tool: "Edit",
      changeKind: "edit",
      model: "m",
      flagged: [
        { rule: "shown", p: 0.9, tier: "high" },
        { rule: "audited", p: 0.9, tier: "high", reportOnly: true },
      ],
    };
    const now = Date.parse("2026-09-27T13:00:00.000Z");
    expect(unresolved([record], { session_id: "s1" }, now).map((r) => r.rules)).toEqual([["shown"]]);
    const onlyAudited = { ...record, flagged: [record.flagged[1]] };
    expect(unresolved([onlyAudited], { session_id: "s1" }, now)).toEqual([]);
  });
});
