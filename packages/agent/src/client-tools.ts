// Tools the caller runs: a browser's, an editor's, another framework's. The agent sees them beside its own; a call
// parks the turn until the caller answers with the result.

import { isValidToolName, type JsonSchemaObject } from "./tool.ts";
import { CavemanError, type ClientTool } from "./types.ts";

const MAX_CLIENT_TOOLS = 128;

/** Refuses a caller's tools the agent could not be offered. They come from outside, so nothing about them is assumed. */
export function assertClientTools(tools: ReadonlyArray<ClientTool>): void {
  if (tools.length > MAX_CLIENT_TOOLS) throw new CavemanError("input_invalid", `At most ${MAX_CLIENT_TOOLS} caller tools, not ${tools.length}.`);
  const names = new Set<string>();
  for (const { name, description, input_schema: schema } of tools) {
    if (typeof name !== "string" || !isValidToolName(name)) throw new CavemanError("input_invalid", `Caller tool name ${JSON.stringify(name)} is not a valid tool name.`);
    if (names.has(name)) throw new CavemanError("input_invalid", `Caller tool "${name}" is declared twice.`);
    names.add(name);
    if (typeof description !== "string") throw new CavemanError("input_invalid", `Caller tool "${name}" needs a description.`);
    if (typeof schema !== "object" || schema === null || (schema.type ?? "object") !== "object") {
      throw new CavemanError("input_invalid", `Caller tool "${name}" needs an object schema.`);
    }
  }
}

/** An object schema from whatever a protocol carried: tools that take nothing often come without one. */
export const objectSchema = (schema: unknown): JsonSchemaObject =>
  typeof schema === "object" && schema !== null && !Array.isArray(schema) && Object.keys(schema).length > 0
    ? { type: "object", ...(schema as Record<string, unknown>) }
    : { type: "object", properties: {} };

/** In one order whatever order they came in, so the same tools are the same prompt bytes. */
export const sortedClientTools = (tools: ReadonlyArray<ClientTool>): ReadonlyArray<ClientTool> =>
  [...tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

export const clientToolsKey = (tools: ReadonlyArray<ClientTool>): string =>
  tools.length === 0 ? "" : JSON.stringify(sortedClientTools(tools).map((t) => [t.name, t.description, t.input_schema]));
