# `@caveman-ai/create-agent`

Create a TypeScript agent with a working example, tools, and a readiness check.
Requires Node.js 22.19.0 or newer.

This repository is in development. Registry installation depends on the release
being published; use the checkout instructions below until then.

## First run

For a working first turn with the released Agent SDK, follow [the in-process quickstart](../../docs/quickstart.mdx). The npm initializer at 0.1.0 generates an older project and does not accept `--template`.

### If a 0.1.0 project reports EISDIR

If `npm run doctor` reports `FAIL project EISDIR: illegal operation on a directory, read`, open the generated `src/run.ts`. Its `new URL("..", import.meta.url)` points to the project directory. The 0.1.0 source graph tries to read that directory as a file.

Keep the existing `fileURLToPath` import, add the following import, and replace the `rootDir` declaration:

```ts
import { dirname } from "node:path";

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
```

Run `npm run typecheck` and `npm run doctor` again. The **project** check should pass. A fresh project has no build lock, so `npm run check` still reports `cave_build_lock_missing`. Review the generated evals and their cost before approving a build.

## Inspect a starter from a checkout

Build the initializer from the repository root. These commands generate project files without installing dependencies or calling a provider:

```bash
pnpm install --frozen-lockfile
pnpm --filter @caveman-ai/create-agent build
node packages/create-agent/dist/index.js ../my-agent --template support-bot --provider anthropic --no-install
```

The generated starters currently invoke a `caveman-agent` executable that the 1.0.0 npm package does not supply. Generating a project does not make its `doctor`, `dev` or `build` scripts runnable with that release.

## Choose a starter

| Template | First task | Command |
| --- | --- | --- |
| `support-bot` (default) | Answer a sample ticket with a read-only order lookup | `npm run ticket -- tickets/refund-request.md` |
| `background-agent` | Serve coding sessions with durable journals | `npm run dev` |

```bash
node packages/create-agent/dist/index.js ../my-agent --template background-agent --provider openai --no-install
```

The background template needs `CAVE_SERVE_TOKEN` as well as a provider key.
Its coding tools execute on the host unless you configure a remote execution
backend. Host execution is uncontained. Follow the generated README before
sending a coding task.

## Options and credentials

| Option | Meaning |
| --- | --- |
| `--provider anthropic\|openai\|google` | Select a provider explicitly |
| `--template support-bot\|background-agent` | Select a starter |
| `--no-install` | Generate files; manage dependencies yourself |
| `--help` | Show usage and examples |

`--provider=openai` and `--template=background-agent` also work. A single detected
provider key selects its provider automatically. With zero or multiple providers,
interactive terminals prompt; noninteractive callers must pass `--provider`.

| Provider | Environment variable |
| --- | --- |
| `anthropic` | `ANTHROPIC_API_KEY` |
| `openai` | `OPENAI_API_KEY` |
| `google` | `GEMINI_API_KEY` or `GOOGLE_API_KEY` |

Export the key in the shell that runs the agent. Generated scripts do not load
`.env` automatically. `npm run doctor` checks readiness without a provider call;
follow any reported setup action before running the agent.

## After the first run

For `support-bot`, edit `instructions.md`, `.agents/skills/`, and `tools/` to
change behavior. Review `evals/support.eval.ts`, then run `npm run build` to
evaluate the declared fixtures within the search budget. Build may make paid
provider calls and may refuse unsupported capability combinations. A generated
project is not an optimized or validated deployment.

Use `npm run typecheck` to check either starter without provider calls. Local
cost estimates and savings remain `inferred`; cache reads do not prove savings.
