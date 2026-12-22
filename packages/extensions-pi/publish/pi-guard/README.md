# pi-guard

A dangerous-command gate and audit log for Pi.

Four modes, set with `PI_GUARD_MODE`:

| Mode | Behaviour |
| --- | --- |
| `off` | does nothing |
| `audit` | logs only, never blocks — use it to see what you actually run |
| `ask` (default) | asks in interactive mode, refuses in headless (`--print`, workflow nodes) |
| `strict` | refuses anything not explicitly allowed |

**Fail-open by default**: if the gate itself breaks, the session keeps working.
Set `PI_GUARD_FAIL=closed` if you would rather block than pass.

## Install

```bash
pi install npm:@lux/pi-guard
```

Requires the latest Pi release and Node.js 22.19 or newer.

## Usage

```text
/guard              # current mode, deny list, and the audit log path
```

## Configuration

| Variable | Meaning |
| --- | --- |
| `PI_GUARD_MODE` | `off` / `audit` / `ask` / `strict` |
| `PI_GUARD_FAIL` | `open` (default) / `closed` — what happens when the gate errors |
| `PI_GUARD_AUDIT` | audit log path (default `<agentDir>/guard.json` neighbours) |
| `PI_GUARD_WRITE_SCOPE` | restrict which paths writes may touch |

Repeated identical tool calls are counted per process and flagged after 10 hits
(off by default).
