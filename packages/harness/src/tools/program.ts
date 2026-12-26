/**
 * The program tool (compact surface; ARCHITECTURE.md 3.4): the model writes one JavaScript program that calls the
 * sandbox and the run's MCP tools as async functions, in the QuickJS isolate the exec surface uses (codemode.ts).
 * Only what the program prints, and its return value, reach the model; raw tool results stay in the program.
 *
 * Inside a program:
 * - `await bash({command, timeout_s})` -> `{output, exit_code}` (runs in the task sandbox until exit or timeout_s);
 * - `await read({path, offset, limit})` -> the text (lines offset.. offset+limit-1 when given);
 * - `await write({path, content})` -> `{bytes}`; `await edit({path, old_string, new_string})` -> `{replaced}`;
 * - `await tools.<server>__<tool>(args)` for each MCP tool (loadout.mcp.exposure "program"): the result parsed as JSON
 *   when it is JSON, else the text; an MCP error throws. `ALL_TOOLS` lists them with descriptions; `describe(name)`
 *   returns a tool's input schema;
 * - `print(...values)` adds output (objects as JSON).
 *
 * Budgets instead of small caps (the product's caveman_code stops at 8 calls a cell, which makes bulk work impossible):
 * at most `max_calls` tool calls a program, at most `concurrency` running at once (more wait their turn), and
 * `timeout_s` of its own time: the clock stands still while a call runs, since each call has its own limit (a command's
 * timeout, a server's, a person's answer to an approval); a program that runs out reports the output so far and why it stopped. Printed output past
 * `max_output_bytes` keeps its head and tail, and the whole output goes to a file named in the result. Every result
 * ends with one status line: tool calls made and wall time.
 */
import { Type } from "typebox";
import type { CodemodeJsonSchema, CodemodeOutputItem, CodemodeTool } from "@earendil-works/pi-codemode";
import type { ExecEnv } from "../env/types.ts";
import type { McpToolHandle } from "../mcp.ts";
import { scriptProblem, type SavedScript, type ScriptStore } from "../scripts.ts";
import { cutBytes } from "./cap.ts";
import { applyEdits } from "./edit-apply.ts";
import { editableText, withFiles } from "./file-edit.ts";
import { CellSandbox, quickjsModule } from "./exec/codemode.ts";
import type { AnyTool, ToolDetails } from "./compact.ts";
import { hookTools, type NestedHooks } from "./hooks.ts";

export interface ProgramLimits {
  timeout_s: number;
  max_calls: number;
  concurrency: number;
  max_output_bytes: number;
  bash_timeout_s: number;
  /** Saved scripts (src/scripts.ts): list them, save_script and run_script. Needs a store (--scripts-dir). */
  scripts: boolean;
  /** Fan-out: ask(prompt) makes one call to the run's own model and effort with nothing but the prompt (run.ts programAskOf). */
  ask: boolean;
  /** The output cap of one ask call (its reasoning included). */
  ask_max_tokens: number;
  /**
   * Whether the run has a sandbox for programs to touch: bash, read, write and edit exist only when it does. Off where
   * the env is the host itself (a pooled agent with no computer): a program then calls its tools and prints, and long
   * output is cut without a spill file.
   */
  sandbox: boolean;
}

/** Options passed to a program's `ask(prompt, opts)` callback. */
export interface ProgramAskOptions {
  json: boolean;
  maxTokens: number;
  signal: AbortSignal;
  model?: string;
  maxCostUsd?: number;
}

/** One side call of the program's ask(): the model's text answer (run.ts gives the run's model at the run's effort). */
export type ProgramAsk = (prompt: string, options: ProgramAskOptions) => Promise<string>;

/** Options passed to a program's `subagent(target, task, opts)` callback. */
export interface ProgramSubagentOptions {
  model?: string;
  maxCostUsd?: number;
  maxTurns?: number;
  json?: boolean;
  signal: AbortSignal;
}

/** Reduced result returned by a child subagent to the calling program. */
export interface ProgramSubagentResult {
  sessionId?: string;
  text: string;
  json?: unknown;
  status: "finished" | "stopped" | "error";
  stopReason?: string;
  costUsd?: number;
}

