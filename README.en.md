# Lux

<p align="center">
  <a href="README.md">中文</a> | <strong>English</strong>
</p>

> **A self-contained coding agent with a vendored engine, standard protocol adapters, hybrid local memory, and a visual workflow engine.**
> Installs a single `lux` binary with isolated config in `~/.lux/agent` and `.lux/` — never touches upstream `~/.pi`.

---

## Key Features

- **Vendored Engine**: Bundles the complete `pi 1.10.0` runtime and built-in extensions — pinned versions, zero global engine dependencies.
- **Unified Protocol Adapter (`lux acp` + `lux serve`)**:
  - **ACP (Agent Client Protocol)** over stdio JSON-RPC and HTTP/WebSocket (`/acp`), enabling zero-plugin integration with Zed and any ACP-compatible UI or IDE.
  - **`lux serve`** daemon mode with automatic service discovery (`serve.json`), full session lifecycle (`session/list`, `load`, `resume`, `set_title`, `delete`), and async messaging.
- **Cross-Session Collaboration & Concurrency Safety**: Built-in `list_sessions` / `read_session` / `ask_session` tools paired with a **session-level single-writer lock** to prevent concurrent write corruption.
- **Local Hybrid-RAG Long-Term Memory**: Zero external databases and zero observer LLM cost. Stores distilled facts in `records.jsonl` + `vectors.f32`, combining local ONNX embeddings (`bge-small-zh-v1.5`) with pure-JS **BM25 + RRF** hybrid retrieval, conclusion superseding (`supersede`), **hot/cold archiving plus an active-set cap** (`maxActive`, default 2000), **read caching** invalidated by file signature, and KV-prefix-cache-friendly message injection.
- **Visual Workflow Engine**: Reusable multi-node pipelines with **native agent-to-agent back-edges** (guarded by `globalMaxLoops`), concurrency queuing, live node status streaming, and lightweight human-in-the-loop (HITL) prompts.
- **Permission & Safety Sandbox**: Approval bridge forwarded to ACP/HTTP clients, write-scope allowlists, and session-level `allow_always` grants.
- **Production Hardening**: Streaming OpenUI rendering (`render_ui`), Session Trace recording, and a **fallback token estimator** that keeps auto-compaction working even when upstream relays return `0 usage`.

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

---

## Quick Start

### 1. Install from Source

```bash
git clone https://github.com/WeeeeeKdY/lux-code.git
cd lux-code/packages/agent

npm install
npm install -g .        # or npm link
```

Verify installation:

```bash
lux --version
```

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
| `memory/` | Local long-term memory store (`records.jsonl`, `vectors.f32`, `archive.jsonl`) |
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

## License

MIT
