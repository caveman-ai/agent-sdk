/**
 * WorktreeEnv: an ExecEnv backed by an isolated git worktree with lightweight,
 * non-destructive filesystem checkpoints and deterministic rollback.
 *
 * Checkpoints use an isolated temporary GIT_INDEX_FILE + `git write-tree` /
 * `git commit-tree`, so they capture tracked and untracked files without
 * touching HEAD, the user's index, or the git stash.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { LocalEnv, type LocalEnvOptions } from "./local.ts";
import type { DirEntry, ExecEnv, ExecOptions, ExecResult, FileStat, ReadRange } from "./types.ts";
import type { ShellSettings } from "./hygiene.ts";

const execFileAsync = promisify(execFile);

const GIT_ENV: Readonly<Record<string, string>> = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_PAGER: "cat",
  PAGER: "cat",
};

/** Allowlisted host env vars for git subprocesses so ambient API keys/tokens never reach repo hooks. */
const GIT_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TMPDIR",
  "TZ",
  "SSH_AUTH_SOCK",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "SYSTEMROOT",
  "COMSPEC",
] as const;

function buildSafeGitEnv(extraEnv?: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of GIT_ENV_ALLOWLIST) {
    const val = process.env[key];
    if (val !== undefined) out[key] = val;
  }
  return { ...out, ...GIT_ENV, ...(extraEnv ?? {}) };
}

const SAFE_REF_RE = /^[A-Za-z0-9._/@^~-]+$/;

function assertSafeGitRef(value: string, label: string): void {
  if (
    !value ||
    value.startsWith("-") ||
    value.includes("..") ||
    value.includes("//") ||
    value.endsWith("/") ||
    value.endsWith(".lock") ||
    !SAFE_REF_RE.test(value)
  ) {
    throw new Error(`Invalid git ${label}: ${JSON.stringify(value)}`);
  }
}

async function runGit(
  cwd: string,
  args: readonly string[],
  extraEnv?: Readonly<Record<string, string>>,
): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], {
    cwd,
    env: buildSafeGitEnv(extraEnv),
    maxBuffer: 32 * 1024 * 1024,
  });
  return stdout;
}

export interface WorktreeCheckpoint {
  readonly id: string;
  /** Git commit SHA capturing the exact working tree snapshot. */
  readonly ref: string;
  /** Git tree SHA for direct restoration and diffing. */
  readonly tree: string;
  readonly label?: string;
  readonly createdAt: string;
}

export interface WorktreeEnvOptions extends Omit<LocalEnvOptions, "cwd"> {
  /** Path to the source git repository. */
  readonly repoPath: string;
  /** Branch name to create or attach in the worktree. Defaults to `agent/<uuid>`. */
  readonly branch?: string;
  /** Base commit/ref to branch from (default `HEAD`). */
  readonly baseRef?: string;
  /** Explicit directory for the worktree; defaults to a fresh temp directory. */
  readonly worktreePath?: string;
  /** Whether `close()` removes the worktree directory (default `true` when path was auto-created, `false` otherwise). */
  readonly cleanupOnClose?: boolean;
  /** Whether `close()` deletes the created branch when cleaning up (default `false`). */
  readonly deleteBranchOnClose?: boolean;
}

export class WorktreeEnv implements ExecEnv {
  readonly id: string;
  readonly cwd: string;
  readonly repoPath: string;
  readonly branch: string;
  readonly baseRef: string;
  private readonly inner: LocalEnv;
  private readonly cleanupOnClose: boolean;
  private readonly deleteBranchOnClose: boolean;
  private readonly createdBranch: boolean;
  private readonly checkpoints: WorktreeCheckpoint[] = [];
  private closed = false;

  private constructor(params: {
    repoPath: string;
    worktreePath: string;
    branch: string;
    baseRef: string;
    inner: LocalEnv;
    cleanupOnClose: boolean;
    deleteBranchOnClose: boolean;
    createdBranch: boolean;
  }) {
    this.repoPath = params.repoPath;
    this.cwd = params.worktreePath;
    this.branch = params.branch;
    this.baseRef = params.baseRef;
    this.inner = params.inner;
    this.cleanupOnClose = params.cleanupOnClose;
    this.deleteBranchOnClose = params.deleteBranchOnClose;
    this.createdBranch = params.createdBranch;
    this.id = `worktree:${params.branch}`;
  }

