import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import Ajv2020 from "ajv/dist/2020.js";
import { appLoadouts, HarnessSession, LocalEnv, type HarnessModel, type HarnessStreamFn } from "@caveman-ai/harness";

import {
  Caveman,
  compileAgentDefinition,
  compileAgentFolder,
  createInProcessBackend,
  defineAgent,
  runInProcess,
  skill,
  tool,
  type AgentBuildResult,
  type AgentDefinition,
} from "../src/index.ts";
import { inProcessSurface } from "../src/inprocess.ts";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const schema = JSON.parse(readFileSync(new URL("../../protocol/schemas/agent-build.schema.json", import.meta.url), "utf8"));
const validate = new (Ajv2020 as unknown as new (options: object) => { compile: (schema: object) => ((data: unknown) => boolean) & { errors?: unknown } })({
  strict: false,
  allErrors: true,
}).compile(schema);

function assertBuild(build: AgentBuildResult) {
  assert.ok(validate(build.manifest), `agent.json does not match agent-build.schema.json: ${JSON.stringify(validate.errors)}`);
  assert.equal(build.manifest.schema, "caveman.agent.build.v1");
  assert.equal(build.manifestJson, JSON.stringify(build.manifest, null, 2) + "\n");
  assert.equal(build.digest, sha256(build.manifestJson));
  assert.equal(build.files["agent.json"], build.manifestJson);
  assert.equal(Object.keys(build.files)[0], "agent.json");
  const paths = build.manifest.files.map((file) => file.path);
  assert.deepEqual(paths, [...paths].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))), "files sorted bytewise");
  assert.deepEqual(Object.keys(build.files).slice(1), paths, "the build holds exactly the files agent.json lists");
  for (const file of build.manifest.files) {
    const text = build.files[file.path]!;
    assert.equal(file.sha256, sha256(text), `${file.path} sha256`);
    assert.equal(file.bytes, Buffer.byteLength(text), `${file.path} bytes`);
  }
}

function writeFiles(root: string, files: Readonly<Record<string, string | Buffer>>) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

