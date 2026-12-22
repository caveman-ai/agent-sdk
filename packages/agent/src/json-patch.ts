// RFC 6902 JSON Patch over plain JSON values, without mutating its input.

import { CavemanError } from "./types.ts";

type Container = Record<string, unknown> | unknown[];

const fail = (why: string): never => {
  throw new CavemanError("patch_invalid", `JSON Patch: ${why}.`);
};

const keysOf = (pointer: unknown): ReadonlyArray<string> => {
  if (pointer === "") return [];
  if (typeof pointer !== "string" || !pointer.startsWith("/")) return fail(`${JSON.stringify(pointer)} is not a pointer`);
  return pointer.slice(1).split("/").map((key) => key.replaceAll("~1", "/").replaceAll("~0", "~"));
};

const has = (holder: Container, key: string): boolean =>
  Array.isArray(holder) ? /^(?:0|[1-9]\d*)$/.test(key) && Number(key) < holder.length : Object.hasOwn(holder, key);

const step = (value: unknown, key: string, pointer: unknown): unknown =>
  typeof value === "object" && value !== null && has(value as Container, key) ? (value as Record<string, unknown>)[key] : fail(`nothing at ${String(pointer)}`);

const read = (root: unknown, pointer: unknown): unknown => keysOf(pointer).reduce((value, key) => step(value, key, pointer), root);

function write(root: unknown, op: "add" | "remove" | "replace", pointer: unknown, value?: unknown): unknown {
  const keys = keysOf(pointer);
  const key = keys.at(-1);
  if (key === undefined) return op === "remove" ? undefined : value;
  const holder = keys.slice(0, -1).reduce((at, name) => step(at, name, pointer), root);
  if (typeof holder !== "object" || holder === null) return fail(`nothing at ${String(pointer)}`);
  if (op !== "add" && !has(holder as Container, key)) return fail(`nothing at ${String(pointer)}`);
  if (Array.isArray(holder)) {
    if (op === "replace") holder[Number(key)] = value;
    else if (op === "remove") holder.splice(Number(key), 1);
    else if (key === "-" || key === String(holder.length) || has(holder, key)) holder.splice(key === "-" ? holder.length : Number(key), 0, value);
    else fail(`nothing at ${String(pointer)}`);
  } else if (op === "remove") delete (holder as Record<string, unknown>)[key];
  // A plain assignment to `__proto__` would change the object's prototype instead of its content.
  else Object.defineProperty(holder, key, { value, writable: true, enumerable: true, configurable: true });
  return root;
}

const same = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) return false;
  const [left, right] = [Object.keys(a), Object.keys(b)];
  return left.length === right.length && left.every((key) => Object.hasOwn(b, key) && same((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
};

/** `value` with `patch` applied: all of it, or a thrown `patch_invalid` and none. */
export function applyJsonPatch(value: unknown, patch: unknown): unknown {
  if (!Array.isArray(patch)) return fail("not a list of operations");
  let root = structuredClone(value);
  for (const operation of patch) {
    switch (operation?.op) {
      case "add":
      case "replace":
        root = write(root, operation.op, operation.path, structuredClone(operation.value));
        break;
      case "remove":
        root = write(root, "remove", operation.path);
        break;
      case "copy":
        root = write(root, "add", operation.path, structuredClone(read(root, operation.from)));
        break;
      case "move": {
        const moved = read(root, operation.from);
        root = write(write(root, "remove", operation.from), "add", operation.path, moved);
        break;
      }
      case "test":
        if (!same(read(root, operation.path), operation.value)) fail(`${String(operation.path)} is not what the patch expects`);
        break;
      default:
        fail(`unknown operation ${JSON.stringify(operation?.op)}`);
    }
  }
  return root;
}
