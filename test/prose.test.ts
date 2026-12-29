import { describe, expect, test } from "bun:test";
import { addedCodeForJev, changedSentences } from "../src/prose";

const markdown = (text: string) => addedCodeForJev("markdown", text);

describe("addedCodeForJev: one Markdown prose sentence per line", () => {
  test("a paragraph's sentences each get their own line", () => {
    expect(markdown("The worker retries. It stops after three attempts. Then it fails the job.")).toBe(
      "The worker retries.\nIt stops after three attempts.\nThen it fails the job.",
    );
  });

  test("a list item's later sentences keep the item's indentation", () => {
    expect(markdown("- **Remote API objects.** The service reads them. It stores none.\n2. Run the check. Commit the folder.")).toBe(
      "- **Remote API objects.**\n  The service reads them.\n  It stores none.\n2. Run the check.\n   Commit the folder.",
    );
  });

  test("periods inside code spans and abbreviations do not end a sentence", () => {
    const line = "Call `db.query.shops.findFirst()` first, e.g. from a command. Then read `row.id`.";
    expect(markdown(line)).toBe("Call `db.query.shops.findFirst()` first, e.g. from a command.\nThen read `row.id`.");
  });

  test("a sentence that starts with an inline code span splits onto its own line", () => {
    const bullet = "- Run the verification command first. `cli check --write` prints the status.";
    expect(markdown(bullet)).toBe("- Run the verification command first.\n  `cli check --write` prints the status.");
  });

  test("code fences, tables, and headings stay as they are", () => {
    const text = ["## Retry. Policy", "```ts", "a(). b()", "```", "| One. Two | Three |"].join("\n");
    expect(markdown(text)).toBe(text);
  });

  test("a tilde fence stays as it is, even when it holds a backtick fence", () => {
    const text = ["~~~md", "// Start the job. Check its result.", "```", "Still code. Not prose.", "~~~", "Prose again. Split here."].join(
      "\n",
    );
    expect(markdown(text)).toBe(text.replace("Prose again. Split here.", "Prose again.\nSplit here."));
  });

  test("a fence line with an info string does not close a fence", () => {
    const text = ["~~~md", "~~~js", "Still code. Not prose.", "~~~", "Prose again. Split here."].join("\n");
    expect(markdown(text)).toBe(text.replace("Prose again. Split here.", "Prose again.\nSplit here."));
  });

  test("TypeScript stays as it is", () => {
    const code = "// One claim. Another claim.\nconst a = 1";
    expect(addedCodeForJev("typescript", code)).toBe(code);
  });
});

describe("changedSentences: the Markdown sentences that a change added", () => {
  test("an edit of one sentence on a one-line paragraph keeps only that sentence", () => {
    const before = "Run it once on each target. Read each target back. Before you time a verb that deletes, follow the rules.";
    const after = "Run it one time on each target. Read each target back. Before you time a verb that deletes, follow the rules.";
    expect(changedSentences(after, before)).toBe("Run it one time on each target.");
  });

  test("blank lines keep paragraphs apart, and an unchanged heading or list item is dropped", () => {
    const before = "# Plan\n\n- The worker retries.\n- It stops.";
    const after = "# Plan\n\n- The worker retries.\n- It stops after three attempts.\n\nA new paragraph.";
    expect(changedSentences(after, before)).toBe("\n- It stops after three attempts.\n\nA new paragraph.");
  });

  test("a sentence the change repeats is kept as often as the removed text lacks it", () => {
    expect(changedSentences("Run it. Run it.", "Run it.")).toBe("Run it.");
  });

  test("an edit beside an unchanged sentence starting with an inline code span drops the unchanged sentence", () => {
    const before = "- Run the check on one target. `cli run --flag` prints the summary.";
    const after = "- Run the check on each target. `cli run --flag` prints the summary.";
    expect(changedSentences(after, before)).toBe("- Run the check on each target.");
  });

  test("fenced code stays whole, even where the removed text holds its lines", () => {
    const fenced = "```sh\nbun test\n```";
    expect(changedSentences(`${fenced}\nNew sentence.`, "bun test")).toBe(`${fenced}\nNew sentence.`);
  });
});
