<p align="center">
  <img src="docs/assets/lux-logo.svg" alt="lux" width="180" height="180">
</p>

# Lux

<p align="center">
  <a href="README.md">中文</a> | <strong>English</strong>
</p>

> **A self-contained coding agent with a vendored engine, standard protocol adapters, hybrid local memory, and a visual workflow engine.**
> Installs a single `lux` binary with isolated config in `~/.lux/agent` and `.lux/` — never touches upstream `~/.pi`.

```
Lux = vendored pi 1.10.0 engine + 12 bundled extensions + Workflow engine + ACP / serve transports
```

## Key Features

- **Vendored Engine**: Bundles the complete `pi 1.10.0` runtime and built-in extensions — pinned versions, zero global engine dependencies.
- **Unified Protocol Adapter (`lux acp` + `lux serve`)**:
  - **ACP (Agent Client Protocol)** over stdio JSON-RPC and HTTP/WebSocket (`/acp`), enabling zero-plugin integration with Zed and any ACP-compatible UI or IDE.
  - **`lux serve`** daemon mode with automatic service discovery (`serve.json`), full session lifecycle (`session/list`, `load`, `resume`, `set_title`, `delete`), and async messaging.
- **Cross-Session Collaboration & Concurrency Safety**: Built-in `list_sessions` / `read_session` / `ask_session` tools paired with a **session-level single-writer lock** to prevent concurrent write corruption.
- **Local Hybrid-RAG Long-Term Memory**: Zero external databases and zero observer LLM cost. Stores distilled facts in `records.jsonl` + `vectors.f32`, combining local ONNX embeddings (default `bge-small-zh-v1.5`, **model / dtype / pooling are configurable** via `<agentDir>/memory.json` — switching models rebuilds vectors automatically) with pure-JS **BM25 + RRF** hybrid retrieval, conclusion superseding (`supersede`), **hot/cold archiving plus an active-set cap** (`maxActive`, default 2000), **read caching** invalidated by file signature, and KV-prefix-cache-friendly message injection.
- **Visual Workflow Engine**: Reusable multi-node pipelines with **native agent-to-agent back-edges** (guarded by `globalMaxLoops`), concurrency queuing, live node status streaming, and lightweight human-in-the-loop (HITL) prompts.
- **Permission & Safety Sandbox**: Approval bridge forwarded to ACP/HTTP clients, write-scope allowlists, and session-level `allow_always` grants.
- **Production Hardening**: Streaming OpenUI rendering (`render_ui`), Session Trace recording, and a **fallback token estimator** that keeps auto-compaction working even when upstream relays return `0 usage`.
- **TUI skin (`lux-tui`, installed with the package)**: seven header styles — **a** unit mark (default), **b** light band, **c** lux meter, **d** compact one-liner `█▓▒░ lux`, **e** double frame, **f** minimal, **g** vertical bars — plus a footer with branch + per-style context bar, per-turn telemetry (tok/s, TTFT), an optional token-accounting line (`/lux-tui usage on`), and the `▍` tool-row marker. Switch with `/lux-tui`; eight colour schemes included.

---

## Architecture

```text
                    ┌── TUI ───────────────▶ lux (Interactive Terminal)
                    ├── stdio JSON-RPC ────▶ lux acp (Zed / ACP Clients)
                    └── HTTP / SSE / WS ───▶ lux serve (/acp + serve.json)
                                   │
                                   ▼
                 ┌──────────────────────────────────┐
                 │  Lux Engine (Vendored pi 1.10.0) │
                 │  Agent Loop · Write Lock · Trace │
                 └─────────────────┬────────────────┘
                                   │
        ┌──────────────┬───────────┴──────────┬──────────────┐
        ▼              ▼                      ▼              ▼
  Memory System   Workflow Engine        Permission       Cross-Session
 (BM25+Vec RRF    (Back-edges + Queue    (Allowlist +     (list/read/ask
  + Archiving)     + globalMaxLoops)      Approval Bridge) _session)
```

### Repository layout

