/**
 * Pi's edit contract (1.3/1.4): one or more exact replacements, each matched
 * against the original file (not incrementally), each unique, none
 * overlapping. Line endings are matched in LF space; text no edit touches keeps
 * its own, new text takes those of the lines it replaces, and a BOM is kept. With `fuzzy`, an oldText that matches nowhere exactly may match one
 * line window after Pi's normalization (NFKC, trailing whitespace, smart
 * quotes, Unicode dashes and spaces); anything ambiguous still fails.
 * Messages follow Pi's wording, which the models were trained on.
 */
export interface TextEdit {
  oldText: string;
  newText: string;
}

export interface AppliedEdits {
  text: string;
  replaced: number;
  fuzzy: number;
}

function normalizeLine(line: string): string {
  return line.normalize("NFKC")
    .trimEnd()
    .replace(/[‘’‚‛]/gu, "'")
    .replace(/[“”„‟]/gu, '"')
    .replace(/[‐‑‒–—―−]/gu, "-")
    .replace(/[  -   　]/gu, " ");
}

function occurrences(content: string, needle: string): number[] {
  const found: number[] = [];
  for (let at = content.indexOf(needle); at !== -1; at = content.indexOf(needle, at + needle.length)) found.push(at);
  return found;
}

/** One line window of `content` equal to `oldText` after normalization: [start, end) and whether a newline was consumed. */
function fuzzyWindow(content: string, oldText: string): { start: number; end: number; count: number } {
  const wanted = oldText.split("\n");
  if (wanted.length > 1 && wanted.at(-1) === "") wanted.pop();
  const target = wanted.map(normalizeLine);
  const starts = [0];
  for (let at = content.indexOf("\n"); at !== -1; at = content.indexOf("\n", at + 1)) starts.push(at + 1);
  const lines = starts.map((start, index) => content.slice(start, index + 1 < starts.length ? starts[index + 1]! - 1 : content.length));
  const normalized = lines.map(normalizeLine);
  let match = -1;
  let count = 0;
  for (let first = 0; first + target.length <= lines.length; first++) {
    let equal = true;
    for (let offset = 0; offset < target.length && equal; offset++) equal = normalized[first + offset] === target[offset];
    if (equal) {
      count++;
      if (match === -1) match = first;
    }
  }
  if (count !== 1) return { start: -1, end: -1, count };
  const last = match + target.length - 1;
  return { start: starts[match]!, end: starts[last]! + lines[last]!.length, count };
}

/** Offsets of `body` (as it is on disk) for offsets of its LF form: each CRLF before an offset is one character more. */
function diskOffsets(body: string): (offset: number) => number {
  const breaks: number[] = []; // where the LF form has a line break that is CRLF on disk
  for (let at = body.indexOf("\r\n"); at !== -1; at = body.indexOf("\r\n", at + 2)) breaks.push(at - breaks.length);
  return (offset) => {
    let low = 0;
    let high = breaks.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (breaks[middle]! < offset) low = middle + 1;
      else high = middle;
    }
    return offset + low;
  };
}

/** Past this many line pairs, what an edit changes between its first and last changed line is not matched line by line. */
const MATCH_MAX = 1_000_000;

const endingOf = (line: string | undefined): string | undefined => /\r?\n$/u.exec(line ?? "")?.[0];

/**
 * A replacement with the file's line endings, `old` being the replaced text as the file has it: a line the edit leaves as
 * it is keeps its own, one that takes a line's place takes that line's, any other the ending before it (`ending` at first).
 */
function withEndings(old: string, replacement: string, ending: string): string {
  if (ending === "\n" && !old.includes("\r\n")) return replacement;
  if (ending === "\r\n" && !/(?<!\r)\n/u.test(old)) return replacement.replace(/\n/gu, "\r\n");
  const allBefore = old.split(/(?<=\n)/u);
  const allText = allBefore.map((line) => line.replace(/\r\n$/u, "\n"));
  const allAfter = replacement.split(/(?<=\n)/u);
  // The lines both ends share need no matching: a small change in a long quote stays small.
  const shorter = Math.min(allText.length, allAfter.length);
  let head = 0;
  while (head < shorter && allText[head] === allAfter[head]) head++;
  let tail = 0;
  while (tail < shorter - head && allText[allText.length - 1 - tail] === allAfter[allAfter.length - 1 - tail]) tail++;
  const before = allBefore.slice(head, allBefore.length - tail);
  const text = allText.slice(head, allText.length - tail);
  const after = allAfter.slice(head, allAfter.length - tail);
  const rows = text.length;
  const columns = after.length;
  // common[row][column]: how many lines the two texts still share, in order, from there on.
  const common = rows * columns > MATCH_MAX ? undefined : Array.from({ length: rows + 1 }, () => new Uint32Array(columns + 1));
  if (common !== undefined) {
    for (let row = rows - 1; row >= 0; row--) {
      for (let column = columns - 1; column >= 0; column--) {
        common[row]![column] = text[row] === after[column] ? common[row + 1]![column + 1]! + 1 : Math.max(common[row + 1]![column]!, common[row]![column + 1]!);
      }
    }
  }
  let out = allBefore.slice(0, head).join("");
  let last = endingOf(allBefore[head - 1]) ?? ending;
  let row = 0;
  for (let column = 0; column < columns; column++) {
    const line = after[column]!;
    const left = common?.[row]?.[column] ?? 0;
    // A line the edit keeps: the old ones before it that it drops are passed over.
    if (left > 0 && (common![row]![column + 1]! < left)) while (text[row] !== line) row++;
    const kept = row < rows && text[row] === line;
    // Else it takes the place of the next old line, unless the edit keeps that one further on.
    const replaces = !kept && row < rows && (common?.[row + 1]![column + 1] ?? 0) >= left;
    if (kept || replaces) last = endingOf(before[row++]) ?? last;
    out += line.replace(/\n$/u, last);
  }
  return out + allBefore.slice(allBefore.length - tail).join("");
}

