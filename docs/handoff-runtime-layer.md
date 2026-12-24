# Handoff — capability in the layers an extension cannot reach

> Audience: the next agent session working on `lux-code`.
> This file is self-contained: **read it first, then start at "Workstreams".** It assumes no memory of
> any previous session.

## What this repo is (30 seconds)

`lux-code` ships the upstream `pi-coding-agent` engine (vendored, pinned at 1.10.0) plus our product
layer. Three layers, and knowing which one a change belongs to is the whole point of this document:

| Layer | Where | What it holds | Can a user get it by installing an extension? |
|---|---|---|---|
| **Engine** | `packages/agent/dist/` (vendored, never edited by hand) | agent loop, tools, session jsonl, `--mode rpc` | — (it *is* the engine) |
| **Launcher / runtime** | `packages/agent/bin/` | `lux` entry, `lux acp`, `lux serve`, the RPC client, session runtime (single-writer queue), event schema + session state machine, session store, session lock | **No** — it wraps the engine process; the extension API cannot reach it |
| **Extension package** | `packages/extensions-pi/` (`lux-extensions`) | 12 extensions: guard, memory, sessions, subagent, todo, skills-policy, stats, trace-recorder, render-ui, plannotator-auto, codegraph, magpie | **Yes** — pi's public extension API; we even published `@weeeeekdy/pi-*` per-extension packages at one point |

**Why this matters:** the engine is upstream's, and the extensions are installable on plain pi. So
the defensible part of this product has to come from the layers in between — the launcher/runtime
and the engine patch table. A capability that an extension could implement is not worth this
document. Everything below lives in `packages/agent/bin/` or in a `scripts/vendor.mjs` patch.

Read `docs/lux-acp-and-serve.md` before touching anything under `bin/` — it documents the transports,
the standard event stream, the session state machine, approvals and the existing lock.

---

## Workstreams

Ordered by value ÷ effort. Each one states today's gap, where the change goes, and how to prove it
works. **They are independent** — pick one, finish it, then the next.

### WS-1. Session ownership for *every* entry point (smallest, start here)

**Today.** `bin/runtime/session-lock.js` claims `<session file>.lock` next to the jsonl, but only
`lux acp` and `lux serve` use it. The engine's own session-manager has **no lock**, so the `lux` TUI
(or `lux -p`), started against the same session, appends to the same file concurrently and the
context tree interleaves. `docs/lux-acp-and-serve.md` says this out loud in its limits section:
"only holds between processes that go through our transport".

**Change.** Take the lock in `bin/lux.js` before spawning the engine, so every entry point is covered
(TUI, `-p`, `--mode rpc`, and transitively acp/serve). Keep the transport-level check as is: it knows
how to translate a held lock into an ACP error code / HTTP 409. Resolve the session path **before**
spawning only for the cases where it is knowable (`--session <path|id>`, `--continue`); a brand new
session cannot be locked before the engine names it.

**Verify.** `node test/session-lock.test.mjs` (exists) plus a new case: two concurrent
`lux -p --session <file>` runs → the second refuses with a plain-words message (not a stack trace) and
exits non-zero; a stale lock whose pid is dead is taken over silently.

**Risk.** Getting the "release on every exit path" right (signals, crashes). A leftover lock that is
not stale must never block a user — the pid check is what makes that safe.

---

### WS-2. Durable runtime state for `lux serve` / ACP

**Today.** All session state lives in memory in `session-runtime.js`. Two concrete losses:

- `session.allowedRules` (the "allow for this session" approvals) is an in-memory `Set`
  (`session-runtime.js` around line 190) — a restart forgets every approval, and same-rule requests
  start interrupting the user again.
- `GET /sessions/:id/state` can only answer for sessions running in *this* process
  (`status: null` otherwise).

**Change.** Persist one small record per session under
`<agentDir>/serve-state/<sessionId>.json`: `status`, `allowedRules`, `lastTurnAt`, `model`, updated
on transitions. Rehydrate on start so approvals survive a restart and `/state` can answer for
sessions that are not currently running.

**Verify.** An e2e case (fake engine, no LLM): approve a rule with `always: true`, restart the
runtime, send a request that matches the rule → it is auto-approved and a
`permission_result{auto:true}` event comes back; `/state` returns the last known status for a session
that is not running.

