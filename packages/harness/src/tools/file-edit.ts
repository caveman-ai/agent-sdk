/**
 * What every tool that changes a file shares: the file is read, changed and written as one step per file, and only text
 * the harness can write back byte for byte is edited.
 */
import { realpath } from "node:fs/promises";
import type { ExecEnv } from "../env/types.ts";

/**
 * The last holder of each file, by path. For the process: a subagent has an env of its own on the same files, and a
 * sandbox takes its id only with its first call. The same path in two containers takes turns too, which costs nothing.
 */
const holders = new Map<string, Promise<void>>();

/** This host's links are resolved; in a container that would cost each edit a round trip, so two names of one file there do not wait on each other. */
const keyOf = async (env: ExecEnv, path: string): Promise<string> => {
  const resolved = env.resolvePath(path);
  return env.id === "local" ? await realpath(resolved).catch(() => resolved) : resolved;
};

async function hold<T>(key: string, work: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  const before = holders.get(key) ?? Promise.resolve();
  const done = Promise.withResolvers<void>();
  const mine = before.then(() => done.promise);
  holders.set(key, mine);
  try {
    await before;
    signal?.throwIfAborted();
    return await work();
  } finally {
    done.resolve();
    if (holders.get(key) === mine) holders.delete(key);
  }
}

/**
 * Runs `work` with these files to itself: calls that run side by side (a parallel batch, a program's Promise.all,
 * subagents) change one file one after another, each on what the last one wrote. A call stopped while it waits never
 * starts. Files are taken in one order, so two calls that share files cannot wait on each other.
 */
export async function withFiles<T>(env: ExecEnv, paths: readonly string[], work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const keys = [...new Set(await Promise.all(paths.map((path) => keyOf(env, path))))].sort();
  const from = (index: number): Promise<T> => (index === keys.length ? work() : hold(keys[index]!, () => from(index + 1), signal));
  return from(0);
}

/**
 * A file's text for an edit that writes the file back. Bytes that are not UTF-8 would come back as other bytes, also in
 * the lines the edit leaves alone, so such a file is refused. A byte order mark stays in the text.
 */
export function editableText(data: Uint8Array, path: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
  } catch {
    throw new Error(`${path} is not UTF-8 text, so editing it here would change its other bytes. Use a shell command that keeps its encoding (perl, or iconv to UTF-8 and back).`);
  }
}