/** The line ending at a place in the file: the replaced text's first, else the nearest one before it, else the file's first. */
function endingAt(body: string, start: number, end: number): "\r\n" | "\n" {
  let at = body.slice(start, end).indexOf("\n");
  at = at === -1 ? (start === 0 ? -1 : body.lastIndexOf("\n", start - 1)) : start + at;
  if (at === -1) at = body.indexOf("\n");
  return at > 0 && body[at - 1] === "\r" ? "\r\n" : "\n";
}

const label = (index: number, total: number, single: string) => (total === 1 ? single : `edits[${index}]`);

export function applyEdits(original: string, edits: readonly TextEdit[], path: string, options: { fuzzy?: boolean } = {}): AppliedEdits {
  if (edits.length === 0) throw new Error("Edit tool input is invalid. edits must contain at least one replacement.");
  const bom = original.startsWith("﻿") ? "﻿" : "";
  const body = original.slice(bom.length);
  const content = body.replace(/\r\n/gu, "\n");
  const spans: { start: number; end: number; replacement: string; index: number }[] = [];
  let fuzzy = 0;
  edits.forEach((edit, index) => {
    if (typeof edit?.oldText !== "string" || typeof edit.newText !== "string") {
      throw new Error(`${label(index, edits.length, "oldText")} and newText must be strings.`);
    }
    const oldText = edit.oldText.replace(/\r\n/gu, "\n");
    const newText = edit.newText.replace(/\r\n/gu, "\n");
    if (oldText === "") {
      throw new Error(edits.length === 1 ? `oldText must not be empty in ${path}.` : `edits[${index}].oldText must not be empty in ${path}.`);
    }
    const found = occurrences(content, oldText);
    if (found.length > 1) {
      throw new Error(edits.length === 1
        ? `Found ${found.length} occurrences of the text in ${path}. The text must be unique. Please provide more context to make it unique.`
        : `Found ${found.length} occurrences of edits[${index}] in ${path}. Each oldText must be unique. Please provide more context to make it unique.`);
    }
    if (found.length === 1) {
      spans.push({ start: found[0]!, end: found[0]! + oldText.length, replacement: newText, index });
      return;
    }
    if (options.fuzzy === true) {
      const window = fuzzyWindow(content, oldText);
      if (window.count === 1) {
        // The window stops before its last line break: drop the one newText carries for it.
        const replacement = oldText.endsWith("\n") && newText.endsWith("\n") ? newText.slice(0, -1) : newText;
        spans.push({ start: window.start, end: window.end, replacement, index });
        fuzzy++;
        return;
      }
      if (window.count > 1) {
        throw new Error(`Found ${window.count} occurrences of ${label(index, edits.length, "the text")} in ${path}. Please provide more context to make it unique.`);
      }
    }
    throw new Error(edits.length === 1
      ? `Could not find the exact text in ${path}. The old text must match exactly including all whitespace and newlines.`
      : `Could not find edits[${index}] in ${path}. The oldText must match exactly including all whitespace and newlines.`);
  });
  spans.sort((left, right) => left.start - right.start);
  for (let index = 1; index < spans.length; index++) {
    const previous = spans[index - 1]!;
    const current = spans[index]!;
    if (current.start < previous.end) {
      throw new Error(`edits[${previous.index}] and edits[${current.index}] overlap in ${path}. Merge them into one edit or target disjoint regions.`);
    }
  }
  // Slices, never String.prototype.replace: newText may hold `$&` or `$1`.
  const onDisk = diskOffsets(body);
  let text = "";
  let cursor = 0;
  for (const span of spans) {
    const start = onDisk(span.start);
    const end = onDisk(span.end);
    text += body.slice(cursor, start) + withEndings(body.slice(start, end), span.replacement, endingAt(body, start, end));
    cursor = end;
  }
  text += body.slice(cursor);
  if (spans.every((span) => span.replacement === content.slice(span.start, span.end))) {
    throw new Error(edits.length === 1
      ? `No changes made to ${path}. The replacement produced identical content. This might indicate an issue with special characters or the text not existing as expected.`
      : `No changes made to ${path}. The replacements produced identical content.`);
  }
  return { text: bom + text, replaced: spans.length, fuzzy };
}
