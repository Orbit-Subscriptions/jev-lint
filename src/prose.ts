// Shapes the added text that Jev reads. For Markdown, each prose sentence goes on its own line,
// so a sentence boundary is also a line boundary. In a benchmark of real review findings,
// this raised the precision of the one-claim-per-sentence rule from 74% to 81% at equal recall.
// Code fences, tables, headings, and inline code stay as they are. Gates and the findings log
// still read the original text.

// A sentence ends at `.`, `!`, or `?`, after any closing quotes, brackets, or emphasis. The next
// sentence starts with a capital letter, a digit, a code span, emphasis, a link, an opening quote,
// or an opening bracket.
const SENTENCE_BREAK = /(?<=[.!?]["')\]*_]*)\s+(?=[A-Z0-9\uE000*[("])/;
const LINE_PREFIX = /^(\s*(?:[-*+]|\d+\.)\s+|\s*>\s*|\s*)(.*)$/;
// Abbreviations whose period does not end a sentence.
const ABBREVIATION = /\b(e\.g|i\.e|etc|vs|approx)\./g;
const CODE_SPAN = /`[^`]*`/g;
const PLACEHOLDER = /\uE000(\d+)\uE000/g;
// A code fence opens with three or more backticks or tildes. A line closes the fence only when it
// holds the same character, at least as many times, and nothing else.
const FENCE = /^(`{3,}|~{3,})(.*)$/;

function splitLine(line: string): string[] {
  const [, prefix = "", body = ""] = line.match(LINE_PREFIX) ?? [];
  const spans: string[] = [];
  const masked = body
    .replace(CODE_SPAN, (span) => `\uE000${spans.push(span) - 1}\uE000`)
    .replace(ABBREVIATION, (abbreviation) => abbreviation.replaceAll(".", "\u0001"));
  const sentences = masked.split(SENTENCE_BREAK);
  if (sentences.length === 1) return [line];
  const restore = (text: string) => text.replace(PLACEHOLDER, (_, index: string) => spans[Number(index)]).replaceAll("\u0001", ".");
  // Later sentences of a list item keep the item's indentation, so they stay part of the item.
  const continuation = " ".repeat(prefix.length);
  return sentences.map((sentence, index) => (index === 0 ? prefix : continuation) + restore(sentence));
}

function splitMarkdownSentences(text: string): string {
  const lines: string[] = [];
  let fence: string | undefined;
  for (const line of text.split("\n")) {
    const trimmed = line.trimStart();
    const [, marker, rest = ""] = trimmed.match(FENCE) ?? [];
    if (fence && marker?.[0] === fence[0] && marker.length >= fence.length && !rest.trim()) {
      fence = undefined;
      lines.push(line);
    } else if (!fence && marker) {
      fence = marker;
      lines.push(line);
    } else if (fence || trimmed.startsWith("|") || trimmed.startsWith("#") || !trimmed) lines.push(line);
    else lines.push(...splitLine(line));
  }
  return lines.join("\n");
}

// The sentences of Markdown `addedCode` that `removedCode` does not hold, one per line, for a change
// that replaced `removedCode`. Markdown can hold a whole paragraph on one line, so an edit of one
// word adds the line's other sentences too. Each sentence or other line outside code fences that
// `removedCode` holds is dropped, as often as `removedCode` holds it. Blank lines and fenced code
// stay, so paragraphs and fences keep their shape.
export function changedSentences(addedCode: string, removedCode: string): string {
  const unchanged = new Map<string, number>();
  for (const line of proseLines(removedCode)) unchanged.set(line, (unchanged.get(line) ?? 0) + 1);
  const kept: string[] = [];
  let fence: string | undefined;
  for (const line of splitMarkdownSentences(addedCode).split("\n")) {
    const trimmed = line.trim();
    const [, marker, rest = ""] = trimmed.match(FENCE) ?? [];
    const prose = fence === undefined && marker === undefined && trimmed !== "";
    if (fence && marker?.[0] === fence[0] && marker.length >= fence.length && !rest.trim()) fence = undefined;
    else if (!fence && marker) fence = marker;
    const count = prose ? (unchanged.get(trimmed) ?? 0) : 0;
    if (count > 0) unchanged.set(trimmed, count - 1);
    else kept.push(line);
  }
  return kept.join("\n");
}

// The trimmed, non-blank lines of `text` outside code fences, after the sentence split.
function proseLines(text: string): string[] {
  const lines: string[] = [];
  let fence: string | undefined;
  for (const line of splitMarkdownSentences(text).split("\n")) {
    const trimmed = line.trim();
    const [, marker, rest = ""] = trimmed.match(FENCE) ?? [];
    if (fence && marker?.[0] === fence[0] && marker.length >= fence.length && !rest.trim()) fence = undefined;
    else if (!fence && marker) fence = marker;
    else if (!fence && trimmed !== "") lines.push(trimmed);
  }
  return lines;
}

// The text Jev reads as `added_code` for one rule set's language.
export function addedCodeForJev(language: string, addedCode: string): string {
  return language === "markdown" ? splitMarkdownSentences(addedCode) : addedCode;
}
