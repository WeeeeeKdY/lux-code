# pi-plannotator-auto

Puts the turn's proposal in front of the reader in [Plannotator](https://pi.dev/)
without anyone typing a command.

The flow:

1. a grilling skill is armed for the session
2. the agent finishes a turn that is long enough and shaped like a document
3. the turn is written to a markdown file and opened in Plannotator
4. the reader annotates and submits
5. the annotations come back as a user message, and the agent revises

## Install

```bash
pi install npm:@lux/pi-plannotator-auto
```

Requires the latest Pi release and Node.js 22.19 or newer, plus the `plannotator`
CLI on `PATH` or in `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`.

## Commands

```text
/annotate-last          # annotate the last assistant message now
/plannotator-auto       # status, arm/disarm, and re-detect the CLI
```

## Configuration

| Variable | Meaning |
| --- | --- |
| `PI_PLANNOTATOR_BIN` | explicit path to the `plannotator` binary |

The extension is a thin wrapper over `plannotator annotate`. It also enables the
browser channel when Paseo or t3 is the host.
