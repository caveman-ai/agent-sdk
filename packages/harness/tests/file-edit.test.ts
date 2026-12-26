/**
 * Changing files safely (src/tools/file-edit.ts, src/tools/edit-apply.ts): calls that run side by side change one file
 * one after another on both surfaces, a file that is not UTF-8 is refused and left as it was, and an edit keeps the line
 * endings of the text it does not touch.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { appLoadouts } from "../src/app-loadouts.ts";
import { LocalEnv } from "../src/env/local.ts";
import { fauxStep, resolveModel } from "../src/models.ts";
import { HarnessSession } from "../src/session.ts";
import { applyEdits } from "../src/tools/edit-apply.ts";
import { withFiles } from "../src/tools/file-edit.ts";

const dirOf = () => realpathSync(mkdtempSync(join(tmpdir(), "harness-file-edit-")));
const COUNT = 10;
const lines = (word: string) => `${Array.from({ length: COUNT }, (_, index) => `${word} ${index}.`).join("\n")}\n`;
const resultText = (message: unknown) => JSON.stringify((message as { content: unknown }).content);

/** One turn whose first answer makes `calls`, on a surface; the text of what the model read back. */
async function turn(surface: "claude" | "gpt", cwd: string, calls: { name: string; arguments: unknown }[]): Promise<string> {
  let read = "";
  const steps: FauxResponseStep[] = [
    () => fauxStep({ toolCalls: calls as never }),
    (context) => { read = context.messages.filter((message) => message.role === "toolResult").map(resultText).join("\n"); return fauxStep({ text: "done" }); },
  ];
  const resolved = resolveModel("faux/scripted", {}, steps);
  const session = new HarnessSession({
    model: resolved.model, stream: (model, context, options) => resolved.models.streamSimple(model, context, { ...options, apiKey: "faux" }),
    effort: "high", loadout: appLoadouts()[surface], env: new LocalEnv({ cwd }),
    ...(surface === "claude" ? { hands: {}, programAsk: async () => "" } : {}),
  });
  try {
    assert.equal((await session.runTurn("edit")).finalText, "done");
  } finally {
    await session.close();
  }
  return read;
}

const patch = (path: string, from: string, to: string) => `*** Begin Patch\n*** Update File: ${path}\n@@\n-${from}\n+${to}\n*** End Patch`;

test("edits to one file that run side by side all land, on both surfaces", async () => {
  const program = `await Promise.all(Array.from({ length: ${COUNT} }, (_, i) => edit({ path: i % 2 ? "a.txt" : "link.txt", old_string: "old " + i + ".", new_string: "new " + i + "." })));`;
  const cell = `await Promise.all(Array.from({ length: ${COUNT} }, (_, i) => tools.apply_patch("*** Begin Patch\\n*** Update File: a.txt\\n@@\\n-old " + i + ".\\n+new " + i + ".\\n*** End Patch")));`;
  const cases = [
    { surface: "claude" as const, calls: [{ name: "program", arguments: { code: program } }] },
    { surface: "claude" as const, calls: Array.from({ length: COUNT }, (_, index) => ({ name: "edit", arguments: { path: "a.txt", old_string: `old ${index}.`, new_string: `new ${index}.` } })) },
    { surface: "gpt" as const, calls: [{ name: "exec", arguments: { input: cell } }] },
  ];
  for (const { surface, calls } of cases) {
    const cwd = dirOf();
    writeFileSync(join(cwd, "a.txt"), lines("old"));
    symlinkSync(join(cwd, "a.txt"), join(cwd, "link.txt"));
    const read = await turn(surface, cwd, calls);
    assert.equal(readFileSync(join(cwd, "a.txt"), "utf8"), lines("new"), `${surface} ${calls[0]!.name}: ${read.slice(0, 400)}`);
  }
});

