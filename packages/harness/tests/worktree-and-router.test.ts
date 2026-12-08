import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorktreeEnv, compactionThreshold, createParetoRouter } from "../dist/lib.mjs";

function makeTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "caveman-wt-test-"));
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  writeFileSync(join(dir, "app.txt"), "v1\n");
  execFileSync("git", ["add", "app.txt"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: dir, stdio: "ignore" });
  return dir;
}

test("WorktreeEnv isolates branch, captures tracked+untracked checkpoints, and rolls back cleanly", async () => {
  const repo = makeTempRepo();
  let env: WorktreeEnv | undefined;
  try {
    env = await WorktreeEnv.create({ repoPath: repo, branch: "agent/test-ckpt", deleteBranchOnClose: true });
    assert.notEqual(env.cwd, repo);
    assert.equal(readFileSync(join(env.cwd, "app.txt"), "utf8"), "v1\n");

    const ckpt1 = await env.createCheckpoint("before-edit");
    await env.writeFile("app.txt", "v2\n");
    await env.writeFile("extra.txt", "untracked-file\n");

    const diff = await env.diff();
    assert.match(diff, /-v1/);
    assert.match(diff, /\+v2/);
    assert.equal(readFileSync(join(repo, "app.txt"), "utf8"), "v1\n", "main repo stays untouched");

    const ckpt2 = await env.createCheckpoint("after-edit");
    assert.equal(env.listCheckpoints().length, 2);

    await env.rollback(ckpt1.id);
    assert.equal(readFileSync(join(env.cwd, "app.txt"), "utf8"), "v1\n");
    assert.equal(existsSync(join(env.cwd, "extra.txt")), false, "untracked file removed on rollback");

    await env.rollback(ckpt2.id);
    assert.equal(readFileSync(join(env.cwd, "app.txt"), "utf8"), "v2\n");
    assert.equal(readFileSync(join(env.cwd, "extra.txt"), "utf8"), "untracked-file\n");
  } finally {
    await env?.close();
    rmSync(repo, { recursive: true, force: true });
  }
});

test("WorktreeEnv rejects unsafe git refs", async () => {
  const repo = makeTempRepo();
  try {
    await assert.rejects(
      () => WorktreeEnv.create({ repoPath: repo, branch: "--evil" }),
      /Invalid git branch/,
    );
    await assert.rejects(
      () => WorktreeEnv.create({ repoPath: repo, baseRef: "HEAD;rm -rf /" }),
      /Invalid git baseRef/,
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("createParetoRouter classifies complexity, preserves prompt-cache stickiness, escalates on retry, and fails open on remote timeout", async () => {
  const candidates = [
    { model: "anthropic/claude-haiku-4-5", tier: "fast" as const, inputCostPerM: 0.8, outputCostPerM: 4, qualityScore: 0.78 },
    { model: "anthropic/claude-sonnet-4-6", tier: "balanced" as const, inputCostPerM: 3, outputCostPerM: 15, qualityScore: 0.90 },
    { model: "anthropic/claude-opus-4-6", tier: "frontier" as const, inputCostPerM: 15, outputCostPerM: 75, qualityScore: 0.97 },
  ];

  const router = createParetoRouter({ candidates, stickyTurns: 2 });

  const fast = await router.route({ threadId: "t-fast", prompt: "explain what package.json does" });
  assert.equal(fast.tier, "fast");
  assert.equal(fast.model, "anthropic/claude-haiku-4-5");

  const plan = await router.route({ threadId: "t-plan", prompt: "rename foo", interactionMode: "plan" });
  assert.equal(plan.tier, "frontier");
  assert.equal(plan.model, "anthropic/claude-opus-4-6");

  // Sticky prompt-cache affinity holds warm frontier model on short follow-up
  const followUp = await router.route({ threadId: "t-plan", prompt: "looks good, continue" });
  assert.equal(followUp.stickyApplied, true);
  assert.equal(followUp.source, "sticky_cache");
  assert.equal(followUp.model, "anthropic/claude-opus-4-6");

  // Failure escalation jumps upward
  const retry = await router.route({
    threadId: "t-fast",
    prompt: "explain what package.json does",
    retryAttempt: 1,
    previousFailure: "unit test failed",
  });
  assert.equal(retry.tier, "balanced");

  // Remote fusion fails open when scorer rejects or times out
  const fusion = createParetoRouter({
    candidates,
    remoteTimeoutMs: 60,
    remoteScorer: async () => {
      throw new Error("network down");
    },
  });
  const fallback = await fusion.route({ prompt: "implement a new API endpoint" });
  assert.equal(fallback.source, "local_pareto");
  assert.equal(fallback.model, "anthropic/claude-sonnet-4-6");

  // Context-size cache protection prevents downgrades past stickyTurns when warm context is large
  const ctxRouter = createParetoRouter({ candidates, stickyTurns: 1, cacheProtectCtxTokens: 40_000 });
  await ctxRouter.route({ threadId: "t-big", prompt: "design the distributed consensus architecture" });
  await ctxRouter.route({ threadId: "t-big", prompt: "looks good, continue", ctxTokens: 50_000 }); // consumes stickyTurns=1
  const protectedTurn = await ctxRouter.route({ threadId: "t-big", prompt: "looks good, continue", ctxTokens: 60_000 });
  assert.equal(protectedTurn.model, "anthropic/claude-opus-4-6");
  assert.equal(protectedTurn.source, "sticky_cache");
  assert.equal(protectedTurn.stickyApplied, true);
  // Small context past stickyTurns allows downgrade back to fast tier
  const smallTurn = await ctxRouter.route({ threadId: "t-big", prompt: "looks good, continue", ctxTokens: 5_000 });
  assert.equal(smallTurn.model, "anthropic/claude-haiku-4-5");
});

test("compactionThreshold caps large context windows below long-context pricing cliffs by default", () => {
  // Standard 200k model without tier cliffs keeps 0.8 * window = 160k
  assert.equal(compactionThreshold({ contextWindow: 200_000, cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } } as never), 160_000);
  // 1M model with a 200k tier cliff caps at 200k instead of 800k
  assert.equal(
    compactionThreshold({
      contextWindow: 1_000_000,
      cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25, tiers: [{ inputTokensAbove: 200_000, input: 10 }] },
    } as never),
    200_000,
  );
  // 1M model without explicit tier cliffs caps at 250k by default
  assert.equal(compactionThreshold({ contextWindow: 1_000_000, cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 } } as never), 250_000);
  // Explicit compactMaxTokens=0 opts out of ceiling and restores full 0.8 * window
  assert.equal(compactionThreshold({ contextWindow: 1_000_000, cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 } } as never, 0.8, 0), 800_000);
});
