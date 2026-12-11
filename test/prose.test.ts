import { describe, expect, test } from "bun:test";
import { addedCodeForJev } from "../src/prose";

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
