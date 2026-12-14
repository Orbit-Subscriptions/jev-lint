// Names the places behind a finding. A rule's answer covers all of `added_code`, so a finding on a
// long document or a long block of code does not say where the rule breaks. In one repository's
// findings log, agents left 70% of one-claim-per-sentence findings on documents in place, even where
// the excerpts held real violations. After a check flags rules, this asks the flagged rules again in
// up to three rounds:
// 1. Each paragraph on its own, or each group of neighboring paragraphs in a long text. A paragraph
//    of Markdown is a run of lines between blank lines, or a heading. A paragraph of code is a run of
//    lines between blank lines.
// 2. For a long text, each paragraph of a hit group. Each rule keeps its three most likely
//    paragraphs that reach its cutoff.
// 3. For Markdown only, each sentence of a hit paragraph. A location quotes the breaking sentence
//    when one sentence alone reaches the cutoff. Otherwise, it quotes the paragraph. A location in
//    code quotes the paragraph, from its first line.
// When no paragraph or group alone reaches a rule's cutoff in round 1 or 2, the rule keeps its most
// likely one, so every located finding names a place to look. When the added text is one paragraph,
// only round 3 runs. It fails open: an error or a short deadline returns fewer locations or none,
// and a failed or late ask in round 1 or 2 marks the rule's locations partial. A Markdown rule can be
// unconfirmed, as `LocateResult` defines, and lint.ts then shows its fix-tier finding as one to
// double-check. A code rule is never unconfirmed: a paragraph of code can lack the declarations
// that the rule's answer rests on, such as the union type that a branch must cover.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ChangedFile } from "./extract";
import { askNouls, type JudgeOptions } from "./jev";
import { buildQuestions, type Finding, gateRules, type Rule, type RuleSet, ruleApplies, type THRESHOLDS, tierFor } from "./lint";
import { addedCodeForJev } from "./prose";

export type Block = { line: number; text: string };
// `quote` shows at most QUOTE_CHARS of the sentence or paragraph. `key` is a SHA-256 hash of the
// file paragraph that holds it, with whitespace collapsed (`paragraphKey`), so a change to that
// paragraph's words changes the key, and an edit, a patch, and a whole-file check of the same
// paragraph give the same key.
export type Location = { line?: number; quote: string; key: string; probability: number };
// `partial`: `locations` can omit a place that reaches the rule's cutoff. More places reached it
// than MAX_LOCATIONS, or a round-1 or round-2 ask for the rule failed or ran out of time.
export type Located = { locations: Location[]; partial: boolean };
// `unconfirmed`: the IDs of the Markdown rules that meet five conditions. The locator ran its rounds. The
// rule's locations are not partial. MAX_SENTENCES cut none of its round-3 asks. Jev answered every
// ask for it in time. No paragraph or sentence alone reached its fix-tier cutoff. Such a rule can
// have no locations: no paragraph matched its gate. When `locateFindings` skips its rounds, as for
// a `recheck`, a time limit under MIN_LOCATE_MS, or text with no paragraph, the set is empty.
export type LocateResult = { located: Map<string, Located>; unconfirmed: Set<string> };

// Jev calls per round. When more than MAX_GROUPS paragraphs match a flagged rule's gate, round 1
// asks about groups of neighboring paragraphs.
const MAX_GROUPS = 24;
const MAX_SENTENCES = 36;
const MAX_PARALLEL = 12;
// Paragraphs shown per finding.
const MAX_LOCATIONS = 3;
// A round needs about one Jev call of time. When the check's time limit is below this, the locator
// runs no round. A round stops asking when less than half of this remains.
const MIN_LOCATE_MS = 1500;
const QUOTE_CHARS = 120;