test("a call stopped while it waits for a file never changes it, and the next one goes on", async () => {
  const env = new LocalEnv({ cwd: dirOf() });
  const first = Promise.withResolvers<void>();
  const stop = new AbortController();
  const ran: string[] = [];
  const holding = withFiles(env, ["a", "b"], async () => { await first.promise; ran.push("first"); });
  const stopped = assert.rejects(withFiles(env, ["b", "a"], async () => { ran.push("stopped"); }, stop.signal), /stop/u);
  const next = withFiles(env, ["./a"], async () => { ran.push("next"); });
  stop.abort(new Error("stop"));
  first.resolve();
  await holding;
  await stopped;
  await next;
  assert.deepEqual(ran, ["first", "next"]);
});

test("a file that is not UTF-8 is refused and stays byte for byte; deleting it works", async () => {
  const latin1 = Buffer.from("caf\u00e9\nold\n", "latin1");
  const cases = [
    { surface: "claude" as const, calls: [{ name: "edit", arguments: { path: "a.txt", old_string: "old", new_string: "new" } }] },
    { surface: "claude" as const, calls: [{ name: "program", arguments: { code: `await edit({ path: "a.txt", old_string: "old", new_string: "new" });` } }] },
    { surface: "gpt" as const, calls: [{ name: "exec", arguments: { input: `await tools.apply_patch(${JSON.stringify(patch("a.txt", "old", "new"))});` } }] },
  ];
  for (const { surface, calls } of cases) {
    const cwd = dirOf();
    writeFileSync(join(cwd, "a.txt"), latin1);
    assert.match(await turn(surface, cwd, calls), /a\.txt is not UTF-8 text/u);
    assert.deepEqual(readFileSync(join(cwd, "a.txt")), latin1);
  }
  const cwd = dirOf();
  writeFileSync(join(cwd, "a.txt"), latin1);
  await turn("gpt", cwd, [{ name: "exec", arguments: { input: `await tools.apply_patch("*** Begin Patch\\n*** Delete File: a.txt\\n*** End Patch");` } }]);
  assert.throws(() => readFileSync(join(cwd, "a.txt")), /ENOENT/u);
});

test("a patch replaces or removes a file whole, whatever its bytes", async () => {
  const after = async (hunks: string, files: Record<string, string | Buffer>) => {
    const cwd = dirOf();
    for (const [name, data] of Object.entries(files)) writeFileSync(join(cwd, name), data);
    await turn("gpt", cwd, [{ name: "exec", arguments: { input: `await tools.apply_patch(${JSON.stringify(`*** Begin Patch\n${hunks}\n*** End Patch`)});` } }]);
    return Object.fromEntries(readdirSync(cwd).sort().map((name) => [name, readFileSync(join(cwd, name), "utf8")]));
  };
  const latin1 = Buffer.from("caf\u00e9\n", "latin1");
  assert.deepEqual(await after("*** Add File: a.txt\n+new", { "a.txt": latin1 }), { "a.txt": "new\n" });
  assert.deepEqual(await after("*** Update File: b.txt\n*** Move to: a.txt\n@@\n-old\n+new", { "a.txt": latin1, "b.txt": "old\n" }), { "a.txt": "new\n" });
  assert.deepEqual(await after("*** Delete File: a.txt\n*** Add File: a.txt", { "a.txt": "stale\n" }), { "a.txt": "" });
  assert.deepEqual(await after("*** Delete File: a.txt\n*** Add File: a.txt", { "a.txt": latin1 }), { "a.txt": "" });
});

