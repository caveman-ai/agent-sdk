// Skills (the Agent Skills format): instructions an agent loads only when a task needs them. A skill is a folder
// holding SKILL.md (frontmatter `name` and `description`, then the instructions) and any files those instructions
// name. The model sees every skill's name and description up front and calls `load_skill` for the rest, so the
// prompt prefix stays small and the same from turn to turn.
//
// One resolver reads both kinds a definition may list, a `skill()` and a folder's path, with one set of rules, so a
// build, a Cloud publish and a local run hold exactly the same files.

import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

import type { HarnessTool } from "@caveman-ai/harness";
import { parse as parseYaml } from "yaml";

import { CavemanError } from "./types.ts";

/** A skill's name, and its folder's name: no leading or trailing "-" and no "--". The rule the runtime that loads skills applies. */
export const SKILL_NAME = /^(?!.*--)[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
/** The most characters (UTF-16 code units, as the runtime counts them) a skill's description may hold. */
export const SKILL_DESCRIPTION_MAX = 1024;
/** The most bytes a SKILL.md may hold. */
export const SKILL_FILE_MAX_BYTES = 1024 * 1024;
/** The most bytes one file of a build may hold (agent-build.schema.json). */
export const BUILD_FILE_MAX_BYTES = 2 * 1024 * 1024;
/** The most files a build holds besides agent.json (agent-build.schema.json). */
export const BUILD_FILES_MAX = 1000;
/** The most skills one agent may have (agent-build.schema.json). */
export const SKILLS_MAX = 128;
/** The tool a model loads a skill with. */
export const LOAD_SKILL_TOOL = "load_skill";

export interface SkillDefinition {
  /** 1 to 64 lowercase letters, digits and -, starting with a letter or digit. */
  readonly name: string;
  /** What the skill is for and when to use it, at most 1024 characters: the model reads it to decide whether to load the skill. */
  readonly description: string;
  /** What the model reads when it loads the skill: the body of its SKILL.md. */
  readonly instructions: string;
  /** Other text files the instructions name, by their path inside the skill's folder (`policy.md`, `forms/claim.md`). */
  readonly files?: Readonly<Record<string, string>>;
}

/** A checked skill, as `skill()` returns it. */
export interface Skill {
  readonly name: string;
  readonly description: string;
  readonly instructions: string;
  readonly files: Readonly<Record<string, string>>;
}

/** A skill as builds and runs use it: every file of its folder, SKILL.md included. */
export interface ResolvedSkill {
  readonly name: string;
  readonly description: string;
  /** Every file by its path inside the skill's folder, sorted bytewise. */
  readonly files: ReadonlyArray<{ readonly path: string; readonly text: string }>;
}

export const bytewise = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));

const invalid = (message: string) => new CavemanError("skill_invalid", message);

/**
 * A path inside a build or a skill's folder: relative, / between parts, no empty, `.` or `..` part, no backslash and
 * no control character, at most 512 bytes.
 */