const FENCE = /^\s*(`{3,}|~{3,})/;

// Splits Markdown into paragraphs: runs of lines between blank lines. A heading is a paragraph of
// its own. Fenced code is not prose, so it is skipped. `line` is 1-based within `text`.
export function markdownBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  let current: { line: number; lines: string[] } | undefined;
  let fence: string | undefined;
  const close = () => {
    if (current !== undefined) blocks.push({ line: current.line, text: current.lines.join("\n") });
    current = undefined;
  };
  text.split("\n").forEach((line, index) => {
    const marker = line.match(FENCE)?.[1];
    if (fence !== undefined) {
      if (marker !== undefined && marker[0] === fence[0] && marker.length >= fence.length && line.trim().slice(marker.length).trim() === "")
        fence = undefined;
      return;
    }
    if (marker !== undefined) {
      close();
      fence = marker;
      return;
    }
    if (line.trim() === "") {
      close();
      return;
    }
    if (line.trimStart().startsWith("#")) {
      close();
      blocks.push({ line: index + 1, text: line });
      return;
    }
    if (current !== undefined) current.lines.push(line);
    else current = { line: index + 1, lines: [line] };
  });
  close();
  return blocks;
}

// Splits code into paragraphs: runs of lines between blank lines. `line` is 1-based within `text`.
export function codeBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  let current: { line: number; lines: string[] } | undefined;
  text.split("\n").forEach((line, index) => {
    if (line.trim() === "") {
      if (current !== undefined) blocks.push({ line: current.line, text: current.lines.join("\n") });
      current = undefined;
    } else if (current !== undefined) current.lines.push(line);
    else current = { line: index + 1, lines: [line] };
  });
  if (current !== undefined) blocks.push({ line: current.line, text: current.lines.join("\n") });
  return blocks;
}

const blocksOf = (language: string, text: string) => (language === "markdown" ? markdownBlocks(text) : codeBlocks(text));

// The 1-based line where `text` starts in `fileText`, or undefined when the text is missing or
// appears more than once.
function uniqueLine(fileText: string | undefined, text: string) {
  if (fileText === undefined) return undefined;
  const at = fileText.indexOf(text);
  if (at < 0 || fileText.indexOf(text, at + 1) >= 0) return undefined;
  return fileText.slice(0, at).split("\n").length;
}

// The 1-based line of the file where `block` starts, or undefined when it cannot tell.
function fileLine(fileText: string | undefined, block: Block, change: ChangedFile) {
  if (change.changeKind === "write") return block.line; // the added code is the whole file
  // An edit's added code starts somewhere in the file, so find the paragraph's text there. A Bash
  // check can join lines from separate hunks, so the first line alone is the fallback.
  return uniqueLine(fileText, block.text) ?? uniqueLine(fileText, block.text.split("\n")[0]);
}

// Splits `blocks` into at most `max` runs of neighboring blocks, so that every block is asked.
function groupBlocks(blocks: readonly Block[], max: number) {
  const size = Math.ceil(blocks.length / max);
  const groups: Block[][] = [];
  for (let i = 0; i < blocks.length; i += size) groups.push(blocks.slice(i, i + size));
  return groups;
}

function quoteOf(text: string) {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > QUOTE_CHARS ? `${flat.slice(0, QUOTE_CHARS - 1)}…` : flat;
}

const flatten = (text: string) => text.replace(/\s+/g, " ").trim();

function keyOf(text: string) {
  return createHash("sha256").update(flatten(text)).digest("hex");
}

// The key of the file paragraph that holds `block`. An edit's or patch's added text can be part of
// a paragraph, and a whole-file check sees the whole paragraph, so both key the paragraph as the
// file holds it. When no one paragraph of the file holds the block's text, or its first line, the
// key hashes the block.
function paragraphKey(language: string, fileText: string | undefined, block: Block) {
  if (fileText === undefined) return keyOf(block.text);
  const paragraphs = blocksOf(language, fileText).map((paragraph) => flatten(paragraph.text));
  const holding = (text: string) => {
    const found = paragraphs.filter((paragraph) => paragraph.includes(text));
    return found.length === 1 ? found[0] : undefined;
  };
  const paragraph = holding(flatten(block.text)) ?? holding(flatten(block.text.split("\n")[0]));
  return keyOf(paragraph ?? block.text);
}

function readFile(path: string) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

type Ask = { text: string; rules: RuleSet };
type Answers = Record<string, { noul: number }>;

// Asks each item's rules about the item's text, MAX_PARALLEL at a time, until the deadline. A failed
// or skipped item's answers are undefined.
// `judge`: the judge settings of the check, so locating asks the same provider and model.
type Judge = Pick<JudgeOptions, "baseUrl" | "provider" | "model" | "postReview">;

async function askEach(asks: readonly Ask[], change: ChangedFile, deadline: number, judge: Judge) {
  const answers: (Answers | undefined)[] = asks.map(() => undefined);
  for (let i = 0; i < asks.length; i += MAX_PARALLEL) {
    const remaining = deadline - Date.now();
    if (remaining < MIN_LOCATE_MS / 2) break;
    const batch = asks.slice(i, i + MAX_PARALLEL);
    const settled = await Promise.allSettled(
      batch.map(({ text, rules }) =>
        askNouls(
          { language: rules.language, file_path: change.filePath, added_code: addedCodeForJev(rules.language, text) },
          buildQuestions(rules),
          { ...judge, timeoutMs: remaining },
        ),
      ),
    );
    settled.forEach((s, index) => {
      if (s.status === "fulfilled") answers[i + index] = s.value.answers;
    });
  }
  return answers;
}

// The prose sentences of a paragraph, each with its line offset inside the paragraph. The sentence
// split works line by line, so each sentence lies on one line of the paragraph.
function sentencesOf(block: Block) {
  const lines = block.text.split("\n");
  let offset = 0;
  return addedCodeForJev("markdown", block.text)
    .split("\n")
    .map((text) => text.trim())
    .filter((text) => text !== "")
    .map((text) => {
      const found = lines.findIndex((line, index) => index >= offset && line.includes(text));
      if (found >= 0) offset = found;
      return { offset, text };
    });
}

type Sentence = { offset: number; text: string };
type Hit = { group: Block[]; probability: number };

export async function locateFindings(
  change: ChangedFile,
  ruleSet: RuleSet,
  findings: readonly Finding[],
  opts: { timeoutMs: number; thresholds?: typeof THRESHOLDS; judge?: Judge; answeredBy?: string },
): Promise<LocateResult> {
  const located = new Map<string, Located>();
  const unconfirmed = new Set<string>();
  const partial = new Set<Rule>();
  // Rules for which a round-3 ask failed, ran late, or was cut by MAX_SENTENCES.
  const unsettled = new Set<Rule>();
  if (change.changeKind === "recheck" || findings.length === 0 || opts.timeoutMs < MIN_LOCATE_MS) return { located, unconfirmed };
  const markdown = ruleSet.language === "markdown";
  const blocks = blocksOf(ruleSet.language, change.addedCode);
  if (blocks.length === 0) return { located, unconfirmed };
  // With one paragraph, the check already judged that paragraph, so round 1 is skipped.
  const onlyParagraph = blocks.length === 1;
  const deadline = Date.now() + opts.timeoutMs;
  const flagged = { ...ruleSet, rules: ruleSet.rules.filter((r) => findings.some((f) => f.ruleId === r.id)) };
  const reaches = (rule: Rule, answers: Answers) =>
    tierFor(answers[rule.id]?.noul ?? 0, opts.thresholds, rule.thresholds, opts.answeredBy) !== undefined;
  const confirms = (rule: Rule, probability: number) => tierFor(probability, opts.thresholds, rule.thresholds, opts.answeredBy) === "high";
  // The most likely item that Jev answered for the rule, in document order on a tie, as a one-item list.
  const likeliest = <T extends { answers: Answers }>(rule: Rule, items: readonly T[]) => {
    const answered = items.filter(({ answers }) => answers[rule.id] !== undefined);
    const best = answered.reduce<T | undefined>(
      (top, item) => (top === undefined || item.answers[rule.id].noul > top.answers[rule.id].noul ? item : top),
      undefined,
    );
    return best === undefined ? [] : [best];
  };
  const textOf = (group: Block[]) => group.map((block) => block.text).join("\n\n");

  // Round 1: each paragraph on its own, or each group of neighboring paragraphs in a long document.
  // Each rule keeps its MAX_LOCATIONS most likely groups, in document order, or its likeliest group
  // when none reaches its cutoff.
  const eligible = onlyParagraph ? [] : blocks.filter((block) => gateRules(flagged, block.text).rules.length > 0);
  const groups = groupBlocks(eligible, MAX_GROUPS).map((group) => ({ group, rules: gateRules(flagged, textOf(group)) }));
  const groupAnswers = await askEach(
    groups.map((g) => ({ text: textOf(g.group), rules: g.rules })),
    change,
    deadline,
    opts.judge ?? {},
  );
  const hits = new Map<Rule, Hit[]>();
  if (onlyParagraph)
    for (const rule of flagged.rules) {
      const finding = findings.find((f) => f.ruleId === rule.id);
      if (finding !== undefined) hits.set(rule, [{ group: blocks, probability: finding.probability }]);
    }
  for (const rule of onlyParagraph ? [] : flagged.rules) {
    if (groups.some((g, index) => groupAnswers[index] === undefined && g.rules.rules.includes(rule))) partial.add(rule);
    const answered = groups.map((g, index) => ({ group: g.group, answers: groupAnswers[index] ?? {} }));
    const reaching = answered.filter(({ answers }) => reaches(rule, answers));
    if (reaching.length > MAX_LOCATIONS) partial.add(rule);
    const top = (reaching.length > 0 ? reaching : likeliest(rule, answered))
      .map(({ group, answers }) => ({ group, probability: answers[rule.id].noul }))
      .sort((a, b) => b.probability - a.probability)
      .slice(0, MAX_LOCATIONS)
      .sort((a, b) => a.group[0].line - b.group[0].line);
    if (top.length > 0) hits.set(rule, top);
  }

  // Round 2, for a long document only: each paragraph of a hit group, for the rule that hit it. Each
  // rule keeps its MAX_LOCATIONS most likely paragraphs that reach the cutoff, as round 1 does for a
  // shorter document. A rule for which no single paragraph reaches it keeps its likeliest paragraph.
  const groupHits = [...hits].flatMap(([rule, top]) => top.filter((hit) => hit.group.length > 1).map((hit) => ({ rule, hit })));
  const memberAsks = groupHits.flatMap(({ rule, hit }) =>
    hit.group.filter((block) => ruleApplies(rule, block.text)).map((block) => ({ rule, hit, block })),
  );
  const memberAnswers = await askEach(
    memberAsks.map((a) => ({ text: a.block.text, rules: { ...ruleSet, rules: [a.rule] } })),
    change,
    deadline,
    opts.judge ?? {},
  );
  const paragraphHits = new Map<Rule, { block: Block; probability: number }[]>();
  for (const [rule, top] of hits) {
    if (memberAsks.some((a, index) => memberAnswers[index] === undefined && a.rule === rule)) partial.add(rule);
    const members = memberAsks.map((a, index) => ({ ...a, answers: memberAnswers[index] ?? {} })).filter((a) => a.rule === rule);
    const candidates = top
      .flatMap((hit) => {
        if (hit.group.length === 1) return [{ block: hit.group[0], probability: hit.probability }];
        return members
          .filter((a) => a.hit === hit && reaches(rule, a.answers))
          .map((a) => ({ block: a.block, probability: a.answers[rule.id].noul }));
      })
      .concat(
        // No paragraph of a hit group reaches the cutoff alone.
        top.some((hit) => hit.group.length === 1) || members.some((a) => reaches(rule, a.answers))
          ? []
          : likeliest(rule, members).map((a) => ({ block: a.block, probability: a.answers[rule.id].noul })),
      );
    if (candidates.length > MAX_LOCATIONS) partial.add(rule);
    const narrowed = candidates
      .sort((a, b) => b.probability - a.probability)
      .slice(0, MAX_LOCATIONS)
      .sort((a, b) => a.block.line - b.block.line);
    if (narrowed.length > 0) paragraphHits.set(rule, narrowed);
  }

  // Round 3, for Markdown only: each sentence of a hit paragraph, for the rule that hit it. A paragraph of one sentence is
  // already that sentence. A rule that judges a whole list or section reaches its cutoff on no single
  // sentence, so its location stays the paragraph. The asks alternate between paragraphs, so the cap
  // cuts each paragraph's sentences evenly.
  const queues: { rule: Rule; block: Block; sentences: Sentence[] }[] = [];
  for (const [rule, top] of markdown ? paragraphHits : [])
    for (const { block } of top) {
      const sentences = sentencesOf(block);
      if (sentences.length > 1) queues.push({ rule, block, sentences: sentences.filter((sentence) => ruleApplies(rule, sentence.text)) });
    }
  const sentenceAsks: { rule: Rule; block: Block; sentence: Sentence }[] = [];
  for (let i = 0; sentenceAsks.length < MAX_SENTENCES && queues.some((q) => q.sentences.length > i); i++)
    for (const q of queues) if (q.sentences.length > i) sentenceAsks.push({ rule: q.rule, block: q.block, sentence: q.sentences[i] });
  const asked = sentenceAsks.slice(0, MAX_SENTENCES);
  const sentenceAnswers = await askEach(
    asked.map((a) => ({ text: a.sentence.text, rules: { ...ruleSet, rules: [a.rule] } })),
    change,
    deadline,
    opts.judge ?? {},
  );
  for (const q of queues) {
    const askedOfQueue = asked.filter((a) => a.rule === q.rule && a.block === q.block).length;
    if (askedOfQueue < q.sentences.length) unsettled.add(q.rule);
  }
  asked.forEach((a, index) => {
    if (sentenceAnswers[index] === undefined) unsettled.add(a.rule);
  });

  const fileText = change.changeKind === "write" ? change.addedCode : readFile(change.filePath);
  for (const rule of flagged.rules) {
    const top = paragraphHits.get(rule) ?? [];
    // The check judged an only paragraph already. Otherwise, a paragraph or sentence must reach the
    // fix-tier cutoff alone.
    const confirmed =
      onlyParagraph ||
      top.some(({ probability }) => confirms(rule, probability)) ||
      asked.some((a, index) => a.rule === rule && confirms(rule, sentenceAnswers[index]?.[rule.id]?.noul ?? 0));
    if (markdown && !confirmed && !partial.has(rule) && !unsettled.has(rule)) unconfirmed.add(rule.id);
    const locations = top.flatMap(({ block, probability }) => {
      const best = asked
        .map((a, index) => ({ ...a, answers: sentenceAnswers[index] ?? {} }))
        .filter((a) => a.rule === rule && a.block === block && reaches(rule, a.answers))
        .sort((a, b) => b.answers[rule.id].noul - a.answers[rule.id].noul)[0];
      if (best === undefined) {
        // The finding does not say where in the file an edit's one paragraph is, so quote it too.
        return [
          {
            line: fileLine(fileText, block, change),
            quote: quoteOf(block.text),
            key: paragraphKey(ruleSet.language, fileText, block),
            probability,
          },
        ];
      }
      const { offset, text } = best.sentence;
      // The offset holds only where the file has the whole paragraph. Otherwise, find the sentence.
      const paragraphLine = change.changeKind === "write" ? block.line : uniqueLine(fileText, block.text);
      const line = paragraphLine === undefined ? uniqueLine(fileText, text) : paragraphLine + offset;
      // The key covers the whole paragraph, so a change to another of its sentences changes it.
      return [{ line, quote: quoteOf(text), key: paragraphKey(ruleSet.language, fileText, block), probability }];
    });
    if (locations.length > 0) located.set(rule.id, { locations, partial: partial.has(rule) });
  }
  return { located, unconfirmed };
}