/** Spawns a named child subagent from inside a program (map/reduce over subagents in code). */
export type ProgramSubagent = (
  target: string,
  task: string,
  options: ProgramSubagentOptions,
) => Promise<ProgramSubagentResult>;

/** Optional host extensions exposed inside a program: named execution hands, subagent spawning, and explicit ask opt-in. */
export interface ProgramExtras {
  hands?: Readonly<Record<string, ExecEnv>>;
  subagent?: ProgramSubagent;
  enableAsk?: boolean;
}

/** The system prompt of an ask() call: one question, answered from the prompt alone. */
export const ASK_SYSTEM = (json: boolean) => [
  "You answer one question from the text you are given, and nothing else: no tools, no follow-up questions.",
  "Read all of it carefully; the answer feeds a program, so be exact and brief.",
  json ? "Reply with one JSON value only, no prose and no code fence." : "Reply with the answer only.",
].join(" ");

export const DEFAULT_PROGRAM_LIMITS: Readonly<ProgramLimits> = Object.freeze({
  timeout_s: 300, max_calls: 2000, concurrency: 16, max_output_bytes: 30_000, bash_timeout_s: 120, scripts: false,
  ask: false, ask_max_tokens: 8_000, sandbox: true,
});

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A counting semaphore: at most `limit` holders; the rest wait in order and abort immediately if cancelled. */
class Gate {
  #free: number;
  readonly #queue: (() => void)[] = [];
  constructor(limit: number) {
    this.#free = limit;
  }
  async run<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error("aborted");
    }
    if (this.#free > 0) {
      this.#free--;
    } else {
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        const onAbort = () => {
          const index = this.#queue.indexOf(wake);
          if (index !== -1) this.#queue.splice(index, 1);
          reject(signal?.reason instanceof Error ? signal.reason : new Error("aborted"));
        };
        this.#queue.push(wake);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
    try {
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error("aborted");
      }
      return await work();
    } finally {
      const next = this.#queue.shift();
      if (next !== undefined) next();
      else this.#free++;
    }
  }
}

const show = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value, null, 1) ?? String(value));

const exactIntegers = (_key: string, value: unknown, context?: { source?: string }): unknown =>
  typeof value === "number" && !Number.isSafeInteger(value) && context?.source !== undefined && /^-?\d+$/u.test(context.source) ? context.source : value;

function parsed(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed === "" || !"[{\"0123456789-tfn".includes(trimmed[0]!)) return text;
  try {
    // An id past 2^53 would come back as another number: it stays the text it was.
    return /\d{16}/u.test(trimmed) ? JSON.parse(trimmed, exactIntegers as Parameters<typeof JSON.parse>[1]) : JSON.parse(trimmed);
  } catch {
    return text;
  }
}

const typeOf = (schema: unknown, depth = 0): string => {
  if (!isRecord(schema)) return "any";
  if (Array.isArray(schema.enum) && schema.enum.length > 0 && schema.enum.length <= 6) return schema.enum.map((value) => JSON.stringify(value)).join("|");
  const type = Array.isArray(schema.type) ? schema.type.find((item) => item !== "null") : schema.type;
  if (type === "array") return `${typeOf(schema.items, depth + 1)}[]`;
  if (type === "object" && depth < 1 && isRecord(schema.properties)) return `{${fields(schema, depth + 1)}}`;
  return typeof type === "string" ? type : "any";
};

const fields = (schema: Record<string, unknown>, depth: number): string => {
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  return Object.entries(isRecord(schema.properties) ? schema.properties : {})
    .map(([name, property]) => `${name}${required.has(name) ? "" : "?"}: ${typeOf(property, depth)}`).join(", ");
};

const firstSentence = (text: string): string => {
  const line = text.trim().split("\n")[0] ?? "";
  const end = line.search(/\.(\s|$)/u);
  const sentence = end === -1 ? line : line.slice(0, end + 1);
  return sentence.length > 110 ? `${sentence.slice(0, 107)}...` : sentence;
};

/** One line a tool: `name({arg: type, optional?: type}): first sentence of its description`. */
export const programSignature = (tool: McpToolHandle): string =>
  `${tool.qualified}({${fields(tool.inputSchema, 0)}})${tool.description.trim() === "" ? "" : `: ${firstSentence(tool.description)}`}`;

