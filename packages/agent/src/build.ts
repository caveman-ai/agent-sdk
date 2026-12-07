// Agent builds: the folder Caveman Cloud stores as one agent version, described by agent.json, a manifest of the open
// contract `caveman.agent.build.v1` (@caveman-ai/protocol/schemas/agent-build.schema.json). A build holds AGENT.md
// (the agent file), skills/<name>/ (SKILL.md and the files it names), agents/<name>/ (subagents, each with its
// AGENT.md) and evals/*.eval.{json,yaml,yml}. agent.json lists every other file with its SHA-256 and size, sorted
// bytewise by path, so the build's digest is the SHA-256 of agent.json. The same input always gives the same bytes:
// no timestamps, no absolute paths and no commit enter it.
//
// An agent defined in code and an agent folder go through one derivation: compiling a definition writes its files,
// then reads them as a folder's would be read, so a folder holding those files compiles to the same digest.

import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join, resolve } from "node:path";

import { Ajv2020, type ErrorObject, type ValidateFunction } from "ajv/dist/2020.js";

import { agentFileText, type AgentDefinition } from "./agent.ts";
import {
  BUILD_FILE_MAX_BYTES,
  BUILD_FILES_MAX,
  bytewise,
  isContainedPath,
  readFrontmatter,
  readSkillFolder,
  readTextTree,
  refuseLoadSkillClash,
  resolveSkills,
  SKILLS_MAX,
  textOf,
  type ResolvedSkill,
} from "./skill.ts";
import { CavemanError } from "./types.ts";

export const AGENT_BUILD_SCHEMA = "caveman.agent.build.v1";