function withTemp<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "caveman-skills-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function withTempAsync(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "caveman-skills-"));
  try {
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const refunds = skill({
  name: "refunds",
  description: "Use when a customer asks for money back.",
  instructions: "Read policy.md, then check the order date before you offer a refund.",
  files: { "policy.md": "Full refund within 30 days of delivery.\n", "forms/claim.md": "Order id, reason, date.\n" },
});

// ---- skill() validation -----------------------------------------------------------------------------------------

test("skill() refuses bad names, descriptions and instructions in plain words", () => {
  const base = { name: "refunds", description: "Use for refunds.", instructions: "Do it." };
  for (const name of ["Refunds", "-refunds", "refunds-", "re--funds", "re funds", "re_funds", "a".repeat(65), ""]) {
    assert.throws(() => skill({ ...base, name }), /must be 1 to 64 lowercase letters, digits and "-", starting and ending with a letter or digit, with no "--"/, name);
  }
  for (const name of ["a".repeat(64), "0-day", "a", "a-b-c"]) assert.doesNotThrow(() => skill({ ...base, name }), name);
  assert.throws(() => skill({ ...base, description: "" }), /needs a description: text saying what the skill is for and when to use it/);
  assert.throws(() => skill({ ...base, description: 42 as unknown as string }), /needs a description/);
  assert.throws(() => skill({ ...base, description: "x".repeat(1025) }), /description of 1025 characters; the most is 1024/);
  // Characters are counted as the runtime counts them (UTF-16 code units): 513 emoji are 1026.
  assert.throws(() => skill({ ...base, description: "😀".repeat(513) }), /description of 1026 characters/);
  assert.doesNotThrow(() => skill({ ...base, description: "x".repeat(1024) }));
});

test("skill() checks its SKILL.md as written, frontmatter included, as a folder's is checked", () => {
  const base = { name: "refunds", description: "Use for refunds.", instructions: "Do it." };
  assert.throws(() => skill({ ...base, instructions: "Step one.\0Step two." }), /The skill "refunds"'s SKILL.md holds a NUL byte/);
  // SKILL.md is the frontmatter, a blank line, the instructions and a line end: fill it to exactly 1 MiB.
  const head = Buffer.byteLength('---\nname: "refunds"\ndescription: "Use for refunds."\n---\n\n') + 1;
  const exact = skill({ ...base, instructions: "x".repeat(1024 * 1024 - head) });
  assert.equal(Buffer.byteLength(compileAgentDefinition(defineAgent({ name: "support", instructions: "Help.", skills: [exact] })).files["skills/refunds/SKILL.md"]!), 1024 * 1024);
  assert.throws(
    () => skill({ ...base, instructions: "x".repeat(1024 * 1024 - head + 1) }),
    /The skill "refunds"'s SKILL.md is 1048577 bytes; a SKILL.md is at most 1048576 bytes \(1 MiB\)/,
  );
  assert.throws(() => skill({ ...base, instructions: " \n" }), /The skill "refunds" needs instructions/);
});

test("skill() keeps every file inside the skill", () => {
  const base = { name: "refunds", description: "Use for refunds.", instructions: "Do it." };
  for (const path of ["../policy.md", "/etc/passwd", "a//b.md", "a\\b.md", "./policy.md", "docs/../../x", "docs/", "line\nbreak"]) {
    assert.throws(() => skill({ ...base, files: { [path]: "x" } }), /must stay inside the skill/, JSON.stringify(path));
  }
  for (const path of ["SKILL.md", "skill.md", "SKILL.md/notes.md", "Skill.MD/a/b.md"]) {
    assert.throws(() => skill({ ...base, files: { [path]: "x" } }), /SKILL.md is written from its name, description and instructions/, path);
  }
  assert.doesNotThrow(() => skill({ ...base, files: { "docs/SKILL.md": "x" } }));
  assert.throws(() => skill({ ...base, files: { docs: "x", "docs/a.md": "y" } }), /"docs" is a file, so it cannot also be the folder of "docs\/a.md"/);
  assert.throws(() => skill({ ...base, files: { "a.md": "x\0y" } }), /NUL character/);
  const ok = skill({ ...base, files: { "b.md": "b", "a/c.md": "c" } });
  assert.deepEqual(Object.keys(ok.files), ["a/c.md", "b.md"]);
  assert.ok(Object.isFrozen(ok) && Object.isFrozen(ok.files));
});

test("an agent refuses a skill listed twice, inline or as a folder", () => {
  withTemp((dir) => {
    writeFiles(dir, { "refunds/SKILL.md": "---\nname: refunds\ndescription: Folder refunds.\n---\nBody.\n" });
    const twice = defineAgent({ name: "support", instructions: "Help.", skills: [refunds, join(dir, "refunds")] });
    assert.throws(() => compileAgentDefinition(twice), /Agent "support" lists the skill "refunds" twice/);
    assert.throws(() => compileAgentDefinition(defineAgent({ name: "support", instructions: "Help.", skills: [refunds, refunds] })), /twice/);
  });
});

// ---- folder skills ----------------------------------------------------------------------------------------------

test("a skill folder's SKILL.md must name its folder and describe the skill", () => {
  withTemp((dir) => {
    const agent = (path: string) => defineAgent({ name: "support", instructions: "Help.", skills: [join(dir, path)] });
    writeFiles(dir, {
      "shipping/SKILL.md": "---\nname: shipping\ndescription: >-\n  Use when a parcel is late,\n  lost or damaged.\nmetadata:\n  owner: support\n---\n\n# Shipping\n",
      "shipping/carriers/ups.md": "UPS claims: 60 days.\n",
      "wrong/SKILL.md": "---\nname: shipping\ndescription: x\n---\n",
      "nodesc/SKILL.md": "---\nname: nodesc\n---\nBody\n",
      "noname/SKILL.md": "---\ndescription: x\n---\nBody\n",
      "nofront/SKILL.md": "# Just a body\n",
      "bom/SKILL.md": "\ufeff---\nname: bom\ndescription: x\n---\n",
      "spaced/SKILL.md": "--- \nname: spaced\ndescription: x\n---\n",
      "crlf/SKILL.md": "---\r\nname: crlf\r\ndescription: Windows line ends.\r\n---\r\nBody\r\n",
      "blank/SKILL.md": "",
      "huge/SKILL.md": `---\nname: huge\ndescription: x\n---\n${"x".repeat(1024 * 1024)}`,
      "alias/SKILL.md": "---\nname: &n alias\ndescription: *n\n---\n",
      "trailing-/SKILL.md": "---\nname: trailing-\ndescription: x\n---\n",
      "empty/notes.md": "no skill here\n",
      "Bad_Name/SKILL.md": "---\nname: Bad_Name\ndescription: x\n---\n",
      "binary/SKILL.md": "---\nname: binary\ndescription: x\n---\n",
      "binary/logo.bin": Buffer.from([0xff, 0xfe, 0x00, 0x01]),
      "badyaml/SKILL.md": "---\nname: badyaml\ndescription: [unclosed\n---\n",
    });
    const build = compileAgentDefinition(agent("shipping"));
    assertBuild(build);
    assert.deepEqual(build.manifest.skills, [{ name: "shipping", path: "skills/shipping/SKILL.md" }]);
    assert.deepEqual(Object.keys(build.files), ["agent.json", "AGENT.md", "skills/shipping/SKILL.md", "skills/shipping/carriers/ups.md"]);
    assert.equal(build.files["skills/shipping/SKILL.md"], readFileSync(join(dir, "shipping/SKILL.md"), "utf8"), "a folder's SKILL.md is kept byte for byte");

    assert.throws(() => compileAgentDefinition(agent("wrong")), /names the skill "shipping", but its folder is "wrong": a skill's name is its folder's name/);
    assert.throws(() => compileAgentDefinition(agent("nodesc")), /SKILL.md needs a description/);
    assert.throws(() => compileAgentDefinition(agent("noname")), /names no skill: add name: noname to its frontmatter/);
    for (const path of ["nofront", "bom", "spaced"]) {
      assert.throws(() => compileAgentDefinition(agent(path)), /must start with a frontmatter block: a first line of exactly ---/, path);
    }
    assert.deepEqual(compileAgentDefinition(agent("crlf")).manifest.skills, [{ name: "crlf", path: "skills/crlf/SKILL.md" }]);
    assert.throws(() => compileAgentDefinition(agent("blank")), /blank\/SKILL.md is empty/);
    assert.throws(() => compileAgentDefinition(agent("huge")), /huge\/SKILL.md is \d+ bytes; a SKILL.md is at most 1048576 bytes/);
    assert.throws(() => compileAgentDefinition(agent("alias")), /frontmatter is not valid YAML/);
    assert.throws(() => compileAgentDefinition(agent("trailing-")), /a skill's folder name is its name, 1 to 64 lowercase letters/);
    assert.throws(() => compileAgentDefinition(agent("empty")), /holds no SKILL.md/);
    assert.throws(() => compileAgentDefinition(agent("missing")), /The skill folder .*missing does not exist/);
    assert.throws(() => compileAgentDefinition(agent("Bad_Name")), /a skill's folder name is its name/);
    assert.throws(() => compileAgentDefinition(agent("binary")), /logo.bin is not UTF-8 text/);
    assert.throws(() => compileAgentDefinition(agent("badyaml")), /frontmatter is not valid YAML/);
  });
});

test("a skill folder may not hold or be a symlink", () => {
  withTemp((dir) => {
    writeFiles(dir, {
      "outside.md": "secret\n",
      "linked/SKILL.md": "---\nname: linked\ndescription: x\n---\n",
      "real/SKILL.md": "---\nname: real\ndescription: x\n---\n",
    });
    symlinkSync(join(dir, "outside.md"), join(dir, "linked/leak.md"));
    symlinkSync(join(dir, "real"), join(dir, "alias"));
    const agent = (path: string) => defineAgent({ name: "support", instructions: "Help.", skills: [join(dir, path)] });
    assert.throws(() => compileAgentDefinition(agent("linked")), /leak.md is a symlink/);
    assert.throws(() => compileAgentDefinition(agent("alias")), /is a symlink; name the skill's folder itself/);
  });
});

// ---- builds -----------------------------------------------------------------------------------------------------

test("compileAgentDefinition writes a caveman.agent.build.v1 build with each skill's files, deterministically", () => {
  const lookup = tool("lookup_invoice", "Find an invoice by id", { type: "object", properties: { id: { type: "string" } }, required: ["id"] }, async () => "paid", { gate: true });
  const shipping = skill({ name: "shipping", description: "Use when a parcel is late.", instructions: "Quote the carrier estimate." });
  const def = defineAgent({ name: "support", description: "Answers support tickets.", instructions: "Help customers.", model: "fast", tools: [lookup, "Read"], skills: [shipping, refunds] });
  const build = compileAgentDefinition(def);
  assertBuild(build);
  assert.deepEqual(compileAgentDefinition(def), build, "the same definition gives the same build");
  assert.equal(compileAgentDefinition({ ...def, skills: [refunds, shipping] }).digest, build.digest, "skill order does not change the build");

  const { manifest } = build;
  assert.equal(manifest.name, "support");
  assert.equal(manifest.description, "Answers support tickets.");
  assert.deepEqual(manifest.loop, { kind: "managed", engine: "caveman" });
  assert.equal(manifest.model, "fast");
  assert.deepEqual(manifest.sandbox, { tier: "none" });
  assert.deepEqual(manifest.tools, [
    { name: "lookup_invoice", kind: "caller", description: "Find an invoice by id", input_schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
    { name: "Read", kind: "builtin" },
  ]);
  assert.deepEqual(manifest.skills, [
    { name: "refunds", path: "skills/refunds/SKILL.md" },
    { name: "shipping", path: "skills/shipping/SKILL.md" },
  ]);
  assert.deepEqual(manifest.files.map((file) => file.path), [
    "AGENT.md",
    "skills/refunds/SKILL.md",
    "skills/refunds/forms/claim.md",
    "skills/refunds/policy.md",
    "skills/shipping/SKILL.md",
  ]);
  assert.equal(
    build.files["skills/refunds/SKILL.md"],
    '---\nname: "refunds"\ndescription: "Use when a customer asks for money back."\n---\n\nRead policy.md, then check the order date before you offer a refund.\n',
  );
  assert.equal(build.files["skills/refunds/policy.md"], "Full refund within 30 days of delivery.\n");
  assert.equal(build.totalBytes, manifest.files.reduce((sum, file) => sum + file.bytes, 0));
  assert.deepEqual(Object.keys(manifest), ["schema", "name", "description", "loop", "model", "sandbox", "tools", "skills", "files"]);
});

test("an agent without skills builds AGENT.md alone, and its computer sets the sandbox tier", () => {
  const plain = compileAgentDefinition(defineAgent({ name: "billing", instructions: "Be brief." }));
  assertBuild(plain);
  assert.equal(plain.manifest.skills, undefined);
  assert.deepEqual(Object.keys(plain.files), ["agent.json", "AGENT.md"]);
  assert.deepEqual(plain.manifest.sandbox, { tier: "none" });
  assert.equal(compileAgentDefinition(defineAgent({ name: "billing", instructions: "Be brief.", skills: [] })).digest, plain.digest);
  assert.deepEqual(compileAgentDefinition(defineAgent({ name: "coder", instructions: "Fix it.", computer: "full" })).manifest.sandbox, { tier: "linux" });
  assert.deepEqual(compileAgentDefinition(defineAgent({ name: "reader", instructions: "Read it.", computer: "readonly" })).manifest.sandbox, { tier: "linux" });
  assert.throws(() => compileAgentDefinition(defineAgent({ name: "long", description: "x".repeat(501), instructions: "Hi." })), /description must be text of at most 500 characters/);
});

test("a folder holding a definition's build compiles to the same digest", () => {
  const def = defineAgent({ name: "support", instructions: "Help customers.", model: "fast", tools: ["Read"], skills: [refunds] });
  const build = compileAgentDefinition(def);
  withTemp((dir) => {
    writeFiles(dir, Object.fromEntries(Object.entries(build.files).filter(([path]) => path !== "agent.json")));
    const folder = compileAgentFolder(dir);
    assertBuild(folder);
    assert.equal(folder.manifestJson, build.manifestJson);
    assert.equal(folder.digest, build.digest);
  });
});

test("compileAgentFolder builds skills, subagents and evals, and leaves the rest out", () => {
  withTemp((dir) => {
    writeFiles(dir, {
      "AGENT.md": "---\nname: triage\nmodel: fast\ncomputer: none\nconnectors: [linear]\nsecrets: [STRIPE_API_KEY]\n---\n\nRoute support requests.\n",
      "skills/refunds/SKILL.md": "---\nname: refunds\ndescription: Use when a customer asks for money back.\n---\nRefund within 30 days.\n",
      "skills/refunds/policy.md": "30 days.\n",
      "skills/a-b/SKILL.md": "---\nname: a-b\ndescription: Sorts before a.\n---\nx\n",
      "skills/a/SKILL.md": "---\nname: a\ndescription: Sorts after a-b.\n---\nx\n",
      "skills/drafts/notes.md": "not a skill: no SKILL.md\n",
      "skills/README.md": "not a skill\n",
      "agents/security/AGENT.md": "---\nname: security\n---\nReview.\n",
      "evals/basic.eval.json": JSON.stringify({ name: "basic", dataset: { cases: [] } }),
      "evals/fixtures.json": "{}",
      "README.md": "not part of the build\n",
    });
    const build = compileAgentFolder(dir);
    assertBuild(build);
    assert.equal(build.manifest.name, "triage");
    assert.deepEqual(build.manifest.sandbox, { tier: "none" });
    assert.deepEqual(build.manifest.loop, { kind: "managed" });
    assert.deepEqual(build.manifest.skills, [
      { name: "a-b", path: "skills/a-b/SKILL.md" },
      { name: "a", path: "skills/a/SKILL.md" },
      { name: "refunds", path: "skills/refunds/SKILL.md" },
    ]);
    assert.deepEqual(build.manifest.subagents, [{ name: "security", path: "agents/security/AGENT.md" }]);
    assert.deepEqual(build.manifest.evals, [{ name: "basic", path: "evals/basic.eval.json" }]);
    assert.deepEqual(build.manifest.connectors, { linear: {} });
    assert.deepEqual(build.manifest.secrets, ["STRIPE_API_KEY"]);
    assert.deepEqual(build.manifest.files.map((file) => file.path), [
      "AGENT.md",
      "agents/security/AGENT.md",
      "evals/basic.eval.json",
      "skills/a-b/SKILL.md",
      "skills/a/SKILL.md",
      "skills/refunds/SKILL.md",
      "skills/refunds/policy.md",
    ]);
    assert.equal(compileAgentFolder(dir).digest, build.digest);
  });
});

test("compileAgentFolder refuses a mismatched skill, a symlink and a code tool", () => {
  withTemp((dir) => {
    writeFiles(dir, {
      "AGENT.md": "---\nname: triage\n---\nRoute.\n",
      "skills/refunds/SKILL.md": "---\nname: returns\ndescription: x\n---\n",
    });
    assert.throws(() => compileAgentFolder(dir), /skills\/refunds\/SKILL.md names the skill "returns", but its folder is "refunds"/);
  });
  withTemp((dir) => {
    writeFiles(dir, { "AGENT.md": "---\nname: triage\n---\nRoute.\n", "elsewhere/SKILL.md": "---\nname: refunds\ndescription: x\n---\n" });
    mkdirSync(join(dir, "skills"));
    symlinkSync(join(dir, "elsewhere"), join(dir, "skills/refunds"));
    assert.throws(() => compileAgentFolder(dir), /skills\/refunds is a symlink/);
  });
  withTemp((dir) => {
    writeFiles(dir, { "AGENT.md": "---\nname: triage\n---\nRoute.\n", "tools/lookup.ts": "export default 1;\n" });
    assert.throws(() => compileAgentFolder(dir), /tools\/lookup.ts is a code tool, which compileAgentFolder does not build/);
  });
  withTemp((dir) => assert.throws(() => compileAgentFolder(dir), /Missing AGENT.md/));
});

test("compileAgentFolder refuses code tools under tools/ at any depth, and a symlinked tools folder", () => {
  withTemp((dir) => {
    writeFiles(dir, { "AGENT.md": "---\nname: triage\n---\nRoute.\n", "tools/README.md": "Not code.\n" });
    assert.doesNotThrow(() => compileAgentFolder(dir));
    writeFiles(dir, { "tools/billing/lookup.ts": "export default 1;\n" });
    assert.throws(() => compileAgentFolder(dir), /tools\/billing\/lookup.ts is a code tool, which compileAgentFolder does not build/);
  });
  withTemp((dir) => {
    writeFiles(dir, { "AGENT.md": "---\nname: triage\n---\nRoute.\n", "shared/lookup.ts": "export default 1;\n" });
    symlinkSync(join(dir, "shared"), join(dir, "tools"));
    assert.throws(() => compileAgentFolder(dir), /tools is a symlink/);
  });
});

test("compileAgentFolder keeps a subagent only when its AGENT.md is a regular file", () => {
  withTemp((dir) => {
    writeFiles(dir, { "AGENT.md": "---\nname: triage\n---\nRoute.\n", "agents/security/AGENT.md/notes.md": "x\n" });
    assert.throws(() => compileAgentFolder(dir), /agents\/security\/AGENT.md must be a regular file/);
  });
});

test("compileAgentFolder stops on a folder it cannot read instead of leaving its skills out", { skip: process.getuid?.() === 0 ? "root reads every folder" : false }, () => {
  withTemp((dir) => {
    writeFiles(dir, {
      "AGENT.md": "---\nname: triage\n---\nRoute.\n",
      "skills/refunds/SKILL.md": "---\nname: refunds\ndescription: x\n---\n",
    });
    chmodSync(join(dir, "skills"), 0o600); // listable, not enterable
    try {
      assert.throws(() => compileAgentFolder(dir), (error: NodeJS.ErrnoException) => error.code === "EACCES");
    } finally {
      chmodSync(join(dir, "skills"), 0o755);
    }
  });
});

test("compileAgentFolder refuses agent.json the build contract's schema refuses, naming the field", () => {
  const cases: Array<[string, RegExp]> = [
    ["connectors: {linear: {tools: list_issues}}", /agent.json: connectors.linear.tools must be array \(agent-build.schema.json\)/],
    ["budgets: {tools: 5}", /agent.json: budgets.tools must be >= 100/],
    ['schedules: {nightly: {cron: "0 3 * * *"}}', /agent.json: schedules.nightly must have required property 'task'/],
    ["drives: {/kb: {drive: Support_KB}}", /agent.json: drives\["\/kb"\].drive must match pattern/],
    ["channels: {slack: {thread_mode: forever}}", /agent.json: channels.slack.thread_mode must be equal to one of the allowed values/],
  ];
  for (const [line, expected] of cases) {
    withTemp((dir) => {
      writeFiles(dir, { "AGENT.md": `---\nname: triage\n${line}\n---\nRoute.\n` });
      assert.throws(() => compileAgentFolder(dir), (error: { code?: string; message?: string }) => error.code === "build_invalid" && expected.test(error.message ?? ""), line);
    });
  }
  withTemp((dir) => {
    writeFiles(dir, { "AGENT.md": "---\nname: triage\ndrives: {/kb: {drive: support-kb, as: user}}\n---\nRoute.\n" });
    assertBuild(compileAgentFolder(dir));
  });
});

test("a build refuses a custom tool named load_skill only when the agent has skills", () => {
  const clash = tool("load_skill", "Mine", { type: "object", properties: {} }, async () => "x");
  assert.throws(
    () => compileAgentDefinition(defineAgent({ name: "support", instructions: "Help.", tools: [clash], skills: [refunds] })),
    /Agent "support" has skills and a custom tool named load_skill, the name of the tool its skills load with; rename that tool/,
  );
  assert.doesNotThrow(() => compileAgentDefinition(defineAgent({ name: "support", instructions: "Help.", tools: [clash] })));
  withTemp((dir) => {
    const custom = '{"type":"custom","name":"load_skill","description":"Mine","input_schema":{"type":"object"}}';
    writeFiles(dir, {
      "AGENT.md": `---\nname: triage\ntools: [${custom}]\n---\nRoute.\n`,
      "skills/refunds/SKILL.md": "---\nname: refunds\ndescription: x\n---\n",
    });
    assert.throws(() => compileAgentFolder(dir), /has skills and a custom tool named load_skill/);
  });
});

// ---- publishing to Cloud ----------------------------------------------------------------------------------------

function sse(events: ReadonlyArray<{ seq: number; type: string; data: Record<string, unknown> }>): Response {
  return new Response(events.map((ev) => `id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev.data)}\n\n`).join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

async function publishWith(agent: AgentDefinition, existing: boolean): Promise<Array<{ method: string; path: string; body?: Record<string, unknown> }>> {
  const seen: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    seen.push({ method, path: url.pathname, ...(body === undefined ? {} : { body }) });
    if (method === "GET" && url.pathname === "/api/v1/code/agents") {
      return Response.json({ agents: existing ? [{ id: "agt_01", name: agent.name, version: 3 }] : [] });
    }
    if (method === "POST" && (url.pathname === "/api/v1/code/agents" || url.pathname === "/api/v1/code/agents/agt_01")) {
      return Response.json({ id: "agt_01", name: agent.name, version: existing ? 4 : 1 }, { status: existing ? 200 : 201 });
    }
    if (method === "POST" && url.pathname === "/api/v1/code/sessions") return Response.json({ id: "ses_01", status: "starting" }, { status: 201 });
    if (method === "GET" && url.pathname === "/api/v1/code/sessions/ses_01/events/stream") {
      return sse([
        { seq: 1, type: "agent.message", data: { text: "Done." } },
        { seq: 2, type: "session.status", data: { status: "terminated", stop_reason: "end_turn" } },
      ]);
    }
    throw new Error(`Unexpected request: ${method} ${url.pathname}`);
  };
  const cave = new Caveman({ apiKey: "cave_test", cloudUrl: "https://api.example.test", fetch });
  const result = await cave.run({ agent, task: "Go" });
  assert.equal(result.text, "Done.");
  return seen;
}

test("Cloud: an agent with skills publishes as a build, one without as its agent file", async () => {
  const plain = defineAgent({ name: "billing", instructions: "Be brief." });
  const created = (await publishWith(plain, false)).find((req) => req.method === "POST" && req.path === "/api/v1/code/agents");
  assert.deepEqual(created?.body, { name: "billing", file: compileAgentDefinition(plain).files["AGENT.md"] });

  const skilled = defineAgent({ name: "support", instructions: "Help customers.", skills: [refunds] });
  const build = compileAgentDefinition(skilled);
  const createdBuild = (await publishWith(skilled, false)).find((req) => req.method === "POST" && req.path === "/api/v1/code/agents");
  assert.deepEqual(createdBuild?.body, { name: "support", build: { files: build.files } });

  const updated = (await publishWith(skilled, true)).find((req) => req.method === "POST" && req.path === "/api/v1/code/agents/agt_01");
  assert.deepEqual(updated?.body, { build: { files: build.files }, version: 3 });
  const session = (await publishWith(skilled, true)).find((req) => req.path === "/api/v1/code/sessions");
  assert.deepEqual(session?.body?.agent, { id: "agt_01", version: 4 });
});

test("a local runtime session refuses an agent with skills instead of dropping them", async () => {
  const local = new Caveman({ runtime: "/nonexistent/caveman-runtime", model: { baseUrl: "https://example.test", apiKey: "k" } });
  await assert.rejects(
    () => local.run({ agent: defineAgent({ name: "support", instructions: "Help.", skills: [refunds] }), task: "Go" }),
    (error: { code?: string; message?: string }) => error.code === "skills_unsupported" && /runInProcess\(\)/.test(error.message ?? ""),
  );
});

// ---- local runs -------------------------------------------------------------------------------------------------

const MODEL: HarnessModel = {
  id: "claude-sonnet-4-6",
  name: "Claude Sonnet 4.6",
  api: "anthropic-messages",
  provider: "anthropic",
  baseUrl: "https://api.anthropic.com",
  reasoning: false,
  input: ["text"],
  cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  contextWindow: 200000,
  maxTokens: 8192,
} as HarnessModel;

interface Seen {
  /** The system message's text: the prompt prefix. */
  systemPrompt: string;
  /** The tools it declares, by name. */
  tools: Array<string>;
  /** The tool declarations as the model reads them (names, descriptions, schemas). */
  declarations: string;
  results: Array<{ text: string; isError: boolean }>;
}

/** A model that makes `calls` one after another, then answers "Done."; it records what each request carried. */
function scripted(calls: ReadonlyArray<{ name: string; arguments: Record<string, unknown> }>): { stream: HarnessStreamFn; seen: Array<Seen> } {
  const seen: Array<Seen> = [];
  let turn = 0;
  const stream: HarnessStreamFn = (_model, context) => {
    // The harness sends the prompt prefix as the first message: its text, and the tools it declares.
    const messages = (context.messages ?? []) as Array<{ role: string; content?: unknown; toolsAdded?: Array<{ name: string }>; isError?: boolean }>;
    const system = messages.find((m) => m.role === "system");
    seen.push({
      systemPrompt: String(system?.content ?? ""),
      tools: (system?.toolsAdded ?? []).map((t) => t.name),
      declarations: JSON.stringify(system?.toolsAdded ?? []),
      results: messages
        .filter((m) => m.role === "toolResult")
        .map((m) => ({ text: (m.content as Array<{ text?: string }>).map((part) => part.text ?? "").join(""), isError: m.isError === true })),
    });
    const call = calls[turn++];
    const content = call === undefined ? [{ type: "text", text: "Done." }] : [{ type: "toolCall", id: `tc_${turn}`, name: call.name, arguments: call.arguments }];
    const msg = {
      role: "assistant",
      api: MODEL.api,
      provider: MODEL.provider,
      model: MODEL.id,
      content,
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: call === undefined ? "stop" : "toolUse",
      timestamp: Date.now(),
    };
    const events = [
      { type: "start", partial: msg },
      ...(call === undefined
        ? [{ type: "text_delta", contentIndex: 0, delta: "Done.", partial: msg }]
        : [{ type: "toolcall_start", contentIndex: 0, partial: msg }, { type: "toolcall_end", contentIndex: 0, toolCall: content[0], partial: msg }]),
      { type: "done", reason: msg.stopReason, message: msg },
    ];
    return {
      async *[Symbol.asyncIterator]() {
        for (const event of events) yield event;
      },
      result: async () => msg,
    };
  };
  return { stream, seen };
}

test("runInProcess gives the model the skills index and load_skill, which reads only the skill's own files", async () => {
  await withTempAsync(async (dir) => {
    writeFiles(dir, {
      "shipping/SKILL.md": "---\nname: shipping\ndescription: |\n  Use when a parcel\n  is late.\n---\nQuote the carrier estimate. Carriers: carriers/ups.md\n",
      "shipping/carriers/ups.md": "UPS: 60 days.\n",
      "secret.md": "do not read\n",
    });
    const agent = defineAgent({ name: "support", instructions: "Help customers.", skills: [refunds, join(dir, "shipping")] });
    const { stream, seen } = scripted([
      { name: "load_skill", arguments: { name: "refunds" } },
      { name: "load_skill", arguments: { name: "refunds", resource: "policy.md" } },
      { name: "load_skill", arguments: { name: "shipping", resource: "carriers/ups.md" } },
      { name: "load_skill", arguments: { name: "shipping", resource: "../secret.md" } },
      { name: "load_skill", arguments: { name: "refunds", resource: "/etc/passwd" } },
      { name: "load_skill", arguments: { name: "refunds", resource: "nope.md" } },
      { name: "load_skill", arguments: { name: "returns" } },
    ]);
    const result = await runInProcess({ agent, task: "A refund, please.", model: MODEL, stream, loadout: "general", cwd: dir });
    assert.equal(result.text, "Done.");

    const first = seen[0]!;
    assert.ok(first.tools.includes("load_skill"));
    assert.ok(
      first.systemPrompt.endsWith(
        "Help customers.\n\n# Skills\n\nSkills hold instructions for particular tasks. Before a task that a skill's description matches, call load_skill with the skill's name and follow what it returns. A skill's instructions may name other files of the skill: load one with load_skill, giving its path as resource.\n\n- refunds: Use when a customer asks for money back.\n- shipping: Use when a parcel is late.",
      ),
      first.systemPrompt,
    );
    assert.ok(!first.systemPrompt.includes("Read policy.md"), "a skill's body is not in the prompt until it is loaded");
    for (const later of seen) assert.equal(later.systemPrompt, first.systemPrompt, "the prompt prefix stays the same");

    const results = seen.at(-1)!.results;
    assert.equal(results.length, 7);
    assert.deepEqual(results[0], { text: compileAgentDefinition(agent).files["skills/refunds/SKILL.md"], isError: false });
    assert.deepEqual(results[1], { text: "Full refund within 30 days of delivery.\n", isError: false });
    assert.deepEqual(results[2], { text: "UPS: 60 days.\n", isError: false });
    assert.equal(results[3]!.isError, true);
    assert.match(results[3]!.text, /resource must be the path of a file inside the skill shipping/);
    assert.equal(results[4]!.isError, true);
    assert.equal(results[5]!.isError, true);
    assert.match(results[5]!.text, /The skill refunds has no file "nope.md". Its files are: SKILL.md, forms\/claim.md, policy.md/);
    assert.equal(results[6]!.isError, true);
    assert.match(results[6]!.text, /There is no skill named "returns". The skills are: refunds, shipping/);
    assert.ok(!results.some((r) => r.text.includes("do not read")));
  });
});

test("an agent with no skills gets byte-identical instructions and tools", async () => {
  const lookup = tool("lookup_invoice", "Find an invoice", { type: "object", properties: { id: { type: "string" } } }, async () => "paid");
  const agent = defineAgent({ name: "billing", instructions: "  Answer billing questions.\n", tools: [lookup] });

  const surface = inProcessSurface(agent);
  assert.equal(surface.instructions, agent.instructions);
  assert.deepEqual(surface.tools.map((t) => t.name), ["lookup_invoice"]);
  assert.deepEqual(inProcessSurface({ ...agent, skills: [] }).tools.map((t) => t.name), ["lookup_invoice"]);

  const run = async (def: AgentDefinition) => {
    const { stream, seen } = scripted([]);
    await runInProcess({ agent: def, task: "Hi", model: MODEL, stream, loadout: "general" });
    return seen[0]!;
  };
  const withNone = await run(agent);
  assert.deepEqual(await run({ ...agent, skills: [] }), withNone);
  assert.ok(!withNone.tools.includes("load_skill"));
  assert.ok(!withNone.systemPrompt.includes("# Skills"));

  // What runInProcess gave a HarnessSession before skills existed: the agent's instructions and its tools.
  const { stream, seen } = scripted([]);
  const env = new LocalEnv({ cwd: process.cwd() });
  const session = new HarnessSession({
    env,
    loadout: appLoadouts().general,
    model: MODEL,
    stream,
    instructions: agent.instructions,
    tools: [{ name: lookup.name, label: lookup.name, description: lookup.description, parameters: lookup.inputSchema, execute: async () => ({ content: [{ type: "text", text: "" }] }) }],
  });
  try {
    await session.runTurn("Hi");
  } finally {
    await session.close();
    await env.close();
  }
  assert.deepEqual(withNone, seen[0]);
});

test("createInProcessBackend reads skills once and refuses a tool named load_skill", () => {
  assert.throws(
    () => createInProcessBackend({ agent: defineAgent({ name: "support", instructions: "Help.", skills: ["/nonexistent/skills/refunds"] }), model: MODEL, stream: scripted([]).stream }),
    /The skill folder \/nonexistent\/skills\/refunds does not exist/,
  );
  const clash = tool("load_skill", "Mine", { type: "object", properties: {} }, async () => "x");
  assert.throws(() => inProcessSurface(defineAgent({ name: "support", instructions: "Help.", tools: [clash], skills: [refunds] })), /has skills and a custom tool named load_skill/);
  assert.deepEqual(inProcessSurface(defineAgent({ name: "support", instructions: "Help.", tools: [clash] })).tools.map((t) => t.name), ["load_skill"], "without skills the name is free");
  const surface = inProcessSurface(defineAgent({ name: "support", instructions: "Help.", skills: [refunds] }), { disallowed: new Set(["Bash"]) });
  assert.deepEqual(surface.tools.map((t) => t.name), ["load_skill"]);
});