/** Signatures up to this many characters in all; the tools past them are listed by name only (describe() returns any schema). */
const SIGNATURE_BUDGET = 16_000;

/** The tools whose signatures fit the budget, in order, and the names of the rest. */
function signaturesWithin(mcp: readonly McpToolHandle[]): { listed: string[]; named: string[] } {
  const listed: string[] = [];
  const named: string[] = [];
  let used = 0;
  for (const tool of mcp) {
    const signature = programSignature(tool);
    if (used + signature.length + 1 > SIGNATURE_BUDGET) named.push(tool.qualified);
    else {
      listed.push(signature);
      used += signature.length + 1;
    }
  }
  return { listed, named };
}

/**
 * The tool's description: what a program can call. Connector tools are listed one signature a line (arguments, their
 * types, and the first sentence of the tool's description), so a program can be written without a describe() round
 * trip; past SIGNATURE_BUDGET the rest are listed by name.
 */
export function programDescription(
  mcp: readonly McpToolHandle[],
  limits: ProgramLimits,
  saved?: readonly SavedScript[],
  extras?: { hands?: readonly string[]; ask?: boolean; subagent?: boolean },
): string {
  const lines = [
    "Run a JavaScript program (async; top-level await) that calls tools as functions. Use it when a step needs several",
    "tool calls: independent calls in Promise.all, loops over items, filtering or counting results before you see them.",
    "Only what the program prints reaches you; raw tool results stay in the program. Use direct tools for single steps.",
    ...(limits.sandbox ? [
      "Functions: bash({command, timeout_s}) -> {output, exit_code}; read({path, offset, limit}) -> text;",
      "write({path, content}) -> {bytes}; edit({path, old_string, new_string}) -> {replaced}; print(...values).",
    ] : ["Functions: print(...values). There is no shell and no filesystem: a program reaches the world only through its tools."]),
  ];
  if (extras?.hands !== undefined && extras.hands.length > 0) {
    lines.push(
      `Named execution hands: ${extras.hands.map((name) => `hands.${name}`).join(", ")}.`,
      "Each hand exposes bash({command, timeout_s}), read({path, offset, limit}), write({path, content}), and edit({path, old_string, new_string}).",
    );
  }
  if (mcp.length > 0) {
    const { listed, named } = signaturesWithin(mcp);
    lines.push(
      "Connector tools: await tools.<name>(args) returns the result parsed as JSON (an MCP error throws); describe(name) returns",
      "a tool's full description and input schema.",
      ...listed,
      ...(named.length === 0 ? [] : [`${listed.length === 0 ? "By name" : "More, by name"} (describe one before you call it): ${named.join(", ")}.`]),
    );
  }
  if (limits.ask || extras?.ask === true) {
    lines.push(
      "ask(prompt, {json}) -> one call to the same model with nothing but the prompt (parsed JSON with json: true; optional model, maxCostUsd). For",
      "many long items to judge or extract from, map ask over them (Promise.all) so their text never enters this conversation;",
      "put everything the answer needs in the prompt, and print only the results.",
    );
  }
  if (extras?.subagent === true) {
    lines.push(
      "subagent(target, task, {model?, maxCostUsd?, maxTurns?, json?}) -> {sessionId?, text, json?, status, stopReason?, costUsd}.",
      "Use Promise.all over subagent(...) to delegate parallel tasks, reduce their outputs in code, and print only the summary.",
    );
  }
  if (saved !== undefined) {
    lines.push(
      "Saved scripts: run_script(name, params) runs one and returns what its code returns. When the user says a task recurs,",
      "save the program that did it: save_script({name, description, params: {name: meaning}, code}), where code is the",
      "body of an async function of `params` that uses these same functions; it checks its own results and prints a summary.",
      ...(saved.length === 0 ? ["(none saved yet)"] : saved.map((script) =>
        `${script.name}({${Object.keys(script.params).join(", ")}}): ${firstSentence(script.description)}${Object.keys(script.params).length === 0 ? "" : ` Params: ${Object.entries(script.params).map(([name, meaning]) => `${name}: ${meaning}`).join("; ")}.`}`)),
    );
  }
  lines.push(`Limits: ${limits.max_calls} tool calls, ${limits.concurrency} at once, ${limits.timeout_s} s per program (time in a call is not counted); long printed output is cut to its head and tail.`);
  return lines.join("\n");
}

