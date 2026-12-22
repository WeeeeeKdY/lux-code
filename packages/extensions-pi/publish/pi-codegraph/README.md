# pi-codegraph

Automatic code-graph context for Pi, without a shell-hook layer.

Pi has no PostToolUse/PreToolUse hooks, so the usual "run a graph query after every
tool call" trick does not apply. This extension subscribes to Pi's tool events and
does the same job inside the agent loop:

- `grep` / `find` / `bash` results → GitNexus augment + codebase-memory symbols
- `edit` / `write` results → GitNexus impact (blast radius of the change)
- after `git commit` / `merge` / `rebase` → stale-index reminder
- start of every turn → a short code-discovery protocol in the system prompt
- before `edit` / `write` (opt-in) → block high-risk edits

## Install

```bash
pi install npm:@lux/pi-codegraph
```

Requires the latest Pi release and Node.js 22.19 or newer.

## Usage

```text
/codegraph          # show what was resolved for this workspace
```

## Requirements

Two external CLIs, both optional — whichever is missing is simply skipped:

| CLI | Used for | Override |
| --- | --- | --- |
| `gitnexus` | augment, impact | `PI_GITNEXUS_BIN` |
| `codebase-memory-mcp` | symbol search | `pi` config (`codegraph.command`) |

`gitnexus` is read from `~/.gitnexus/registry.json` to find which repo the current
directory belongs to; `codebase-memory-mcp` is asked for its indexed projects.