test("an edit keeps every line ending it does not touch, and writes new lines with those around them", () => {
  const apply = (text: string, oldText: string, newText: string, fuzzy = false) => applyEdits(text, [{ oldText, newText }], "f", { fuzzy }).text;
  assert.equal(apply("a\r\nb\nc\r\nd\n", "c", "C"), "a\r\nb\nC\r\nd\n");
  assert.equal(apply("a\r\nb\nc\r\nd\n", "c\nd", "C\nX\nD"), "a\r\nb\nC\r\nX\r\nD\n", "new lines take the replaced text's ending");
  assert.equal(apply("a\nb\r\nc", "c", "c\nd"), "a\nb\r\nc\r\nd", "else that of the line before");
  assert.equal(apply("a\r\nb\r\n", "a", "x\ny"), "x\r\ny\r\nb\r\n", "else the file's first");
  assert.equal(apply("one", "one", "one\ntwo"), "one\ntwo");
  assert.equal(apply("a  \r\nb\nc\n", "a\nb\n", "A\nB\n", true), "A\r\nB\nc\n", "a match after normalization too");
  assert.equal(apply("a\r\nb\nc\r\nd\n", "a\nb\nc\nd\n", "a\nB\nc\nd\n"), "a\r\nB\nc\r\nd\n", "the unchanged lines an edit quotes keep theirs");
  assert.equal(apply("a\r\nb\nc\r\n", "a\nb\nc", "a\nb\nX\nc"), "a\r\nb\nX\nc\r\n", "an insertion takes the ending of the line before");
  assert.equal(apply("a\nb\r\nc\n", "a\nb\nc", "a\nc"), "a\nc\n", "a deletion takes nothing else");
  assert.equal(apply("\nx", "\nx", "y"), "y");
  assert.equal(apply("a\nb\r\nc\n", "a\nb\nc\n", "b\nc\n"), "b\r\nc\n", "the first line deleted");
  assert.equal(apply("a\nb\r\nc\nd\r\n", "a\nb\nc\n", "A\nb\nC\n"), "A\nb\r\nC\nd\r\n", "an unchanged line between two changes");
  assert.equal(apply("a\nb\r\nc\n", "a\nb\nc\n", "a\nX\nY\nb\nc\n"), "a\nX\nY\nb\r\nc\n", "lines put before an unchanged one");
  assert.equal(applyEdits("a\r\nb\nc\n", [{ oldText: "a\nb", newText: "a\nb" }, { oldText: "c", newText: "C" }], "f").text, "a\r\nb\nC\n", "an edit that changes nothing beside one that does");
  assert.throws(() => apply("a\r\nb\r\n", "a\nb", "a\r\nb"), /No changes made/u);
  const long = Array.from({ length: 4000 }, (_, index) => `line ${index}${index % 3 ? "\n" : "\r\n"}`).join("");
  const quoted = long.replace(/\r\n/gu, "\n");
  assert.equal(apply(long, quoted, quoted.replace("line 2000\n", "line 2000\nnew\n")), long.replace("line 2000\n", "line 2000\nnew\n"), "one line put into a quote of thousands");
  // Whatever is replaced, the text is the plain replacement with some line endings kept.
  let seed = 7;
  const random = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  const lines = (count: number) => Array.from({ length: count }, () => "ab".repeat(random(3)) + (random(4) === 0 ? "z" : "") + "\n").join("");
  for (let round = 0; round < 3000; round++) {
    const [before, old, after, next] = [`<${lines(random(3))}`, `[${lines(random(5))}]`, `${lines(random(3))}>`, lines(random(5))];
    const mix = (part: string) => part.replace(/\n/gu, () => (random(2) === 0 ? "\n" : "\r\n"));
    const [head, body, tail] = [mix(before!), mix(old!), mix(after!)];
    const oneLine = random(2) === 0 && old!.includes("z");
    const replacement = oneLine ? old!.replace("z", "Q") : next!;
    const result = apply(head + body + tail, old!, replacement);
    if (oneLine) assert.equal(result, head + body.replace("z", "Q") + tail, "one line changed: no ending is");
    else assert.equal(result.replace(/\r\n/gu, "\n"), `${before}${replacement}${after}`);
  }
  const text = Array.from({ length: 500 }, (_, index) => `line ${index}${index % 3 ? "\n" : "\r\n"}`).join("");
  assert.equal(apply(text, "line 400\n", "LINE\n"), text.replace("line 400\n", "LINE\n"));
});
