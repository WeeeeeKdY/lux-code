# pi-sessions

Session discovery and cross-session messaging for Pi.

Each session is its own jsonl file and the agent cannot see any other one. This
extension opens three doors:

| Tool | |
| --- | --- |
| `list_sessions` | other sessions on this machine: id, cwd, title, last activity, whether it is running |
| `read_session` | recent turns of another session |
| `ask_session` | synchronously ask another session one question, continuing its own context |
| `send_session_message` | drop a message in another session's inbox, without waiting |

Deliberate constraints:

- **nothing is injected automatically** — the session list never enters context
  unless the model calls for it (saves tokens, and keeps other people's sessions
  out of the current conversation)
- **a busy session cannot be asked** — a live `.lock` file means another process
  owns it, and two writers would fork the context
- recursion is depth-limited, so `ask_session` cannot loop forever

## Install

```bash
pi install npm:@lux/pi-sessions
```

Requires the latest Pi release and Node.js 22.19 or newer.

## Command

```text
/sessions               # summary of sessions found from this cwd
```

## Configuration

| Variable | Meaning |
| --- | --- |
| `PI_SESSION_ASK_CROSS_CWD` | allow `ask_session` across working directories |
