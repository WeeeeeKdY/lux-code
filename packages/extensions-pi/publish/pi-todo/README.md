# pi-todo

A todo tool, so the agent writes its plan down and sees its progress at the start
of every turn.

Two lessons baked in:

1. **The schema is a flat `Type.Object`** with one literal `action` — a top-level
   union gets rejected with a 400 by strict OpenAI-compatible gateways, which kills
   the whole session.
2. **Required fields are validated in the handler**, because not every gateway
   honours `required` in the schema.

State lives in memory and a per-session Map: a todo list is scaffolding for the
current piece of work, and restoring it across sessions is rarely worth it —
anything that should survive belongs in memory.

## Install

```bash
pi install npm:@lux/pi-todo
```

Requires the latest Pi release and Node.js 22.19 or newer.

## Tool

```text
todo(action, ...)     # add / update / list / clear
```
