# pi-trace-recorder

One trace per session: a verbatim copy of the session file, plus a `trace.json`
index.

Why the whole conversation and not refined spans: the session file already carries
everything a trace needs — assistant messages have `durationMs`, `usage` (tokens
and cost), `model`, `responseId` and `stopReason`; tool results have `toolCallId`,
`durationMs` and `isError`; every entry has `id` and `parentId`. Refining that
into spans only throws information away (tool arguments, tool output, injected
context).

Output location:

```text
<agentDir>/traces/<YYYY-MM-DD>/<sessionId>/
  session.jsonl     # byte-for-byte copy of the engine session file
  trace.json        # index: cost, timing, tool calls
```

## Install

```bash
pi install npm:@lux/pi-trace-recorder
```

Requires the latest Pi release and Node.js 22.19 or newer.

## Command

```text
/trace              # current trace directory and manifest
```