  /** Creates a new git worktree and returns a ready-to-use `WorktreeEnv`. */
  static async create(options: WorktreeEnvOptions): Promise<WorktreeEnv> {
    const repoPath = resolve(options.repoPath);
    const baseRef = options.baseRef ?? "HEAD";
    assertSafeGitRef(baseRef, "baseRef");

    const branch = options.branch ?? `agent/${randomUUID().slice(0, 8)}`;
    assertSafeGitRef(branch, "branch");

    const autoCreatedPath = options.worktreePath === undefined;
    const worktreePath = autoCreatedPath
      ? await mkdtemp(join(tmpdir(), "caveman-worktree-"))
      : resolve(options.worktreePath!);

    if (!autoCreatedPath) {
      await mkdir(worktreePath, { recursive: true });
    }

    // Check if branch already exists locally so we attach or create cleanly.
    let branchExists = false;
    try {
      await runGit(repoPath, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
      branchExists = true;
    } catch {
      branchExists = false;
    }

    try {
      if (branchExists) {
        await runGit(repoPath, ["worktree", "add", "--", worktreePath, branch]);
      } else {
        await runGit(repoPath, ["worktree", "add", "-b", branch, "--", worktreePath, baseRef]);
      }
    } catch (error) {
      if (autoCreatedPath) {
        await rm(worktreePath, { recursive: true, force: true }).catch(() => undefined);
      }
      throw error;
    }

    const { repoPath: _r, branch: _b, baseRef: _base, worktreePath: _w, cleanupOnClose, deleteBranchOnClose, ...localOpts } = options;
    const inner = new LocalEnv({ ...localOpts, cwd: worktreePath });
    return new WorktreeEnv({
      repoPath,
      worktreePath,
      branch,
      baseRef,
      inner,
      cleanupOnClose: cleanupOnClose ?? autoCreatedPath,
      deleteBranchOnClose: deleteBranchOnClose ?? false,
      createdBranch: !branchExists,
    });
  }

  get user(): string | undefined {
    return this.inner.user;
  }

  get os(): string | undefined {
    return this.inner.os;
  }

  get shellNote(): string | undefined {
    return this.inner.shellNote;
  }

  exec(command: string, options?: ExecOptions): Promise<ExecResult> {
    return this.inner.exec(command, options);
  }

  poll(handle: string): Promise<ExecResult> {
    return this.inner.poll(handle);
  }

  wait(handle: string, ms: number, signal?: AbortSignal): Promise<ExecResult> {
    return this.inner.wait(handle, ms, signal);
  }

  kill(handle: string): Promise<ExecResult> {
    return this.inner.kill(handle);
  }

  readFile(path: string, range?: ReadRange): Promise<Uint8Array> {
    return this.inner.readFile(path, range);
  }

  writeFile(path: string, data: Uint8Array | string): Promise<void> {
    return this.inner.writeFile(path, data);
  }

  stat(path: string): Promise<FileStat | undefined> {
    return this.inner.stat(path);
  }

  readFiles(paths: string[]): Promise<(Uint8Array | Error)[]> {
    return this.inner.readFiles(paths);
  }

  writeFiles(files: { path: string; data: Uint8Array | string }[]): Promise<void> {
    return this.inner.writeFiles(files);
  }

  listDir(path: string): Promise<DirEntry[]> {
    return this.inner.listDir(path);
  }

  scratchDir(): Promise<string> {
    return this.inner.scratchDir();
  }

  resolvePath(path: string): string {
    return this.inner.resolvePath(path);
  }

  configureShell(settings: ShellSettings): void {
    this.inner.configureShell(settings);
  }

  /**
   * Snapshots the entire working tree (tracked + untracked files) using an isolated
   * temporary git index, returning a deterministic checkpoint handle for rollback or diff.
   */
  async createCheckpoint(label?: string): Promise<WorktreeCheckpoint> {
    const tempDir = await mkdtemp(join(tmpdir(), "caveman-ckpt-"));
    const indexFile = join(tempDir, "index");
    try {
      const env = {
        GIT_INDEX_FILE: indexFile,
        GIT_AUTHOR_NAME: "Caveman Checkpoint",
        GIT_AUTHOR_EMAIL: "checkpoint@caveman.local",
        GIT_COMMITTER_NAME: "Caveman Checkpoint",
        GIT_COMMITTER_EMAIL: "checkpoint@caveman.local",
      };
      const headSha = (await runGit(this.cwd, ["rev-parse", "HEAD"])).trim();
      await runGit(this.cwd, ["read-tree", headSha], env);
      await runGit(this.cwd, ["add", "-A"], env);
      const tree = (await runGit(this.cwd, ["write-tree"], env)).trim();
      const message = label ? `checkpoint: ${label}` : "checkpoint";
      const ref = (await runGit(this.cwd, ["commit-tree", tree, "-p", headSha, "-m", message], env)).trim();
      const checkpoint: WorktreeCheckpoint = {
        id: `ckpt_${randomUUID().slice(0, 12)}`,
        ref,
        tree,
        ...(label === undefined ? {} : { label }),
        createdAt: new Date().toISOString(),
      };
      this.checkpoints.push(checkpoint);
      return checkpoint;
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /** Lists checkpoints created in this worktree in chronological order. */
  listCheckpoints(): ReadonlyArray<WorktreeCheckpoint> {
    return [...this.checkpoints];
  }

  /** Restores the working tree to the exact snapshot captured by `checkpointId`. */
  async rollback(checkpointId: string): Promise<WorktreeCheckpoint> {
    const target = this.checkpoints.find((c) => c.id === checkpointId || c.ref === checkpointId);
    if (!target) {
      throw new Error(`Checkpoint not found: ${checkpointId}`);
    }
    await runGit(this.cwd, ["read-tree", "--reset", "-u", target.tree]);
    await runGit(this.cwd, ["clean", "-fd"]);
    return target;
  }

  /** Returns the unified git diff between `fromRef` (default `baseRef`) and the current working tree. */
  async diff(fromRef?: string): Promise<string> {
    const ref = fromRef ?? this.baseRef;
    assertSafeGitRef(ref, "fromRef");
    return runGit(this.cwd, ["diff", ref]);
  }

  async close(options?: { readonly removeWorktree?: boolean; readonly deleteBranch?: boolean }): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.inner.close();
    const shouldRemove = options?.removeWorktree ?? this.cleanupOnClose;
    if (shouldRemove) {
      await runGit(this.repoPath, ["worktree", "remove", "--force", this.cwd]).catch(() => undefined);
      await rm(this.cwd, { recursive: true, force: true }).catch(() => undefined);
    }
    const shouldDeleteBranch = options?.deleteBranch ?? this.deleteBranchOnClose;
    if (shouldDeleteBranch && this.createdBranch) {
      await runGit(this.repoPath, ["branch", "-D", this.branch]).catch(() => undefined);
    }
  }
}