/** A function body that does not compile, as the isolate reports it; undefined when it compiles. */
async function compileError(code: string): Promise<string | undefined> {
  const sandbox = new CellSandbox({ timeoutMs: 5_000, tools: [], globals: [] }, () => undefined);
  const result = await sandbox.execute(`return typeof (async (params) => {\n${code}\n});`, { store: {} });
  return result.ok ? undefined : result.error.message;
}

/** Saved scripts as functions in scope of every program: `run_script(name, params)`. */
function scriptPrelude(saved: readonly SavedScript[]): string {
  const entries = saved.map((script) => `${JSON.stringify(script.name)}: async (params) => {\n${script.code}\n}`);
  return `const __saved_scripts = {${entries.join(",\n")}};
const run_script = async (name, params = {}) => {
  const script = __saved_scripts[name];
  if (script === undefined) throw new Error(\`run_script: no saved script \${JSON.stringify(name)}; saved: \${Object.keys(__saved_scripts).join(", ") || "none"}\`);
  return await script(params ?? {});
};
`;
}

/** No program runs longer than this, its calls included. */
const MAX_WALL_MS = 6 * 3_600_000;

/** A program's own running time: it stands still while any of its calls runs, and `expire` is called when it is used up. */
class ProgramClock {
  #left: number;
  #since = 0;
  #calls = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  readonly #expire: () => void;
  #ended = false;
  expired = false;

  constructor(ms: number, expire: () => void) {
    this.#left = ms;
    this.#expire = expire;
    this.#run();
  }

  #run(): void {
    if (this.#ended) return; // a call that settles after its program must not start the clock again
    this.#since = performance.now();
    this.#timer = setTimeout(() => {
      this.expired = true;
      this.#expire();
    }, Math.max(0, this.#left));
  }

  #pause(): void {
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  end(): void {
    this.#ended = true;
    this.#pause();
  }

