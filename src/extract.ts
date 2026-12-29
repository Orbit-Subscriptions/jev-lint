// Turns a Claude Code / Codex PostToolUse hook event into the code the edit added.

import { unchangedFlagLines } from "./booleanTrapGate";

// `removedCode`: the text that the change replaced, when the change says. lint.ts judges only the
// Markdown sentences of `addedCode` that `removedCode` does not hold.
export type ChangedFile = {
  filePath: string;
  unchangedFlagLines?: number[];
  addedCode: string;
  removedCode?: string;
  changeKind: "write" | "edit" | "patch" | "recheck";
};

type HookEvent = {
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
};

export function extractChanges(event: HookEvent): ChangedFile[] {
  const input = event.tool_input ?? {};
  const filePath = typeof input.file_path === "string" ? input.file_path : "";

  switch (event.tool_name) {
    case "Write":
      return filePath && typeof input.content === "string" ? [{ filePath, addedCode: input.content, changeKind: "write" }] : [];
    case "Edit":
    case "MultiEdit": {
      const edits = event.tool_name === "Edit" ? [input] : Array.isArray(input.edits) ? input.edits : [];
      const parts: string[] = [];
      const replaced: string[] = [];
      const ignored: number[] = [];
      let start = 0;
      for (const edit of edits) {
        if (typeof edit?.new_string !== "string" || (!edit.new_string && event.tool_name === "MultiEdit")) continue;
        parts.push(edit.new_string);
        const lines = edit.new_string.split("\n");
        if (typeof edit.old_string === "string") {
          replaced.push(edit.old_string);
          ignored.push(...unchangedFlagLines(edit.old_string.split("\n"), lines).map((i) => start + i));
        }
        start += lines.length + 1;
      }
      return filePath && parts.length
        ? [
            {
              filePath,
              addedCode: parts.join("\n\n"),
              changeKind: "edit",
              ...(replaced.length ? { removedCode: replaced.join("\n\n") } : {}),
              ...(ignored.length ? { unchangedFlagLines: ignored } : {}),
            },
          ]
        : [];
    }
    case "apply_patch": {
      const patch = typeof input.command === "string" ? input.command : typeof input.patch === "string" ? input.patch : "";
      return parseApplyPatch(patch);
    }
    default:
      return [];
  }
}

// Codex apply_patch format: "*** Add File: p" / "*** Update File: p" sections whose
// Only additions enter model input. Removed lines can identify unchanged flag lists within a replacement block.
export function parseApplyPatch(patch: string): ChangedFile[] {
  const files: ChangedFile[] = [];
  let current: {
    filePath: string;
    addedBlocks: string[][];
    removedBlocks: string[][];
    added: string[];
    removedLines: string[];
    ignored: number[];
  } | null = null;

  const removed: string[] = [];
  let lineOffset = 0;
  const finishBlock = () => {
    if (current) {
      if (current.added.length) {
        if (removed.length) {
          for (const i of unchangedFlagLines(removed, current.added)) current.ignored.push(lineOffset + i);
        }
        current.addedBlocks.push(current.added);
        lineOffset += current.added.length + 1;
        current.added = [];
      }
      if (current.removedLines.length) {
        current.removedBlocks.push(current.removedLines);
        current.removedLines = [];
      }
    }
    removed.length = 0;
  };
  const flush = () => {
    finishBlock();
    if (current?.addedBlocks.length) {
      files.push({
        filePath: current.filePath,
        addedCode: current.addedBlocks.map((block) => block.join("\n")).join("\n\n"),
        changeKind: "patch",
        ...(current.removedBlocks.length ? { removedCode: current.removedBlocks.map((block) => block.join("\n")).join("\n\n") } : {}),
        ...(current.ignored.length ? { unchangedFlagLines: current.ignored } : {}),
      });
    }
    current = null;
    lineOffset = 0;
  };

  for (const line of patch.split(/\r?\n/)) {
    const header = line.match(/^\*\*\* (Add|Update|Delete) File: (.+)$/);
    if (header) {
      flush();
      if (header[1] !== "Delete")
        current = { filePath: header[2].trim(), addedBlocks: [], removedBlocks: [], added: [], removedLines: [], ignored: [] };
      continue;
    }
    if (!current) continue; // Begin/End Patch, Move to
    if (line.startsWith("+")) current.added.push(line.slice(1));
    else if (line.startsWith("-")) {
      current.removedLines.push(line.slice(1));
      if (line.includes("true") || line.includes("false")) removed.push(line.slice(1));
    } else finishBlock();
  }
  flush();
  return files;
}