export interface AgentBuildFile {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

/** A tool as agent.json lists it: a built-in tool by name, or a tool the session's caller answers. */
export type AgentBuildTool =
  | { readonly name: string; readonly kind: "builtin" }
  | { readonly name: string; readonly kind: "caller"; readonly description: string; readonly input_schema: Readonly<Record<string, unknown>> };

/** agent.json: the manifest of a `caveman.agent.build.v1` build. Keys appear in this order. */
export interface AgentBuildManifest {
  readonly schema: typeof AGENT_BUILD_SCHEMA;
  readonly name: string;
  readonly description?: string;
  readonly loop: { readonly kind: "managed"; readonly engine?: "caveman" | "claude-agent" | "codex" };
  readonly model?: string;
  readonly sandbox: { readonly tier: "none" | "code" | "linux" };
  readonly tools?: ReadonlyArray<AgentBuildTool>;
  readonly skills?: ReadonlyArray<{ readonly name: string; readonly path: string }>;
  readonly subagents?: ReadonlyArray<Readonly<Record<string, unknown>>>;
  readonly evals?: ReadonlyArray<{ readonly name: string; readonly path: string }>;
  readonly secrets?: ReadonlyArray<string>;
  readonly connectors?: Readonly<Record<string, unknown>>;
  readonly budgets?: Readonly<Record<string, unknown>>;
  readonly drives?: Readonly<Record<string, unknown>>;
  readonly output_schema?: Readonly<Record<string, unknown>>;
  readonly schedules?: Readonly<Record<string, unknown>>;
  readonly channels?: Readonly<Record<string, unknown>>;
  /** Every file of the build but agent.json, sorted bytewise by path. */
  readonly files: ReadonlyArray<AgentBuildFile>;
}

export interface AgentBuildResult {
  readonly manifest: AgentBuildManifest;
  /** agent.json's text. */
  readonly manifestJson: string;
  /** The build's digest: the SHA-256 of agent.json. */
  readonly digest: string;
  /** Bytes of every file but agent.json. */
  readonly totalBytes: number;
  /** The build as Cloud takes it (`build: { files }`): every file's text by path, agent.json first. */
  readonly files: Readonly<Record<string, string>>;
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const TOOL = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const SECRET = /^[A-Z][A-Z0-9_]{0,63}$/;
const CONNECTOR = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const EVAL = /^(.+)\.eval\.(json|yaml|yml)$/;
const CODE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py)$/;
const ENGINES = ["caveman", "claude-agent", "codex"] as const;
/** The most subagents and evals a build lists (agent-build.schema.json). */
const MAX_SUBAGENTS = 64;
const MAX_EVALS = 256;

const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
const invalid = (message: string) => new CavemanError("build_invalid", message);
const isMap = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const characters = (text: string) => [...text].length;

type BuildText = { readonly path: string; readonly text: string };
type Fields = Omit<AgentBuildManifest, "schema" | "name" | "skills" | "evals" | "files"> & { readonly name?: string };

/** The part of agent.json AGENT.md's frontmatter gives, each value checked against the contract. */
function agentFields(text: string, shown: string): Fields {
  const front = readFrontmatter(text, shown) ?? {};
  const value = (key: string) => (front[key] === null ? undefined : front[key]);
  const string = (key: string, ok: (v: string) => boolean, rule: string): string | undefined => {
    const v = value(key);
    if (v === undefined) return undefined;
    if (typeof v !== "string" || !ok(v)) throw invalid(`${shown}: ${key} must be ${rule}.`);
    return v;
  };
  const name = string("name", (v) => NAME.test(v), '1 to 100 letters, digits, ".", "_" or "-", starting with a letter or digit');
  const description = string("description", (v) => characters(v) <= 500, "text of at most 500 characters");
  const engine = string("engine", (v) => (ENGINES as ReadonlyArray<string>).includes(v), "caveman, claude-agent or codex") as AgentBuildManifest["loop"]["engine"];
  const model = string("model", (v) => v.length >= 1 && characters(v) <= 200, "a model id or class of 1 to 200 characters");
  const computer = string("computer", (v) => v.length > 0, "text, such as none, readonly or full");
  const map = (key: string, rule: string) => {
    const v = value(key);
    if (v === undefined) return undefined;
    if (!isMap(v)) throw invalid(`${shown}: ${key} must be ${rule}.`);
    return v;
  };

  const tools: Array<AgentBuildTool> = [];
  const listed = value("tools");
  if (listed !== undefined) {
    if (!Array.isArray(listed)) throw invalid(`${shown}: tools must be a list, such as [Read, Grep], or a list of custom tools.`);
    for (const entry of listed) {
      let item: AgentBuildTool;
      if (typeof entry === "string") {
        if (!TOOL.test(entry)) throw invalid(`${shown}: the tool ${JSON.stringify(entry)} must be 1 to 64 letters, digits, "_" or "-", starting with a letter.`);
        item = { name: entry, kind: "builtin" };
      } else if (isMap(entry) && entry.type === "custom") {
        const { name: toolName, description: what, input_schema: schema } = entry;
        if (typeof toolName !== "string" || !TOOL.test(toolName)) throw invalid(`${shown}: a custom tool's name must be 1 to 64 letters, digits, "_" or "-", starting with a letter.`);
        if (typeof what !== "string" || what.length === 0 || characters(what) > 4000) throw invalid(`${shown}: the custom tool ${toolName} needs a description of 1 to 4000 characters.`);
        if (!isMap(schema)) throw invalid(`${shown}: the custom tool ${toolName} needs an input_schema: a JSON Schema object.`);
        item = { name: toolName, kind: "caller", description: what, input_schema: schema };
      } else {
        throw invalid(`${shown}: a tool is a built-in tool's name or {type: custom, name, description, input_schema}.`);
      }
      if (tools.some((other) => other.name === item.name)) throw invalid(`${shown}: the tool ${item.name} is listed twice.`);
      tools.push(item);
    }
  }

  let secrets: Array<string> | undefined;
  const named = value("secrets");
  if (named !== undefined) {
    if (!Array.isArray(named) || named.length > 64) throw invalid(`${shown}: secrets must be a list of at most 64 names, such as [STRIPE_API_KEY].`);
    secrets = [];
    for (const secret of named) {
      if (typeof secret !== "string" || !SECRET.test(secret)) throw invalid(`${shown}: the secret ${JSON.stringify(secret)} must be 1 to 64 capital letters, digits or "_", starting with a letter.`);
      if (secrets.includes(secret)) throw invalid(`${shown}: the secret ${secret} is listed twice.`);
      secrets.push(secret);
    }
  }

  // A list of connector names is the map with each name's entry empty; agent.json always holds the map.
  let connectors: Record<string, unknown> | undefined;
  const given = value("connectors");
  if (given !== undefined) {
    const entries: Array<[unknown, unknown]> = Array.isArray(given) ? given.map((item) => [item, {}]) : isMap(given) ? Object.entries(given) : [];
    if (!Array.isArray(given) && !isMap(given)) throw invalid(`${shown}: connectors must be a list of names, such as [linear], or a map from a name to what it may use.`);
    connectors = {};
    for (const [connector, entry] of entries) {
      if (typeof connector !== "string" || connector.length > 32 || !CONNECTOR.test(connector)) {
        throw invalid(`${shown}: the connector ${JSON.stringify(connector)} must be lowercase letters, digits and single hyphens, a letter first, at most 32 characters.`);
      }
      if (Object.hasOwn(connectors, connector)) throw invalid(`${shown}: the connector ${connector} is listed twice.`);
      if (entry !== null && !isMap(entry)) throw invalid(`${shown}: the connector ${connector} takes a map of what it may use, such as {tools: [list_issues]}, or nothing.`);
      connectors[connector] = entry ?? {};
    }
  }

  const subagents = value("subagents");
  if (subagents !== undefined && (!Array.isArray(subagents) || !subagents.every(isMap))) throw invalid(`${shown}: subagents must be a list of {name, deployment} delegations.`);

  const budgets = map("budgets", "a map, such as {tools: 6000}");
  const drives = map("drives", "a map from a mount path to a drive, such as {/kb: support-kb}");
  const outputSchema = map("output_schema", "a JSON Schema object");
  const schedules = map("schedules", "a map from a schedule's name to {cron, task}");
  const channels = map("channels", "a map from a channel (slack, github, webhook, ...) to its settings");
  const tier = computer === "none" ? "none" : computer === "code" ? "code" : "linux";
  return {
    ...(name === undefined ? {} : { name }),
    ...(description ? { description } : {}),
    loop: { kind: "managed", ...(engine === undefined ? {} : { engine }) },
    ...(model === undefined ? {} : { model }),
    sandbox: { tier },
    ...(tools.length === 0 ? {} : { tools }),
    ...(subagents === undefined || subagents.length === 0 ? {} : { subagents: subagents as ReadonlyArray<Record<string, unknown>> }),
    ...(secrets === undefined || secrets.length === 0 ? {} : { secrets }),
    ...(connectors === undefined ? {} : { connectors }),
    ...(budgets === undefined ? {} : { budgets }),
    ...(drives === undefined ? {} : { drives }),
    ...(outputSchema === undefined ? {} : { output_schema: outputSchema }),
    ...(schedules === undefined ? {} : { schedules }),
    ...(channels === undefined ? {} : { channels }),
  };
}

let validateManifest: ValidateFunction | undefined;

/** A JSON pointer into agent.json as a field path: `/connectors/linear/tools` is `connectors.linear.tools`. */
function fieldOf(pointer: string): string {
  const path = pointer
    .split("/")
    .slice(1)
    .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"))
    .map((part) => (/^\d+$/.test(part) ? `[${part}]` : /^[A-Za-z_][A-Za-z0-9_-]*$/.test(part) ? `.${part}` : `[${JSON.stringify(part)}]`))
    .join("");
  return path.startsWith(".") ? path.slice(1) : path;
}

/**
 * Refuses agent.json unless it matches the contract's schema, as @caveman-ai/protocol ships it: Caveman Cloud
 * refuses such a build at upload, so it is refused here first, by the field that breaks it.
 */
function checkManifest(manifest: AgentBuildManifest): void {
  validateManifest ??= new Ajv2020({ strict: false, allErrors: true }).compile(
    createRequire(import.meta.url)("@caveman-ai/protocol/schemas/agent-build.schema.json") as object,
  );
  if (validateManifest(manifest)) return;
  // The deepest error names the field; oneOf and if/then add their own summaries at its parents.
  const depth = (error: ErrorObject) => error.instancePath.split("/").length;
  const worst = (validateManifest.errors ?? []).reduce<ErrorObject | undefined>((a, b) => (a === undefined || depth(b) > depth(a) ? b : a), undefined);
  if (worst === undefined) throw invalid("agent.json does not match agent-build.schema.json.");
  const field = fieldOf(worst.instancePath);
  const extra = (worst.params as { additionalProperty?: string }).additionalProperty;
  const why = extra === undefined ? worst.message : `has the key ${JSON.stringify(extra)}, which the contract does not name`;
  throw invalid(`agent.json: ${field === "" ? "the manifest" : field} ${why} (agent-build.schema.json).`);
}

/** The build of `agentFile` and the folders around it: agent.json, its digest, and every file. */
function assemble(
  agentFile: string,
  fallbackName: string,
  skills: ReadonlyArray<ResolvedSkill>,
  subagents: ReadonlyArray<{ readonly name: string; readonly files: ReadonlyArray<BuildText> }>,
  evals: ReadonlyArray<BuildText>,
): AgentBuildResult {
  if (agentFile.trim() === "") throw invalid("AGENT.md is empty: it holds the agent's instructions.");
  if (skills.length > SKILLS_MAX) throw invalid(`The build has ${skills.length} skills; the most is ${SKILLS_MAX}.`);
  // agent.json lists skills in the order of their SKILL.md paths, as its files are.
  skills = [...skills].sort((a, b) => bytewise(`${a.name}/SKILL.md`, `${b.name}/SKILL.md`));
  const fields = agentFields(agentFile, "AGENT.md");
  const name = fields.name ?? fallbackName;
  if (!NAME.test(name)) {
    throw invalid(`The agent's name would be ${JSON.stringify(name)}, which is not one: name it in AGENT.md's frontmatter (name: ...), 1 to 100 letters, digits, ".", "_" or "-".`);
  }
  if (skills.length > 0) refuseLoadSkillClash((fields.tools ?? []).flatMap((tool) => (tool.kind === "caller" ? [tool.name] : [])), name);
  const texts: Array<BuildText> = [
    { path: "AGENT.md", text: agentFile },
    ...skills.flatMap((entry) => entry.files.map((file) => ({ path: `skills/${entry.name}/${file.path}`, text: file.text }))),
    ...subagents.flatMap((entry) => entry.files.map((file) => ({ path: `agents/${entry.name}/${file.path}`, text: file.text }))),
    ...evals,
  ].sort((a, b) => bytewise(a.path, b.path));
  if (texts.length > BUILD_FILES_MAX) throw invalid(`The build has ${texts.length} files; the most is ${BUILD_FILES_MAX} besides agent.json.`);

  let totalBytes = 0;
  const files = texts.map(({ path, text }) => {
    if (!isContainedPath(path)) throw invalid(`${path}: a build's paths are at most 512 bytes, with no backslash and no control character. Rename it.`);
    const bytes = Buffer.from(text, "utf8");
    if (bytes.byteLength > BUILD_FILE_MAX_BYTES) throw invalid(`${path} is ${bytes.byteLength} bytes; a file of a build is at most ${BUILD_FILE_MAX_BYTES} bytes (2 MiB).`);
    totalBytes += bytes.byteLength;
    return { path, sha256: sha256(bytes), bytes: bytes.byteLength };
  });

  const allSubagents = [...subagents.map((entry) => ({ name: entry.name, path: `agents/${entry.name}/AGENT.md` })), ...(fields.subagents ?? [])];
  if (allSubagents.length > MAX_SUBAGENTS) throw invalid(`The build has ${allSubagents.length} subagents; the most is ${MAX_SUBAGENTS}.`);
  const evalEntries = evals.map((entry) => ({ name: EVAL.exec(entry.path.slice("evals/".length))![1]!, path: entry.path }));
  if (evalEntries.length > MAX_EVALS) throw invalid(`The build has ${evalEntries.length} evals; the most is ${MAX_EVALS}.`);
  const tooLong = evalEntries.find((entry) => characters(entry.name) > 200);
  if (tooLong !== undefined) throw invalid(`${tooLong.path}: an eval's name (its file name) is at most 200 characters.`);

  const manifest: AgentBuildManifest = {
    schema: AGENT_BUILD_SCHEMA,
    name,
    ...(fields.description === undefined ? {} : { description: fields.description }),
    loop: fields.loop,
    ...(fields.model === undefined ? {} : { model: fields.model }),
    sandbox: fields.sandbox,
    ...(fields.tools === undefined ? {} : { tools: fields.tools }),
    ...(skills.length === 0 ? {} : { skills: skills.map((entry) => ({ name: entry.name, path: `skills/${entry.name}/SKILL.md` })) }),
    ...(allSubagents.length === 0 ? {} : { subagents: allSubagents }),
    ...(evalEntries.length === 0 ? {} : { evals: evalEntries }),
    ...(fields.secrets === undefined ? {} : { secrets: fields.secrets }),
    ...(fields.connectors === undefined ? {} : { connectors: fields.connectors }),
    ...(fields.budgets === undefined ? {} : { budgets: fields.budgets }),
    ...(fields.drives === undefined ? {} : { drives: fields.drives }),
    ...(fields.output_schema === undefined ? {} : { output_schema: fields.output_schema }),
    ...(fields.schedules === undefined ? {} : { schedules: fields.schedules }),
    ...(fields.channels === undefined ? {} : { channels: fields.channels }),
    files,
  };
  checkManifest(manifest);
  const manifestJson = JSON.stringify(manifest, null, 2) + "\n";
  return {
    manifest,
    manifestJson,
    digest: sha256(manifestJson),
    totalBytes,
    files: Object.freeze(Object.fromEntries([["agent.json", manifestJson], ...texts.map(({ path, text }) => [path, text])])),
  };
}

/**
 * Compiles an agent defined in code to a `caveman.agent.build.v1` build: AGENT.md (its agent file), and for each
 * skill `skills/<name>/SKILL.md` and the skill's files. The same definition always gives the same bytes and digest.
 */
export function compileAgentDefinition(def: AgentDefinition): AgentBuildResult {
  const agentFile = agentFileText(def);
  const name = def.name ?? "agent";
  return assemble(agentFile, name, resolveSkills(def.skills, name), [], []);
}

/**
 * Compiles an agent folder to a `caveman.agent.build.v1` build. The build holds AGENT.md; every folder under skills/
 * that holds a SKILL.md (whose frontmatter names the folder); every folder under agents/ that holds an AGENT.md; and
 * evals/*.eval.{json,yaml,yml}. Anything else in the folder is not part of the build. Symlinks and files that are not
 * UTF-8 text are refused.
 */
export function compileAgentFolder(dirPath: string): AgentBuildResult {
  const root = resolve(dirPath);
  // Only a path that is not there is missing: any other failure (no permission, say) stops the build, so nothing is
  // left out of it unseen.
  const kind = (path: string) => {
    try {
      const st = lstatSync(path === "" ? root : join(root, path));
      return st.isSymbolicLink() ? "link" : st.isDirectory() ? "folder" : st.isFile() ? "file" : "other";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "none";
      throw error;
    }
  };
  const refuseLink = (path: string) => {
    if (kind(path) === "link") throw invalid(`${path} is a symlink; a build holds only regular files. Copy it into the folder instead.`);
  };
  const children = (path: string) => (kind(path) === "folder" ? readdirSync(join(root, path)).sort(bytewise) : []);

  if (kind("") !== "folder") throw invalid(kind("") === "none" ? `${root} does not exist.` : `${root} is not a folder; name the folder that holds AGENT.md.`);
  if (kind("AGENT.md") !== "file") throw invalid(kind("AGENT.md") === "none" ? `Missing AGENT.md in ${root}` : "AGENT.md must be a regular file: the agent file.");
  if (lstatSync(join(root, "AGENT.md")).size > BUILD_FILE_MAX_BYTES) throw invalid(`AGENT.md is over ${BUILD_FILE_MAX_BYTES} bytes (2 MiB).`);
  const agentFile = textOf(readFileSync(join(root, "AGENT.md")), "AGENT.md");

  const skills: Array<ResolvedSkill> = [];
  refuseLink("skills");
  for (const name of children("skills")) {
    const path = `skills/${name}`;
    refuseLink(path);
    if (kind(path) === "folder" && kind(`${path}/SKILL.md`) !== "none") skills.push(readSkillFolder(join(root, path), path));
  }

  const subagents: Array<{ name: string; files: ReadonlyArray<BuildText> }> = [];
  refuseLink("agents");
  for (const name of children("agents")) {
    const path = `agents/${name}`;
    refuseLink(path);
    if (kind(path) !== "folder" || kind(`${path}/AGENT.md`) === "none") continue;
    refuseLink(`${path}/AGENT.md`);
    if (kind(`${path}/AGENT.md`) !== "file") throw invalid(`${path}/AGENT.md must be a regular file: the subagent's agent file.`);
    if (!NAME.test(name)) throw invalid(`${path}/: a subagent's folder name is its name: 1 to 100 letters, digits, ".", "_" or "-". Rename the folder.`);
    subagents.push({ name, files: readTextTree(join(root, path), path) });
  }

  const evals: Array<BuildText> = [];
  refuseLink("evals");
  for (const name of children("evals")) {
    const path = `evals/${name}`;
    refuseLink(path);
    if (kind(path) !== "file" || !EVAL.test(name)) continue;
    if (lstatSync(join(root, path)).size > BUILD_FILE_MAX_BYTES) throw invalid(`${path} is over ${BUILD_FILE_MAX_BYTES} bytes (2 MiB).`);
    evals.push({ path, text: textOf(readFileSync(join(root, path)), path) });
  }

  // Code anywhere under tools/ is a code tool, which runs in Cloud's interpreter sandbox. Building one is cvm's to do:
  // refusing it here beats a build that silently lacks the tool. A symlink there could hide one, so it is refused too.
  const findCode = (path: string): string | undefined => {
    refuseLink(path);
    for (const name of children(path)) {
      const child = `${path}/${name}`;
      refuseLink(child);
      const found = kind(child) === "folder" ? findCode(child) : CODE.test(name) ? child : undefined;
      if (found !== undefined) return found;
    }
    return undefined;
  };
  const code = findCode("tools");
  if (code !== undefined) throw invalid(`${code} is a code tool, which compileAgentFolder does not build. Build this folder with cvm agent build.`);

  return assemble(agentFile, basename(root), skills, subagents, evals);
}