  /** The same functions, their calls outside the program's time. */
  outside(tools: CodemodeTool[]): CodemodeTool[] {
    return tools.map((tool) => ({
      ...tool,
      execute: async (raw: unknown, context: unknown) => {
        if (this.#calls++ === 0 && this.#timer !== undefined) {
          this.#pause();
          this.#left -= performance.now() - this.#since;
        }
        try {
          return await tool.execute(raw as never, context as never);
        } finally {
          if (--this.#calls === 0 && !this.expired) this.#run();
        }
      },
    }) as CodemodeTool);
  }
}

/** One tool call of a program and how far it got. */
interface CallState {
  name: string;
  state: "queued" | "running" | "done" | "failed";
}

/**
 * The calls of a program that failed or stopped, by tool: how many finished, failed, and started without finishing.
 * Empty when it made none. A call that did not finish may still have changed something, so it is named, not dropped.
 */
export function callLedger(log: readonly CallState[]): string {
  if (log.length === 0) return "";
  const by = new Map<string, { done: number; failed: number; unfinished: number }>();
  for (const call of log) {
    const row = by.get(call.name) ?? { done: 0, failed: 0, unfinished: 0 };
    if (call.state === "done") row.done++;
    else if (call.state === "failed") row.failed++;
    else row.unfinished++;
    by.set(call.name, row);
  }
  const lines = [...by].map(([name, row]) => `- ${name}: ${[
    row.done > 0 ? `${row.done} finished` : "", row.failed > 0 ? `${row.failed} failed` : "", row.unfinished > 0 ? `${row.unfinished} did not finish` : "",
  ].filter(Boolean).join(", ")}`);
  const unfinished = log.some((call) => call.state === "queued" || call.state === "running");
  return `Tool calls before it stopped:\n${lines.join("\n")}\n${unfinished ? "A call that did not finish may still have changed something: check before you repeat it.\n" : ""}`;
}

const HAND_NAME_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/u;
const RESERVED_HAND_NAMES = new Set(["__proto__", "prototype", "constructor"]);
let handCallSequence = 0;

/** Named execution hands exposed as `hands.<name>.{bash, read, write, edit}` inside the isolate. */
function handsPrelude(names: readonly string[]): string {
  const entries = names.map((name) => {
    const quoted = JSON.stringify(name);
    return `${quoted}: Object.freeze({` +
      `bash: (args) => __caveman_hand_call(${quoted}, "bash", args),` +
      `read: (args) => __caveman_hand_call(${quoted}, "read", args),` +
      `write: (args) => __caveman_hand_call(${quoted}, "write", args),` +
      `edit: (args) => __caveman_hand_call(${quoted}, "edit", args)` +
      `})`;
  });
  return `const hands = Object.freeze({${entries.join(",")}});\n`;
}

/** Program globals a host's hooks see (and may refuse): the ones that touch the sandbox, call side models, or spawn subagents. */
const HOOKED_GLOBALS: ReadonlySet<string> = new Set(["bash", "read", "write", "edit", "ask", "subagent"]);

export function programTool(
  env: ExecEnv, mcp: readonly McpToolHandle[], limits: ProgramLimits, description?: string, store?: ScriptStore, ask?: ProgramAsk, nested?: NestedHooks, extras?: ProgramExtras,
): AnyTool {
  void quickjsModule().catch(() => undefined);
  let spills = 0;
  const scripts = limits.scripts ? store : undefined;
  const handMap = new Map<string, ExecEnv>();
  for (const [name, handEnv] of Object.entries(extras?.hands ?? {})) {
    if (!HAND_NAME_RE.test(name) || RESERVED_HAND_NAMES.has(name)) {
      throw new Error(`program hands: invalid hand name ${JSON.stringify(name)}`);
    }
    handMap.set(name, handEnv);
  }
  const handNames = [...handMap.keys()].sort();
  const askEnabled = ask !== undefined && (limits.ask || extras?.enableAsk === true);
  const subagentFn = extras?.subagent;
  const descExtras = handNames.length === 0 && !askEnabled && subagentFn === undefined
    ? undefined
    : {
      ...(handNames.length === 0 ? {} : { hands: handNames }),
      ...(askEnabled ? { ask: true } : {}),
      ...(subagentFn === undefined ? {} : { subagent: true }),
    };
  return {
    name: "program",
    label: "program",
    description: description ?? programDescription(mcp, limits, scripts?.list(), descExtras),
    parameters: Type.Object({ code: Type.String({ description: "The program: JavaScript with top-level await." }) }),
    executionMode: "sequential",
    async execute(id: string, params: { code: string }, signal?: AbortSignal) {
      const started = performance.now();
      const gate = new Gate(limits.concurrency);
      const output: string[] = [];
      let calls = 0;
      let stopped: string | undefined;
      let mutated = false;
      // Every call the program made, in order, and how it ended: a program that fails or stops says which calls
      // finished, failed or never finished, since a call can change something before the program stops.
      const log: CallState[] = [];
      const counted = <T>(name: string, work: () => Promise<T>, callSignal?: AbortSignal): Promise<T> => {
        if (callSignal?.aborted) {
          return Promise.reject(callSignal.reason instanceof Error ? callSignal.reason : new Error(`${name}: aborted`));
        }
        calls++;
        if (calls > limits.max_calls) {
          stopped ??= `the program reached its ${limits.max_calls} tool-call budget`;
          return Promise.reject(new Error(`program budget: ${limits.max_calls} tool calls used; print what you have and continue in a new program`));
        }
        const entry: CallState = { name, state: "queued" };
        log.push(entry);
        return gate.run(async () => {
          if (callSignal?.aborted) {
            throw callSignal.reason instanceof Error ? callSignal.reason : new Error(`${name}: aborted`);
          }
          entry.state = "running";
          const value = await work();
          if (callSignal?.aborted) {
            throw callSignal.reason instanceof Error ? callSignal.reason : new Error(`${name}: aborted`);
          }
          entry.state = "done";
          return value;
        }, callSignal).catch((error: unknown) => {
          if (!callSignal?.aborted) entry.state = "failed";
          throw error instanceof Error ? error : new Error(`${name}: ${String(error)}`);
        });
      };
      const runEnvVerb = (targetEnv: ExecEnv, callName: string, verb: string, raw: unknown, callSignal?: AbortSignal): Promise<unknown> => {
        const args = isRecord(raw) ? raw : {};
        switch (verb) {
          case "bash": {
            if (typeof args.command !== "string" || args.command.trim() === "") throw new Error(`${callName}: \`command\` must be a non-empty string`);
            const seconds = typeof args.timeout_s === "number" && args.timeout_s > 0 ? Math.min(args.timeout_s, 3600) : limits.bash_timeout_s;
            return counted(callName, async () => {
              const run = await targetEnv.exec(args.command as string, {
                timeoutMs: seconds * 1000,
                ...(callSignal === undefined ? {} : { signal: callSignal }),
              });
              return { output: run.output, exit_code: run.exitCode, ...(run.timedOut === true ? { timed_out: true } : {}) };
            }, callSignal);
          }
          case "read": {
            if (typeof args.path !== "string") throw new Error(`${callName}: \`path\` must be a string`);
            return counted(callName, async () => {
              const text = Buffer.from(await targetEnv.readFile(args.path as string)).toString("utf8");
              const offset = typeof args.offset === "number" && args.offset > 1 ? Math.floor(args.offset) : 1;
              const limit = typeof args.limit === "number" && args.limit > 0 ? Math.floor(args.limit) : undefined;
              return offset === 1 && limit === undefined ? text : text.split("\n").slice(offset - 1, limit === undefined ? undefined : offset - 1 + limit).join("\n");
            }, callSignal);
          }
          case "write": {
            if (typeof args.path !== "string" || typeof args.content !== "string") throw new Error(`${callName}: \`path\` and \`content\` must be strings`);
            return counted(callName, async () => {
              await withFiles(targetEnv, [args.path as string], () => targetEnv.writeFile(args.path as string, args.content as string), callSignal);
              mutated = true;
              return { bytes: Buffer.byteLength(args.content as string, "utf8") };
            }, callSignal);
          }
          case "edit": {
            if (typeof args.path !== "string" || typeof args.old_string !== "string" || typeof args.new_string !== "string") {
              throw new Error(`${callName}: \`path\`, \`old_string\` and \`new_string\` must be strings`);
            }
            return counted(callName, async () => {
              const path = args.path as string;
              const applied = await withFiles(targetEnv, [path], async () => {
                const original = editableText(await targetEnv.readFile(path), path);
                const edited = applyEdits(original, [{ oldText: args.old_string as string, newText: args.new_string as string }], path, { fuzzy: true });
                await targetEnv.writeFile(path, edited.text);
                return edited;
              }, callSignal);
              mutated = true;
              return { replaced: applied.replaced };
            }, callSignal);
          }
          default:
            throw new Error(`${callName}: unknown hand verb ${JSON.stringify(verb)}`);
        }
      };
      const sandboxGlobals: CodemodeTool[] = [
        { name: "bash", execute: (raw, { signal: callSignal }) => runEnvVerb(env, "bash", "bash", raw, callSignal) },
        { name: "read", execute: (raw, { signal: callSignal }) => runEnvVerb(env, "read", "read", raw, callSignal) },
        { name: "write", execute: (raw, { signal: callSignal }) => runEnvVerb(env, "write", "write", raw, callSignal) },
        { name: "edit", execute: (raw, { signal: callSignal }) => runEnvVerb(env, "edit", "edit", raw, callSignal) },
        { name: "print", spread: true, execute(raw) {
          const values = Array.isArray(raw) ? raw : [raw];
          output.push(`${values.map(show).join(" ")}\n`);
          return null;
        } },
        ...(scripts === undefined ? [] : [{ name: "save_script", async execute(raw: unknown) {
          const problem = scriptProblem(raw);
          if (problem !== undefined) throw new Error(`save_script: ${problem}`);
          const script = raw as Omit<SavedScript, "saved_at">;
          const error = await compileError(script.code);
          if (error !== undefined) throw new Error(`save_script: the code does not compile: ${error}`);
          const saved = scripts.save(script);
          return { saved: saved.name, params: Object.keys(saved.params) };
        } } as CodemodeTool]),
        ...(!askEnabled ? [] : [{ name: "ask", spread: true, async execute(raw: unknown, { signal: callSignal }: { signal: AbortSignal }) {
          const [prompt, opts] = Array.isArray(raw) ? raw : [raw];
          if (typeof prompt !== "string" || prompt.trim() === "") throw new Error("ask: the prompt must be a non-empty string");
          const json = isRecord(opts) && opts.json === true;
          const model = isRecord(opts) && typeof opts.model === "string" && opts.model.trim() !== "" ? opts.model : undefined;
          const maxCostUsd = isRecord(opts) && typeof opts.maxCostUsd === "number" && Number.isFinite(opts.maxCostUsd) && opts.maxCostUsd > 0 ? opts.maxCostUsd : undefined;
          return counted("ask", async () => {
            const text = await ask!(prompt, {
              json,
              maxTokens: limits.ask_max_tokens,
              signal: callSignal,
              ...(model === undefined ? {} : { model }),
              ...(maxCostUsd === undefined ? {} : { maxCostUsd }),
            });
            if (!json) return text;
            const body = text.trim().replace(/^```(?:json)?\s*/u, "").replace(/\s*```$/u, "");
            try {
              return JSON.parse(body);
            } catch {
              throw new Error(`ask: the answer is not JSON: ${text.slice(0, 200)}`);
            }
          }, callSignal);
        } } as CodemodeTool]),
        ...(subagentFn === undefined ? [] : [{ name: "subagent", spread: true, async execute(raw: unknown, { signal: callSignal }: { signal: AbortSignal }) {
          const [target, task, opts] = Array.isArray(raw) ? raw : [raw];
          if (typeof target !== "string" || target.trim() === "") throw new Error("subagent: `target` must be a non-empty string");
          if (typeof task !== "string" || task.trim() === "") throw new Error("subagent: `task` must be a non-empty string");
          const model = isRecord(opts) && typeof opts.model === "string" && opts.model.trim() !== "" ? opts.model : undefined;
          const maxCostUsd = isRecord(opts) && typeof opts.maxCostUsd === "number" && Number.isFinite(opts.maxCostUsd) && opts.maxCostUsd > 0 ? opts.maxCostUsd : undefined;
          const maxTurns = isRecord(opts) && typeof opts.maxTurns === "number" && Number.isFinite(opts.maxTurns) && opts.maxTurns > 0 ? Math.floor(opts.maxTurns) : undefined;
          const json = isRecord(opts) && opts.json === true;
          return counted(`subagent:${target}`, () => subagentFn(target, task, {
            signal: callSignal,
            ...(model === undefined ? {} : { model }),
            ...(maxCostUsd === undefined ? {} : { maxCostUsd }),
            ...(maxTurns === undefined ? {} : { maxTurns }),
            ...(json ? { json: true } : {}),
          }), callSignal);
        } } as CodemodeTool]),
        ...(handNames.length === 0 ? [] : [{ name: "__caveman_hand_call", spread: true, async execute(raw: unknown, { signal: callSignal }: { signal: AbortSignal }) {
          const [handName, verb, args] = Array.isArray(raw) ? raw : [];
          if (typeof handName !== "string" || typeof verb !== "string") throw new Error("hands: missing hand name or verb");
          const handEnv = handMap.get(handName);
          if (handEnv === undefined) throw new Error(`hands: unknown hand ${JSON.stringify(handName)}`);
          const qualified = `hands.${handName}.${verb}`;
          if (nested === undefined) return runEnvVerb(handEnv, qualified, verb, args, callSignal);
          const call = { id: `${id}.h${++handCallSequence}`, parentId: id, name: qualified, args };
          const refused = await nested.before?.(call, callSignal);
          if (refused !== undefined) throw new Error(refused);
          nested.start?.(call);
          try {
            const value = await runEnvVerb(handEnv, qualified, verb, args, callSignal);
            nested.end?.(call, { result: value, isError: false });
            return value;
          } catch (error) {
            nested.end?.(call, { result: error instanceof Error ? error.message : String(error), isError: true });
            throw error;
          }
        } } as CodemodeTool]),
        { name: "describe", execute(raw) {
          const name = typeof raw === "string" ? raw : isRecord(raw) && typeof raw.name === "string" ? raw.name : "";
          const tool = mcp.find((handle) => handle.qualified === name || handle.name === name);
          if (tool === undefined) throw new Error(`describe: no tool ${JSON.stringify(name)}`);
          return { name: tool.qualified, description: tool.description, input_schema: tool.inputSchema };
        } },
      ];
      const connectorTools: CodemodeTool[] = mcp.map((handle) => ({
        name: handle.qualified,
        description: handle.description,
        inputSchema: handle.inputSchema as CodemodeJsonSchema,
        execute: (raw, { signal: callSignal }) => counted(handle.qualified, async () => {
          const { text, isError } = await handle.call(isRecord(raw) ? raw : {}, callSignal);
          if (isError) throw new Error(`${handle.qualified}: ${text}\nIt takes ${programSignature(handle)}`);
          return parsed(text);
        }, callSignal),
      }));
      const abort = new AbortController();
      const onAbort = () => abort.abort(signal?.reason);
      if (signal?.aborted === true) abort.abort(signal.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      const byName = new Map(mcp.map((handle) => [handle.qualified, { server: handle.server, tool: handle.name }]));
      // With no sandbox the env is the host itself: bash, read, write and edit do not exist; subagent still stays hooked.
      const sandboxOnly = new Set(["bash", "read", "write", "edit"]);
      const touching = sandboxGlobals.filter((tool) => HOOKED_GLOBALS.has(tool.name) && (limits.sandbox || !sandboxOnly.has(tool.name)));
      const clock = new ProgramClock(limits.timeout_s * 1000, () => {
        stopped ??= `the program ran for its ${limits.timeout_s} s, not counting its calls`;
        abort.abort(new Error(stopped));
      });
      // Outside the hooks: a person's answer to an approval is the call's time, not the program's.
      const globals = clock.outside([...hookTools(touching, nested, id), ...sandboxGlobals.filter((tool) => !HOOKED_GLOBALS.has(tool.name))]);
      const tools = clock.outside(hookTools(connectorTools, nested, id, (name) => byName.get(name)));
      const sandbox = new CellSandbox({ timeoutMs: MAX_WALL_MS, tools, globals },
        (item: CodemodeOutputItem) => { if (item.type === "text") output.push(item.text.endsWith("\n") ? item.text : `${item.text}\n`); });
      let result;
      try {
        const prelude = `${scripts === undefined ? "" : scriptPrelude(scripts.list())}${handNames.length === 0 ? "" : handsPrelude(handNames)}`;
        result = await sandbox.execute(`${prelude}return await (async () => {\n${params.code}\n})();`, { store: {}, signal: abort.signal });
      } finally {
        clock.end();
        signal?.removeEventListener("abort", onAbort);
      }
      if (result.ok && result.value !== undefined && result.value !== null) output.push(`${show(result.value)}\n`);
      let failure: string | undefined;
      if (!result.ok) {
        const { error } = result;
        failure = clock.expired ? stopped! : error.kind === "script" ? (error.stack ?? `${error.name ?? "Error"}: ${error.message}`) : error.message;
        failure = failure.replace(" searchTools(query) finds tools by topic.", ""); // pi-codemode's hint: there is none here
      }
      const full = output.join("");
      let text = full;
      let spill: string | undefined;
      if (Buffer.byteLength(full, "utf8") > limits.max_output_bytes) {
        const half = Math.floor(limits.max_output_bytes / 2);
        if (limits.sandbox) {
          try {
            spill = `${await env.scratchDir()}/program-${++spills}.log`;
            await env.writeFile(spill, full);
          } catch {
            spill = undefined;
          }
        }
        const cut = Buffer.byteLength(full, "utf8") - 2 * half;
        text = `${cutBytes(full, half, "start")}\n[... ${cut} bytes cut${spill === undefined ? "" : `; the whole output is in ${spill}`} ...]\n${cutBytes(full, half, "end")}`;
      }
      const seconds = ((performance.now() - started) / 1000).toFixed(1);
      const status = `[program ${failure === undefined ? "finished" : "failed"}: ${Math.min(calls, limits.max_calls)} tool calls, ${seconds} s${stopped === undefined ? "" : `; ${stopped}`}]`;
      const ledger = failure === undefined && stopped === undefined ? "" : callLedger(log);
      const body = `${text}${failure === undefined ? "" : `Error: ${failure}\n`}${ledger}${status}`;
      const details: ToolDetails = { truncated: spill !== undefined, ...(spill === undefined ? {} : { spill }), ...(mutated ? { mutated: true } : {}), ...(failure === undefined ? {} : { failed: true }) };
      return { content: [{ type: "text" as const, text: body }], details };
    },
  } as unknown as AnyTool;
}