export function isContainedPath(path: string): boolean {
  return (
    path.length > 0 &&
    Buffer.byteLength(path) <= 512 &&
    !/[\\\u0000-\u001f\u007f]/.test(path) &&
    path.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  );
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** `bytes` as text; refuses what is not UTF-8 text, as Cloud does (a build holds text files only). */
export function textOf(bytes: Uint8Array, shown: string): string {
  let text: string;
  try {
    text = utf8.decode(bytes);
  } catch {
    throw new CavemanError("build_file_invalid", `${shown} is not UTF-8 text; an agent build holds text files only.`);
  }
  refuseNul(text, shown);
  return text;
}

function refuseNul(text: string, shown: string): void {
  if (text.includes("\0")) throw new CavemanError("build_file_invalid", `${shown} holds a NUL byte; an agent build holds text files only.`);
}

/**
 * Every file under `dir` by its path inside it, sorted bytewise. Refuses symlinks and anything else that is not a
 * folder or a regular file, so nothing outside `dir` can enter.
 */
export function readTextTree(dir: string, shown: string): Array<{ path: string; text: string }> {
  const out: Array<{ path: string; text: string }> = [];
  const walk = (rel: string) => {
    for (const name of readdirSync(rel === "" ? dir : join(dir, rel)).sort(bytewise)) {
      const path = rel === "" ? name : `${rel}/${name}`;
      const where = `${shown}/${path}`;
      const st = lstatSync(join(dir, path));
      if (st.isSymbolicLink()) throw new CavemanError("build_file_invalid", `${where} is a symlink; a build holds only regular files. Copy the file into the folder instead.`);
      if (st.isDirectory()) {
        walk(path);
        continue;
      }
      if (!st.isFile()) throw new CavemanError("build_file_invalid", `${where} is not a regular file.`);
      if (!isContainedPath(path)) throw new CavemanError("build_file_invalid", `${where}: a file's path is at most 512 bytes, with no backslash and no control character. Rename it.`);
      if (st.size > BUILD_FILE_MAX_BYTES) throw new CavemanError("build_file_too_large", `${where} is ${st.size} bytes; a file of a build is at most ${BUILD_FILE_MAX_BYTES} bytes (2 MiB).`);
      if (out.length === BUILD_FILES_MAX) throw new CavemanError("build_too_large", `${shown} holds more than ${BUILD_FILES_MAX} files; a build holds at most ${BUILD_FILES_MAX}.`);
      out.push({ path, text: textOf(readFileSync(join(dir, path)), where) });
    }
  };
  walk("");
  return out.sort((a, b) => bytewise(a.path, b.path));
}

/**
 * The YAML frontmatter at the head of a Markdown file, between a first `---` line and the next one: a map of keys to
 * values (`{}` when empty), or undefined when the file has none.
 */
export function readFrontmatter(text: string, shown: string): Record<string, unknown> | undefined {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  if (!/^---[ \t]*$/.test(lines[0] ?? "")) return undefined;
  const end = lines.findIndex((line, i) => i > 0 && /^---[ \t]*$/.test(line));
  if (end < 0) throw new CavemanError("frontmatter_invalid", `${shown} opens its frontmatter with --- but no later --- line closes it.`);
  let value: unknown;
  try {
    value = parseYaml(lines.slice(1, end).join("\n"), { uniqueKeys: true });
  } catch (error) {
    const why = error instanceof Error ? error.message.split("\n")[0] : String(error);
    throw new CavemanError("frontmatter_invalid", `${shown}: its frontmatter is not valid YAML: ${why}`);
  }
  if (value === null || value === undefined) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new CavemanError("frontmatter_invalid", `${shown}: its frontmatter must be keys and values, such as name: and description:.`);
  return value as Record<string, unknown>;
}

function checkDescription(description: unknown, who: string): string {
  if (typeof description !== "string" || description.length === 0) {
    throw invalid(`${who} needs a description: text saying what the skill is for and when to use it. The model reads it to decide whether to load the skill.`);
  }
  if (description.length > SKILL_DESCRIPTION_MAX) throw invalid(`${who} has a description of ${description.length} characters; the most is ${SKILL_DESCRIPTION_MAX}.`);
  return description;
}

const nameRule = '1 to 64 lowercase letters, digits and "-", starting and ending with a letter or digit, with no "--"';

/**
 * SKILL.md's frontmatter, read the way the runtime that loads skills reads it: the file starts with a `---` line
 * (no byte order mark, nothing else on the line), and the block ends at the next `---` line; line ends may be CRLF.
 * YAML keys appear once and aliases are refused.
 */
function skillFrontmatter(text: string, shown: string): Record<string, unknown> {
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(text.replaceAll("\r\n", "\n"));
  if (match === null) {
    throw invalid(`${shown} must start with a frontmatter block: a first line of exactly ---, then name: and description:, then a line of exactly ---.`);
  }
  let value: unknown;
  try {
    value = parseYaml(match[1]!, { uniqueKeys: true, maxAliasCount: 0 });
  } catch (error) {
    const why = error instanceof Error ? error.message.split("\n")[0] : String(error);
    throw invalid(`${shown}: its frontmatter is not valid YAML: ${why}`);
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalid(`${shown}: its frontmatter must be keys and values, such as name: and description:.`);
  }
  return value as Record<string, unknown>;
}

/**
 * The checks every SKILL.md gets, read from a folder or written from `skill()`: text with no NUL byte, not empty, and
 * at most SKILL_FILE_MAX_BYTES with its frontmatter.
 */
function checkSkillFile(text: string, shown: string): void {
  refuseNul(text, shown);
  const bytes = Buffer.byteLength(text);
  if (bytes === 0) throw invalid(`${shown} is empty; it holds the skill's frontmatter and instructions.`);
  if (bytes > SKILL_FILE_MAX_BYTES) throw invalid(`${shown} is ${bytes} bytes; a SKILL.md is at most ${SKILL_FILE_MAX_BYTES} bytes (1 MiB).`);
}

/** Refuses a custom tool named load_skill on an agent that has skills: that name is the tool its skills load with. */
export function refuseLoadSkillClash(customToolNames: ReadonlyArray<string>, agent: string): void {
  if (customToolNames.includes(LOAD_SKILL_TOOL)) {
    throw new CavemanError("tool_name_reserved", `Agent "${agent}" has skills and a custom tool named ${LOAD_SKILL_TOOL}, the name of the tool its skills load with; rename that tool.`);
  }
}

function checkSkill(definition: SkillDefinition): Skill {
  if (definition === null || typeof definition !== "object") {
    throw invalid("An agent's skills are skill() results or paths of skill folders.");
  }
  const { name } = definition;
  if (typeof name !== "string" || !SKILL_NAME.test(name)) throw invalid(`The skill name ${JSON.stringify(name)} must be ${nameRule}.`);
  const description = checkDescription(definition.description, `The skill "${name}"`);
  if (typeof definition.instructions !== "string" || definition.instructions.trim() === "") throw invalid(`The skill "${name}" needs instructions.`);
  const given = definition.files ?? {};
  if (given === null || typeof given !== "object" || Array.isArray(given)) throw invalid(`The skill "${name}": files maps a path inside the skill to the file's text.`);
  const paths = Object.keys(given).sort(bytewise);
  const files: Record<string, string> = {};
  for (const path of paths) {
    if (!isContainedPath(path)) {
      throw invalid(`The skill "${name}": the file ${JSON.stringify(path)} must stay inside the skill: a relative path with / between folders, no "..", "." or empty part, no backslash and no control character.`);
    }
    if (path.split("/")[0]!.toLowerCase() === "skill.md") throw invalid(`The skill "${name}": SKILL.md is written from its name, description and instructions; give the file ${JSON.stringify(path)} another name.`);
    const parent = paths.find((other) => path.startsWith(`${other}/`));
    if (parent !== undefined) throw invalid(`The skill "${name}": ${JSON.stringify(parent)} is a file, so it cannot also be the folder of ${JSON.stringify(path)}.`);
    const text = given[path];
    if (typeof text !== "string") throw invalid(`The skill "${name}": the file ${JSON.stringify(path)} must be text.`);
    if (text.includes("\0")) throw invalid(`The skill "${name}": the file ${JSON.stringify(path)} holds a NUL character; a skill holds text files only.`);
    if (Buffer.byteLength(text) > BUILD_FILE_MAX_BYTES) throw invalid(`The skill "${name}": the file ${JSON.stringify(path)} is over ${BUILD_FILE_MAX_BYTES} bytes (2 MiB).`);
    files[path] = text;
  }
  const checked: Skill = Object.freeze({ name, description, instructions: definition.instructions, files: Object.freeze(files) });
  checkSkillFile(skillFileText(checked), `The skill "${name}"'s SKILL.md`);
  return checked;
}

/**
 * Declares a skill in code. `name` and `description` become its SKILL.md frontmatter and `instructions` its body;
 * `files` are other files in its folder, which the model loads by path when the instructions name them.
 *
 * ```ts
 * const refunds = skill({
 *   name: "refunds",
 *   description: "Use when a customer asks for money back.",
 *   instructions: "Read policy.md, then check the order's date before you offer a refund.",
 *   files: { "policy.md": "Full refund within 30 days of delivery." },
 * });
 * ```
 */
export function skill(definition: SkillDefinition): Skill {
  return checkSkill(definition);
}

/** The SKILL.md of a skill defined in code: the same bytes for the same skill. */
export function skillFileText(skill: Skill): string {
  return `---\nname: ${JSON.stringify(skill.name)}\ndescription: ${JSON.stringify(skill.description)}\n---\n\n${skill.instructions.trim()}\n`;
}

function inlineSkill(definition: SkillDefinition): ResolvedSkill {
  const checked = checkSkill(definition);
  const files = [{ path: "SKILL.md", text: skillFileText(checked) }, ...Object.entries(checked.files).map(([path, text]) => ({ path, text }))];
  return { name: checked.name, description: checked.description, files: files.sort((a, b) => bytewise(a.path, b.path)) };
}

/**
 * The skill in the folder `dir` (shown in messages as `shown`): every file in it, with SKILL.md's frontmatter
 * naming the folder and describing the skill.
 */
export function readSkillFolder(dir: string, shown: string): ResolvedSkill {
  let st;
  try {
    st = lstatSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    throw new CavemanError("skill_not_found", `The skill folder ${shown} does not exist.`);
  }
  if (st.isSymbolicLink()) throw invalid(`${shown} is a symlink; name the skill's folder itself.`);
  if (!st.isDirectory()) throw invalid(`${shown} is not a folder; a skill is a folder that holds SKILL.md.`);
  const folder = basename(dir);
  if (!SKILL_NAME.test(folder)) throw invalid(`${shown}: a skill's folder name is its name, ${nameRule}. Rename the folder.`);
  const files = readTextTree(dir, shown);
  const main = files.find((file) => file.path === "SKILL.md");
  if (main === undefined) throw invalid(`${shown} holds no SKILL.md; a skill is a folder that holds SKILL.md.`);
  checkSkillFile(main.text, `${shown}/SKILL.md`);
  const front = skillFrontmatter(main.text, `${shown}/SKILL.md`);
  if (front.name === undefined || front.name === null) throw invalid(`${shown}/SKILL.md names no skill: add name: ${folder} to its frontmatter.`);
  if (front.name !== folder) {
    throw invalid(`${shown}/SKILL.md names the skill ${JSON.stringify(front.name)}, but its folder is "${folder}": a skill's name is its folder's name.`);
  }
  const description = checkDescription(front.description, `${shown}/SKILL.md`);
  return { name: folder, description, files };
}

/**
 * The skills an agent lists, checked and read, sorted as a build lists them. A string is a skill folder's path,
 * relative to the current working directory. Refuses a skill listed twice.
 */
export function resolveSkills(entries: ReadonlyArray<Skill | string> | undefined, agent: string): ReadonlyArray<ResolvedSkill> {
  if (entries === undefined) return [];
  if (!Array.isArray(entries)) throw invalid(`Agent "${agent}": skills is a list of skill() results and skill folder paths.`);
  if (entries.length === 0) return [];
  if (entries.length > SKILLS_MAX) throw invalid(`Agent "${agent}" lists ${entries.length} skills; an agent has at most ${SKILLS_MAX}.`);
  const out: Array<ResolvedSkill> = [];
  for (const entry of entries) {
    const resolved = typeof entry === "string" ? readSkillFolder(resolve(entry), entry) : inlineSkill(entry);
    if (out.some((other) => other.name === resolved.name)) throw invalid(`Agent "${agent}" lists the skill "${resolved.name}" twice.`);
    out.push(resolved);
  }
  return out.sort((a, b) => bytewise(`${a.name}/SKILL.md`, `${b.name}/SKILL.md`));
}

/**
 * The skills index a run adds to the agent's instructions: each skill's name and description, and how to load one.
 * The same bytes for the same skills, so the prompt prefix stays cached.
 */
export function skillsIndex(skills: ReadonlyArray<ResolvedSkill>): string {
  return [
    "# Skills",
    "",
    "Skills hold instructions for particular tasks. Before a task that a skill's description matches, call load_skill with the skill's name and follow what it returns. A skill's instructions may name other files of the skill: load one with load_skill, giving its path as resource.",
    "",
    ...skills.map((entry) => `- ${entry.name}: ${entry.description.replace(/\s+/g, " ").trim()}`),
  ].join("\n");
}

/** The `load_skill` tool over `skills`: a skill's SKILL.md, or a file inside its folder. It reads nothing else. */
export function loadSkillTool(skills: ReadonlyArray<ResolvedSkill>): HarnessTool {
  const byName = new Map(skills.map((entry) => [entry.name, new Map(entry.files.map((file) => [file.path, file.text]))]));
  const names = [...byName.keys()].join(", ");
  return {
    name: LOAD_SKILL_TOOL,
    label: LOAD_SKILL_TOOL,
    description: "Load a skill: its instructions (SKILL.md), or, with resource, another file inside the skill's folder.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "The skill's name, from the skills list." },
        resource: { type: "string", description: "A file inside the skill, by its path in the skill's folder, such as policy.md. Omit it to load SKILL.md." },
      },
      required: ["name"],
      additionalProperties: false,
    },
    execute: async (_toolCallId, params: { name?: unknown; resource?: unknown } | undefined) => {
      const name = params?.name;
      const files = typeof name === "string" ? byName.get(name) : undefined;
      if (files === undefined) throw new Error(`There is no skill named ${JSON.stringify(name)}. The skills are: ${names}.`);
      const resource = params?.resource === undefined || params.resource === null || params.resource === "" ? "SKILL.md" : params.resource;
      if (typeof resource !== "string" || !isContainedPath(resource)) {
        throw new Error(`resource must be the path of a file inside the skill ${name}, such as policy.md, with no "..", "." or leading /.`);
      }
      const text = files.get(resource);
      if (text === undefined) throw new Error(`The skill ${name} has no file ${JSON.stringify(resource)}. Its files are: ${[...files.keys()].join(", ")}.`);
      return { content: [{ type: "text", text }], details: { skill: name, resource } };
    },
  };
}