**Risk.** Version the file (a `version` field) so a future shape change can be detected; do **not**
write any of this into the session jsonl (that file is the engine's, and we do not own its format).

---

### WS-3. Audit trail for approvals made through a transport

**Today.** `guard` writes `<agentDir>/guard-audit.jsonl` for tool calls, but the **approvals** taken
over a transport — `permission_request` → `permission_result`, i.e. allow once / allow always /
timed out — leave no trace anywhere. A remote client's decision is invisible after the fact.

**Change.** `lux serve` / `lux acp` append one record per decision to
`<agentDir>/permission-audit.jsonl`: timestamp, sessionId, client id (if the transport knows one),
rule, decision (`allow` / `deny` / `timeout`), whether it was automatic (an `allowedRules` hit),
and a **truncated** title. Expose a read endpoint on serve (`GET /permission-audit?since=`), and
document it in `docs/lux-acp-and-serve.md`.

**Verify.** e2e: allow-once, allow-always, timeout → three records with the right fields; a second
matching request after allow-always writes an `auto` record.

**Risk.** Append-only, never rewrite. Truncate message text (approval titles can carry paths or
command lines) — this is an audit log, not a transcript.

---

### WS-4. Usage and cost accounting on the runtime side

**Today.** Usage arrives per assistant message in the event stream (`message_update.usage` /
`message_end.message.usage`: `input`, `output`, `cacheRead`, `cacheWrite`, `totalTokens`, `cost`).
The `stats` extension aggregates it inside the TUI only; `lux serve` has no usage endpoint, so a web
or desktop client cannot show "what has this session cost".

**Change.** Aggregate per session in `session-runtime.js` (running totals, per turn) and expose
`GET /sessions/:id/usage` — and, if cheap, `GET /usage` across all sessions. Optionally emit a
`session_usage` event when a turn completes.

**Verify.** e2e with the fake engine emitting usage → the endpoint's totals equal the sum in the
session jsonl; a mid-turn event does not double count (usage is *cumulative per response*, so use
`message_end`, not every `message_update`).

**Risk.** **Do not report `cost: 0` when the provider gave no pricing** — some relays return
`cost.totalFromProvider = false`. Report `null` and let the client decide; a fake zero is worse than
"unknown".

---

### WS-5. Model routing / fallback at the runtime level (needs a decision first)

**Today.** `session/set_model` and `session/set_config_option` switch models per session, but nothing
substitutes a model when the provider fails. `fallbackModels` exists only at the *workflow node* level
(`packages/extensions/workflow`).

**Sketch.** On a terminal error (retryable stop reason) the runtime could switch model via the engine
RPC and re-prompt, capped at N switches, and report the switch in the event stream.

**Why it is last.** It changes what a failed turn means, and it can burn tokens on a bad model. Get
the user's nod on the policy (which models are eligible, how many switches, whether the switch is
visible to the client) before writing it.

---

### Out of scope for this handoff

- Anything that is really an extension (memory, guard rules, skills policy, trace recording…).
  Extensions are installable on plain pi; that is not what this document is for.
- The workflow extension's own features (`packages/extensions/workflow`, ~2.5k lines, its own server
  on `127.0.0.1:18789`). Only its **engine-level** needs (node fallback, retry) would belong here.
- The TUI skin (`lux-tui`, a separate local repo).

---

## Hard rules (do not break these)

1. **Never edit `packages/agent/dist/` by hand.** Engine changes go through the `PATCHES` table in
   `packages/agent/scripts/vendor.mjs` (`id` / `kind` / `find` / `replace`). A patch that matches
   0 times must abort the vendor run — installed-but-unpatched is worse than not installing. After
   patching, every touched file gets a `node --check`. Re-apply with `node scripts/vendor.mjs --force`.
   `scripts/brand-check.mjs` runs at the end of vendor; a change in counts fails until you update
   `brand-baseline.json` deliberately.
2. **Brand rule for patches**: never hardcode "Lux". Replace a hardcoded `pi` with something derived
   from `APP_NAME`; with `APP_NAME = "pi"` the result must be byte-identical to upstream.
3. **Every change comes with a test.** Launcher/runtime tests live in `packages/agent/test/*.test.mjs`
   / `*.e2e.mjs` and use the fake engine (`test/fake-rpc-engine.mjs`) — no LLM needed. Run
   `node test/<file>.mjs` from `packages/agent`.
4. **Docs are English** (`docs/*.md`). READMEs are bilingual; do not add desktop-app mentions to them.
5. **Git**: author `WeeeeeKdY <242365433+WeeeeeKdY@users.noreply.github.com>`; commit messages in
   English; no force-push; **`npm publish` is blocked by guard — the human runs it**, never you.
6. **Never touch the real `~/.lux/agent/`** in tests — use a temp dir / fake HOME
   (`LUX_CODING_AGENT_DIR` isolates everything).
7. `Lyu-code` is a brand-substituted mirror. Only sync it when asked (rebrand `lux→lyu`).
8. If a hook can fail, it must **say so** (one `ui.notify` warning) rather than degrade silently.

## How to verify you are done

From `packages/agent`:

```bash
node test/event-schema.test.mjs     # event contract
node test/acp.e2e.mjs               # ACP over stdio, incl. approval scenarios
node test/serve.e2e.mjs             # HTTP + SSE
node test/acp-serve.e2e.mjs         # ACP over HTTP/WebSocket
node test/session-lock.test.mjs     # ownership
node test/session-load.e2e.mjs      # list/load/resume/title/delete
```

And from `packages/extensions-pi` (make sure nothing broke underneath):
`bun tests/*.test.ts`.

## Open questions to bring to the human (do not decide alone)

- WS-2: is a restart supposed to *resume running sessions*, or only remember their state/approvals?
- WS-3: who should be able to read `permission-audit.jsonl` — everyone with file access, or only an
  authenticated endpoint?
- WS-5: the fallback policy (which models, how many switches, visible or not).
- Anything that would change an existing HTTP/ACP response shape — those are consumed by external
  clients.
