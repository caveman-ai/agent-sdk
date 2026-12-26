import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LocalEnv } from "../src/env/local.ts";
import { CommandOutput } from "../src/env/output.ts";
import type { ExecResult } from "../src/env/types.ts";
import { processTarget } from "../src/tools/wait-until.ts";
import { loadEnvVars, parseEnvVars } from "../src/env/vars.ts";
import { execEnvConformance } from "./env-conformance.ts";
import { toolSuite } from "./tool-suite.ts";

const makeLocal = async () => new LocalEnv({ cwd: realpathSync(mkdtempSync(join(tmpdir(), "harness-env-"))) });
execEnvConformance("LocalEnv", makeLocal);
toolSuite("LocalEnv", makeLocal);

test("a command's unseen output: the newest bytes up to the limit, whole characters, each byte seen once", () => {
  const output = new CommandOutput(8);
  output.push(Buffer.from("abc"));
  output.push(Buffer.from("def"));
  assert.deepEqual(output.take(false), { output: "abcdef", truncated: false });
  assert.deepEqual(output.take(false), { output: "", truncated: false });
  output.push(Buffer.from("0123"));
  output.push(Buffer.from("456789"));
  assert.deepEqual(output.take(false), { output: "23456789", truncated: true }, "the oldest are dropped");
  output.push(Buffer.from("z"));
  assert.deepEqual(output.take(false), { output: "z", truncated: false }, "what a view returned does not count against the next");
  output.push(Buffer.from("a\u20ac3456789").subarray(0, 11));
  assert.deepEqual(output.take(true), { output: "3456789", truncated: true }, "a character cut at the start is dropped whole");
  const euro = Buffer.from("\u20ac");
  assert.equal(output.push(euro.subarray(0, 1)) + output.push(euro.subarray(1)), "\u20ac", "a live view gets whole characters");
  assert.equal(output.take(true).output, "\u20ac");
  output.push(Buffer.from("half"));
  output.note("told");
  output.note("again");
  assert.equal(new CommandOutput().note("first"), "first\n");
  assert.deepEqual(output.take(true), { output: "ld\nagain\n".slice(-8), truncated: true });
  const many = new CommandOutput(1000);
  for (let i = 0; i < 200_000; i++) many.push(Buffer.from([97 + (i % 26)]));
  assert.equal(many.totalBytes, 200_022 - 22);
  assert.equal(many.take(true).output.length, 1000);
});

test("a wait that gathers output over many polls holds the newest 32 MiB", async () => {
  const chunk = "x".repeat(20 * 1024 * 1024);
  let polls = 0;
  const result = (): ExecResult => ({ exitCode: null, output: `${++polls}${chunk}`, truncated: false, durationMs: 1, totalBytes: 1, running: true, handle: "p1" });
  const target = processTarget({ wait: async () => result() } as unknown as LocalEnv, "p1");
  await target.step(1);
  assert.equal(target.truncated, false);
  await target.step(1);
  assert.equal(target.output.length, 32 * 1024 * 1024);
  assert.equal(target.truncated, true);
  assert.ok(target.output.endsWith(chunk));
});

test("env vars: image_env.py JSON or KEY=VALUE lines; --env-json wins; bad input fails", () => {
  assert.deepEqual(parseEnvVars('{"PATH":"/opt/venv/bin:/usr/bin","GOWORK":"off"}'), { PATH: "/opt/venv/bin:/usr/bin", GOWORK: "off" });
  assert.deepEqual(parseEnvVars("# image\nexport A=1\nB=\"two words\"\nC='x=y'\n\n"), { A: "1", B: "two words", C: "x=y" });
  assert.throws(() => parseEnvVars('{"A":1}'), /A must be a string/u);
  assert.throws(() => parseEnvVars('{"1A":"x"}'), /bad variable name/u);
  assert.throws(() => parseEnvVars("NOEQUALS"), /want KEY=VALUE/u);
  const dir = mkdtempSync(join(tmpdir(), "harness-vars-"));
  writeFileSync(join(dir, "env.json"), '{"A":"file","B":"file"}');
  assert.deepEqual(loadEnvVars(join(dir, "env.json"), '{"B":"json"}'), { A: "file", B: "json" });
  assert.throws(() => loadEnvVars(undefined, "A=1"), /want a JSON object/u);
});

test("LocalEnv: --env-file variables reach commands and win over the allowlist", async () => {
  const env = new LocalEnv({ cwd: realpathSync(mkdtempSync(join(tmpdir(), "harness-env-"))), env: { PATH: `/opt/image/bin:${process.env.PATH}`, VIRTUAL_ENV: "/opt/image" } });
  try {
    assert.equal((await env.exec("echo ${PATH%%:*} $VIRTUAL_ENV")).output, "/opt/image/bin /opt/image\n");
  } finally {
    await env.close();
  }
});
