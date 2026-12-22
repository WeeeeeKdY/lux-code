# pi-subagent

`spawn_subagent`: delegate an independent task to another Pi process.

**Use it when** the task reads a lot of files or produces a lot of intermediate
work, and the main session only needs the conclusion.

**Do not use it when** the task shares context with the main session, or needs
several rounds of back-and-forth with you.

The subagent is a separate `pi` process, so it has its own context, its own tools
and its own cost line. Depth is limited so a subagent cannot spawn subagents
forever.

## Install

```bash
pi install npm:@lux/pi-subagent
```

Requires the latest Pi release and Node.js 22.19 or newer.

## Tool and command

```text
spawn_subagent(task, ...)     # run a task in a child Pi and return only the conclusion
/subagent                     # show depth and recent runs
```