```
lux-code/
├── packages/
│   ├── agent/                  # engine package: lux-code
│   │   ├── bin/lux.js          # launcher: registers the extension package → hands over to dist/bundle/cli.js
│   │   ├── bin/lux-acp.js      # ACP transport (stdio JSON-RPC, plus /acp)
│   │   ├── bin/lux-serve.js    # HTTP / SSE daemon (+ ACP over HTTP/WS)
│   │   ├── bin/lux-init.js     # lux-init: interactive setup (models.json + extension picker + AGENTS.md)
│   │   ├── bin/runtime/        # SessionRuntime (single-writer queue + normalized event stream), lock, store
│   │   ├── dist/               # vendored pi 1.10.0 dist (~22M, shipped with the package)
│   │   ├── scripts/vendor.mjs  # fetch dist + apply the patch table (fixes)
│   │   └── docs/               # engine docs (shipped with the package)
│   ├── extensions-pi/          # extension package: lux-extensions (12 extensions + src + tests)
│   └── extensions/
│       ├── workflow/           # visual workflow engine (server + hand-written single-file frontend)
│       └── wf-agent-guard/     # tool guard loaded inside workflow node subprocesses
├── tools/lux-eval/             # trace viewer / diff + evaluation scripts (zero dependencies)
├── docs/                       # transport and design documents
├── install.sh
└── package.json                # root package.json: scripts forward to packages/agent
```

No workspaces and no root `node_modules`: each package runs its own `npm install` (see below).
The root `package.json` only forwards `npm run lux` / `init` / `vendor` / `setup`.

### Why two packages

The engine depends at runtime on `@earendil-works/pi-agent-core`, `pi-ai`, `pi-tui` and `typebox`,
while extension packages are required to declare those as `peerDependencies: "*"` (the extension
loader warns when they appear in `dependencies` — a duplicate copy bypasses the loader and yields
two runtime module instances). One `package.json` cannot play both roles, so they are split.

Splitting does not create two instances: the engine's extension loader aliases those four packages
(and `typebox`) via jiti to its own copies, so any duplicate inside the extension package never
gets loaded.

### How lux relates to Pi: `M_e = π · L_e`

One Lambertian source, one flux, measured two ways:

- **Radiance `L_e`** — flux per unit projected area per unit solid angle, in **one** direction;
- **Exitance `M_e`** — that same flux integrated out over the whole hemisphere. For a Lambertian
  surface the two are proportional, and the constant of proportionality is `π`:

```
M_e = π · L_e
 lux   π   pi
```

`pi` is the `L_e` — the upstream engine: agent loop, tool protocol, session format, brightness in
**one** direction. `lux` is the `M_e` — the same radiance times `π`, spread over the hemisphere.

That `π` is not a second light source: the engine is the same vendored `pi 1.10.0` (byte-for-byte
plus a patch table — no fork, no edits to the agent loop). `π` is the product layer integrated: the
12 bundled extensions, the `lux acp` / `lux serve` transports, the `lux-tui` skin, workflow
orchestration, the `~/.lux/agent` layout and its own release channel.

(And `lux` — the unit of illuminance — belongs to the same family of quantities as `L_e` and `M_e`.
The name is not an accident.)

---

## Quick Start

### 1. Install

**One command** (engine + extension package, ~1 minute):

```bash
npm install -g lux-code
```

Or run the installer (also sets up the MCP tools gitnexus / codebase-memory-mcp):

```bash
curl -fsSL https://raw.githubusercontent.com/WeeeeeKdY/lux-code/main/install.sh | bash
# or read it first: ./install.sh --help (--skip-mcp / --from npm|git / --dry-run)
```

Verify:

```bash
lux --version          # 0.2.0
```

From source (when you want to hack on it):

```bash
git clone https://github.com/WeeeeeKdY/lux-code.git
cd lux-code/packages/agent && npm install && npm install -g .
```

> `dist/` (the vendored pi engine, ~22M) is **not checked in** — `npm run vendor` generates it
> from the upstream release and applies the patches; the `npm install` above runs it via
> `prepare`. If you skip that and go straight to `npm install -g .` (symlink install, no
> `prepare`), dist will be missing — run `npm run vendor` once (the CLI says so too).

> `lux-code` depends on the `lux-extensions` package; **they are released together**
> (0.2.0 pairs with 0.2.0). `install.sh` compares the npm version against the repo version and
> builds from source when the repo is newer; force either path with `--from npm` / `--from git`.

