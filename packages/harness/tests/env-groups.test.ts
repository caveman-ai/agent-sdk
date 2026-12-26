/**
 * LocalEnv process groups: a group is signalled only while it is ours, and a
 * harness that dies without close() still takes its commands with it.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { LocalEnv } from "../src/env/local.ts";

const workdir = () => realpathSync(mkdtempSync(join(tmpdir(), "harness-groups-")));
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function until(check: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((done) => setTimeout(done, 50));
  }
  return check();
}

test("a command's group is dropped once it is empty, so close() never signals a stale id", async () => {
  const env = new LocalEnv({ cwd: workdir() });
  const kills: [number, string | number | undefined][] = [];
  const realKill = process.kill;
  try {
    const plain = await env.exec("echo hi");
    assert.equal(plain.output, "hi\n");
    assert.deepEqual(env.trackedGroups(), [], "an exited command with no children leaves no group behind");

    // A backgrounded child keeps the group alive after the command exits: still ours, still tracked.
    const started = await env.exec("sleep 30 >/dev/null 2>&1 & echo $!");
    const sleeper = Number(started.output.trim());
    assert.ok(alive(sleeper));
    assert.equal(env.trackedGroups().length, 1);
    // Once that child dies, the next probe drops the group (its id is free for the OS to reuse).
    process.kill(sleeper, "SIGKILL");
    assert.ok(await until(() => env.trackedGroups().length === 0, 3_000), "the emptied group was pruned");

    process.kill = ((pid: number, signal?: string | number) => {
      kills.push([pid, signal]);
      return realKill.call(process, pid, signal as NodeJS.Signals);
    }) as typeof process.kill;
    await env.close();
    assert.deepEqual(kills.filter(([pid, signal]) => pid < 0 && signal !== 0), [], "close() sent no group kill");
  } finally {
    process.kill = realKill;
    await env.close();
  }
});

test("close() still kills a live server a finished command left behind", async () => {
  const env = new LocalEnv({ cwd: workdir() });
  try {
    const started = await env.exec("sleep 30 >/dev/null 2>&1 & echo $!");
    const sleeper = Number(started.output.trim());
    assert.ok(alive(sleeper));
    await env.close();
    assert.equal(alive(sleeper), false, "orphaned process is gone before close() resolves");
  } finally {
    await env.close();
  }
});

test("a harness killed without close() leaves nothing running: the reaper kills its groups", async () => {
  const local = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "env", "local.ts");
  const script = `
    import { LocalEnv } from ${JSON.stringify(local)};
    const env = new LocalEnv({ cwd: ${JSON.stringify(workdir())} });
    const left = await env.exec("sleep 60 >/dev/null 2>&1 & echo $!");
    const running = await env.exec("echo $$; exec sleep 60", { yieldMs: 300 });
    console.log(JSON.stringify({ left: Number(left.output.trim()), running: Number(running.output.trim()), reaper: env.reaperPid() }));
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
  const pids = await new Promise<{ left: number; running: number; reaper: number }>((done, fail) => {
    let out = "";
    child.stdout.on("data", (chunk) => {
      out += chunk;
      if (out.includes("\n")) done(JSON.parse(out));
    });
    child.once("exit", (code) => fail(new Error(`child exited ${code} before reporting: ${out}`)));
  });
  try {
    assert.ok(alive(pids.left) && alive(pids.running) && alive(pids.reaper));
    child.kill("SIGKILL");
    assert.ok(await until(() => !alive(pids.left) && !alive(pids.running), 3_000), "both the leftover and the running command died with the harness");
    assert.ok(await until(() => !alive(pids.reaper), 2_000), "the reaper exits after its sweep");
  } finally {
    child.kill("SIGKILL");
    for (const pid of [pids.left, pids.running]) if (alive(pid)) process.kill(pid, "SIGKILL");
  }
});

test("a command started with an already-aborted signal is killed at once", async () => {
  const env = new LocalEnv({ cwd: workdir() });
  try {
    const abort = new AbortController();
    abort.abort();
    const started = Date.now();
    const run = await env.exec("sleep 20", { signal: abort.signal });
    assert.ok(Date.now() - started < 3_000);
    assert.equal(run.killed, true);
    assert.equal(run.exitCode, null);
  } finally {
    await env.close();
  }
});

test("a process that left the command's group logs on while the env is open, and ends as it logs once the env is closed", async () => {
  const cwd = workdir();
  const env = new LocalEnv({ cwd });
  const detached = `const { spawn } = require("node:child_process"); const child = spawn("/bin/sh", ["-c", "while :; do echo line; sleep 0.1; done"], { detached: true, stdio: ["ignore", "inherit", "inherit"] }); console.log(child.pid); child.unref();`;
  const run = await env.exec(`${JSON.stringify(process.execPath)} -e '${detached}'`);
  const pid = Number(/^\d+$/mu.exec(run.output)?.[0]); // the child's own lines may come first
  assert.ok(pid > 0, run.output);
  try {
    await new Promise((done) => setTimeout(done, 700));
    assert.ok(alive(pid), "its log is read");
    await env.close();
    assert.ok(await until(() => !alive(pid), 5_000), "nobody reads it any more");
  } finally {
    if (alive(pid)) process.kill(pid, "SIGKILL");
  }

  // The same when its command still runs as the env closes: its pipes are given up only after that.
  const running = new LocalEnv({ cwd });
  const yielded = await running.exec(`${JSON.stringify(process.execPath)} -e '${detached}'; sleep 30`, { yieldMs: 700 });
  const other = Number(/^\d+$/mu.exec(yielded.output)?.[0]);
  try {
    assert.ok(yielded.running && alive(other), yielded.output);
    await running.close();
    assert.ok(await until(() => !alive(other), 5_000));
  } finally {
    if (alive(other)) process.kill(other, "SIGKILL");
  }
});

test("onBackground names what is still at work: a yielded command, a server left behind; nothing for a pipeline or an internal command", async () => {
  const seen: string[][] = [];
  const env = new LocalEnv({ cwd: mkdtempSync(join(tmpdir(), "harness-groups-")), onBackground: (running) => seen.push(running.map((item) => `${item.id} ${item.command}`)) });
  try {
    await env.exec("echo a | cat; echo b");
    await env.exec("sleep 1", { background: true, internal: true });
    assert.deepEqual(seen, []);
    const yielded = await env.exec("sleep 30", { yieldMs: 20 });
    assert.deepEqual(seen.splice(0), [[`${yielded.handle} sleep 30`]]);
    await env.kill(yielded.handle!);
    assert.deepEqual(seen.splice(0), [[]]);
    await env.exec("sleep 2.5 & echo up");
    assert.ok(await until(() => seen.length === 1, 3_000), "reported once a probe finds it");
    assert.deepEqual(seen.splice(0), [["p3 sleep 2.5 & echo up"]]);
    assert.ok(await until(() => seen.length === 1, 5_000), "and once it is gone");
    assert.deepEqual(seen.splice(0), [[]]);
    // A command left at its yield whose shell then ends with a server behind it: one entry, no gap.
    const starting = await env.exec("sleep 0.3; sleep 2.5 & echo up", { yieldMs: 20 });
    assert.equal((await env.wait(starting.handle!, 5_000)).running, false);
    assert.deepEqual(seen.splice(0), [["p4 sleep 0.3; sleep 2.5 & echo up"]]);
    assert.ok(await until(() => seen.length === 1, 5_000));
    assert.deepEqual(seen.splice(0), [[]]);
    await env.exec("sleep 30", { background: true });
    seen.length = 0;
  } finally {
    await env.close();
  }
  assert.deepEqual(seen, [[]], "a closed env runs nothing");
  // A command whose call returns only once the env has closed is not listed after that.
  await env.exec("sleep 0.2", { background: true });
  assert.deepEqual(seen, [[]]);
});
