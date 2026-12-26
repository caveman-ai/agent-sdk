/**
 * What a command wrote and its caller has not seen yet, in arrival order. At most `max` bytes are held, the newest
 * ones: a server that logs for hours never goes silent, and a long build keeps the lines that say how it ended.
 */
import { StringDecoder } from "node:string_decoder";

/** Unseen output a command may hold in memory; past it the oldest bytes are counted, not kept. */
const CAPTURE_MAX_BYTES = 32 * 1024 * 1024;

/** Output gathered over several views, held to the same limit: the newest. */
export function newestText(text: string): string {
  return text.length <= CAPTURE_MAX_BYTES ? text : text.slice(-CAPTURE_MAX_BYTES);
}

/** What stands where a dropped chunk was, so its bytes are free at once. */
const DROPPED = Buffer.alloc(0);

export class CommandOutput {
  readonly #max: number;
  readonly #live = new StringDecoder("utf8");
  #chunks: Buffer[] = [];
  /** Chunks before this one were dropped (they leave the array in batches). */
  #first = 0;
  #held = 0;
  #dropped = false;
  #last: number | undefined;
  /** Every byte written so far. */
  totalBytes = 0;

  constructor(max: number = CAPTURE_MAX_BYTES) {
    this.#max = max;
  }

  /** Adds what the command wrote; returns it as text for a live view, a character split between two chunks whole. */
  push(chunk: Buffer): string {
    if (chunk.length === 0) return "";
    this.totalBytes += chunk.length;
    this.#last = chunk.at(-1);
    this.#chunks.push(chunk);
    this.#held += chunk.length;
    while (this.#held > this.#max) {
      this.#dropped = true;
      const oldest = this.#chunks[this.#first]!;
      const over = Math.min(this.#held - this.#max, oldest.length);
      if (over === oldest.length) this.#chunks[this.#first++] = DROPPED;
      else this.#chunks[this.#first] = oldest.subarray(over);
      this.#held -= over;
    }
    if (this.#first > 1024 && this.#first * 2 > this.#chunks.length) {
      this.#chunks = this.#chunks.slice(this.#first);
      this.#first = 0;
    }
    return this.#live.write(chunk);
  }

  /** Adds a line of the harness's own, on a line of its own. */
  note(line: string): string {
    return this.push(Buffer.from(`${this.#last === undefined || this.#last === 0x0a ? "" : "\n"}${line}\n`));
  }

  /** The output since the last take, and whether some of it was dropped. Until `finished`, a character still arriving waits for the next. */
  take(finished: boolean): { output: string; truncated: boolean } {
    const all = Buffer.concat(this.#chunks.slice(this.#first), this.#held);
    const truncated = this.#dropped;
    let start = 0;
    if (truncated) while (start < 3 && start < all.length && (all[start]! & 0xc0) === 0x80) start++; // the rest of a character whose start was dropped
    const end = finished ? all.length : utf8End(all);
    this.#chunks = end < all.length ? [all.subarray(end)] : [];
    this.#first = 0;
    this.#held = all.length - end;
    this.#dropped = false;
    return { output: all.subarray(start, end).toString("utf8"), truncated };
  }
}

/** The end of `buffer` that ends on a UTF-8 character boundary. */
function utf8End(buffer: Buffer): number {
  let end = buffer.length;
  let back = 0;
  while (back < 4 && end - back - 1 >= 0 && (buffer[end - back - 1]! & 0xc0) === 0x80) back++;
  const lead = end - back - 1;
  if (lead < 0) return end;
  const byte = buffer[lead]!;
  const need = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
  return back + 1 < need ? lead : end;
}