### 2. Configure a Model

Run the interactive setup wizard (writes `models.json` and `AGENTS.md`):

```bash
lux-init
```

Or authenticate via environment variables / `/login` inside the TUI:

```bash
OPENAI_API_KEY=sk-... lux
ANTHROPIC_API_KEY=... lux
```

To connect Ollama, vLLM, or any OpenAI/Anthropic-compatible endpoint, edit `~/.lux/agent/models.json` (`apiKey` supports `$VAR` / `${VAR}` interpolation and `!command` execution):

```json
{
  "$schema": "https://pi.dev/schemas/models.schema.json",
  "providers": {
    "ollama": {
      "baseUrl": "http://localhost:11434/v1",
      "api": "openai-completions",
      "apiKey": "ollama",
      "models": [{ "id": "qwen2.5-coder:7b" }]
    }
  }
}
```

---

## Usage

### Terminal & Headless Mode
```bash
lux                              # Launch interactive TUI
lux "Explain this architecture"  # Launch TUI with an initial prompt
lux -p "Reply with ok"           # Headless mode (runs and exits; ideal for scripts)
lux -c                           # Continue the most recent session in current directory
lux -r                           # Pick a previous session to resume
lux --list-models                # List available models
lux --model sonnet               # Select model (supports fuzzy match, provider/id, :thinking)
```

### Protocol & Server Mode
```bash
lux acp                          # Run as an ACP (stdio JSON-RPC) agent for Zed / IDEs
lux serve                        # Start local HTTP / SSE / WebSocket (/acp) server
```

---

## Bundled Extensions

The engine only provides the agent loop and tool protocol; **all product capability lives in
bundled extensions** (`packages/extensions-pi/`, installed with `lux`):

| Extension | What it does | Commands / tools |
|---|---|---|
| `guard` | Deny-list gate, audit log, write scope, repeated-call detection | `/guard` |
| `memory` | Long-term memory: vector + BM25 hybrid retrieval, injected across sessions | `/memory`, `remember`, `recall` |
| `sessions` | Cross-session collaboration: list / read / message other sessions | `/sessions`, `list_sessions`, `read_session`, `ask_session`, `send_session_message` |
| `subagent` | Outsource a self-contained task to another engine process | `/subagent`, `spawn_subagent` |
| `skills-policy` | Toggle skills per workspace / globally (visual panel) | `/skills` |
| `stats` | Cost & usage accounting with daily budget warning | `/stats` |
| `todo` | Makes the agent write its plan down and see progress each turn | `todo` |
| `trace-recorder` | One trace per session, optional upload | `/trace` |
| `render-ui` | Treats UI as a first-class output (OpenUI Lang → rendered) | `render_ui` |
| `plannotator-auto` | Pushes the turn's proposal to the annotation UI automatically | — |
| `codegraph` | Feeds code-graph context automatically | — |
| `magpie` | Registers models from a local magpie gateway | `magpie` |

Per-extension commands, config files and environment variables (`guard.json` / `memory.json` /
`skills.json` …) are documented in **[`packages/extensions-pi/README.md`](packages/extensions-pi/README.md)**.

### Workflow engine (`packages/extensions/workflow/`)

```bash
/workflow                    # open the visual composer (default http://127.0.0.1:18789)
```

- Compose **Input / Agent / If / For / Output** nodes into a pipeline, with **back-edges**
  (agents negotiating across turns, `globalMaxLoops` circuit breaker), concurrency queueing and
  live per-node output
- Each Agent node runs as its **own process** (`--print --no-session --no-extensions`, guarded by
  `wf-agent-guard`), so results are reproducible
- Node config: `model` / **`fallbackModels` (retry with the next model when the primary fails)** /
  `systemPrompt` / `tools` (allowlist) / `disabledTools` (denylist) / `extensions` / `mcpConfig` /
  `allowSubagent` + `subagentModel`
- HITL: the `ask_user` tool posts a question back to the page (`/api/ask`) and continues once answered
- Port: `LUX_WORKFLOW_PORT` (or `WORKFLOW_PORT`); service discovery in `<agentDir>/workflow-server.json`;
  the model dropdown reads `/api/models` (live from your credentials)

---

## Trace & evaluation

Every session leaves a **trace** under `<agentDir>/traces/<YYYY-MM-DD>/<sessionId>/`:
`session.jsonl` (verbatim session copy) and `trace.json` (manifest + step index:
`usage`, `modelMs`/`toolMs`/`wallMs`, `byTool`, `steps[]`).

### Viewer: local trace server (`tools/lux-eval/`, no dependencies)

```bash
node tools/lux-eval/trace-server.mjs --port 4173 --token <token>
```

- Open `http://127.0.0.1:4173/?token=<token>` (the token is remembered in localStorage)
- Left: trace list (polled every 5s — new traces appear as they land); right: timeline
  (assistant / tool / result, per-step duration and chars, expandable)
- Compare A/B: align two traces step by step, first divergence highlighted
- API: `GET /api/traces`, `GET /api/traces/:id`, `POST /trace`, `GET /api/health`
- Auth: direct loopback is allowed; proxied requests (reverse proxy / `tailscale serve`)
  need `?token=` or `Authorization: Bearer` (`--allow-tailnet` trusts the Tailscale identity header)

Remote access (private, no domain needed):

```bash
tailscale serve --bg 4173        # → https://<host>.<tailnet>.ts.net/?token=<token>
```

Auto-upload (optional):

```bash
export LUX_TRACE_ENDPOINT=http://127.0.0.1:4173/trace
export LUX_TRACE_TOKEN=<token>
```

`/trace upload` in a session re-sends manually; without an endpoint traces stay local.

### Static report & evaluation

```bash
node tools/lux-eval/trace-view.mjs --root ~/.lux/agent/traces --out trace-report.html
node tools/lux-eval/run.mjs
```

See `tools/lux-eval/README.md`.

---

## Configuration Layout

### User-Level (`~/.lux/agent`, override via `LUX_CODING_AGENT_DIR`)

| File / Directory | Purpose |
|---|---|
| `settings.json` | Preferences, resource paths, and bundled extension registration |
| `models.json` | Custom providers, compatible endpoints, and model overrides |
| `auth.json` | OAuth credentials saved by `/login` |
| `mcp.json` | Global MCP server configuration |
| `keybindings.json` | Custom terminal keybindings |
| `AGENTS.md` | Global instructions applied across all projects |
| `memory/` | Local long-term memory store (`records.jsonl`, `vectors.f32`, `archive.jsonl`, `meta.json`) |
| `memory.json` | **Embedding model config** (`embedModel` / `embedDtype` / `embedPooling`; `"off"` = keyword-only) |
| `guard.json` | Guard config (`allow` exemptions, `allowWrite` write allowlist, `repeatLimit` repeat threshold) |
| `skills.json` | Globally disabled skills (`disabled[]`, unioned with `<cwd>/.lux/skills.json`) |
| `stats.json` | Cost & usage stats (per day; read by `/stats`) |
| `traces/` | Session traces (`<date>/<sessionId>/{session.jsonl,trace.json}`) |
| `guard-audit.jsonl` | Guard audit log |
| `workflow-server.json` | Workflow service port/address pointer |
| `serve.json` | Runtime service discovery pointer written by `lux serve` |
| `extensions/` `skills/` `prompts/` `themes/` | User-level extensions, skills, prompt templates, and themes |

### Project-Level (`<workspace>/.lux`, requires project trust or `--approve`)

| File / Directory | Purpose |
|---|---|
| `settings.json` / `mcp.json` | Project-specific settings and MCP servers |
| `SYSTEM.md` / `APPEND_SYSTEM.md` | Replace or append to the system prompt |
| `extensions/` `skills/` `prompts/` `themes/` | Project-local resources |

> Root-level `AGENTS.md` and `CLAUDE.md` are also loaded automatically (disable with `--no-context-files`).

---

## Environment Variables

| Variable | Default | Meaning |
|---|---|---|
| `LUX_CODING_AGENT_DIR` | `~/.lux/agent` | Config directory (`PI_CODING_AGENT_DIR` also accepted) |
| `LUX_GUARD_MODE` | `ask` | Guard mode: `off` / `audit` / `ask` / `strict` |
| `LUX_GUARD_FAIL` | allow | `closed` = block when the guard itself errors |
| `LUX_GUARD_WRITE_SCOPE` | `any` | `cwd` = writes only under the session cwd + `allowWrite` |
| `LUX_MEMORY_MODE` | — | `off` disables the whole memory extension (subagents set it) |
| `LUX_MEMORY_INJECT` | `brief` | Injection profile: `brief` / `full` / `off` |
| `LUX_MEMORY_MODEL` | `Xenova/bge-small-zh-v1.5` | Embedding model (overrides `memory.json`) |
| `LUX_MEMORY_MODEL_DTYPE` / `_POOLING` | `q8` / `cls` | ONNX dtype / pooling |
| `LUX_MEMORY_ARCHIVE` | on | `0` disables automatic hot/cold archiving |
| `LUX_MEMORY_OFFLINE` | — | `1` forbids downloading the model |
| `LUX_TRACE_ENDPOINT` / `LUX_TRACE_TOKEN` | — | When set, traces are uploaded to the trace server |
| `LUX_WORKFLOW_PORT` | `18789` | Workflow service port |
| `LUX_DAILY_BUDGET` | — | Warn once when today's spend (USD) exceeds it (warn only) |
| `LUX_SERVE_PORT` / `LUX_SERVE_HOST` | `8790` / `127.0.0.1` | `lux serve` listen address |

Every variable here reads the `LUX_` name first; the `PI_` name of the same variable is still
accepted (these extensions also ship as `pi-*` packages for upstream pi), and `LUX_` wins when
both are set.

(Extension-level variables: [`packages/extensions-pi/README.md`](packages/extensions-pi/README.md).
Engine-level ones: `packages/agent/docs/environment-variables.md`.)

---

## Development & Tests

```bash
# Engine layer (vendored pi + acp / serve transports)
cd packages/agent && npm test

# Bundled extensions (unit tests; no engine, no model downloads)
cd packages/extensions-pi && for f in tests/*.test.ts; do bun "$f"; done

# Workflow engine (e2e with a fake agent; no real model needed)
cd packages/extensions/workflow && npx tsc -p tsconfig.json && npm test
```

- The engine in `packages/agent` is **vendored** (`scripts/vendor.mjs` regenerates `dist/` from the
  upstream release via a patch table) — **do not edit `packages/agent/dist` directly**, it gets
  overwritten; add a patch entry instead.
- Frontend and backend build separately: `extensions/workflow`'s `frontend/dist/index.html` is a
  hand-written single file, while `src/` is compiled with `tsc -p tsconfig.json` into `dist/`.

---

## Documentation

| Document | Contents |
|---|---|
| [`docs/lux-acp-and-serve.md`](docs/lux-acp-and-serve.md) | ACP / `lux serve` transports, event schema and session state machine |
| [`packages/extensions-pi/README.md`](packages/extensions-pi/README.md) | Commands, config and env vars for the 12 bundled extensions |
| [`packages/agent/docs/`](packages/agent/docs/) | The engine itself (vendored pi) |
| [`tools/lux-eval/README.md`](tools/lux-eval/README.md) | Trace server and evaluation tooling |
| [`docs/lyu-product-overview.md`](docs/lyu-product-overview.md) | Product overview and design trade-offs |
| [`docs/lyu-migration-handoff.md`](docs/lyu-migration-handoff.md) | Migration handoff notes (read before patching the engine) |

The engine's full documentation ships in `packages/agent/docs/`:

- [Configuration](packages/agent/docs/configuration.md) · [Settings](packages/agent/docs/settings.md) · [Models & compatible endpoints](packages/agent/docs/models.md)
- [Writing extensions](packages/agent/docs/extensions.md) · [Slash commands](packages/agent/docs/slash-commands.md) · [Skills](packages/agent/docs/skills.md)
- [MCP](packages/agent/docs/mcp.md) · [Sessions](packages/agent/docs/sessions.md) · [Compaction](packages/agent/docs/compaction.md)
- [Security & project trust](packages/agent/docs/security.md) · [Environment variables](packages/agent/docs/environment-variables.md) · [Containerization](packages/agent/docs/containerization.md)

---

## License

MIT
