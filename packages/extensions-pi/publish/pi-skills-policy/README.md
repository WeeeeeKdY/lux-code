# pi-skills-policy

Turn skills on and off per workspace or globally, so disabled skills never reach
the system prompt.

In `before_agent_start` the extension reads the two policy layers —
`<cwd>/.pi/skills.json` for this workspace (`.lux/`, `.lyu/` for those hosts) and
`<agentDir>/skills.json` globally — takes the union of their `disabled[]`, and
removes the matches from `event.systemPromptOptions.skills`. The engine re-renders
the `<skills>` section from the shortened array, so a disabled skill costs nothing.

## Install

```bash
pi install npm:@lux/pi-skills-policy
```

Requires the latest Pi release and Node.js 22.19 or newer.

## Commands

```text
/skills                    # open the panel (local page on 127.0.0.1)
/skills list               # one-line summary in the terminal
/skills off <name…>        # disable without opening the page
/skills on <name…>
```

Add `-g` / `--global` to act on the global layer instead of the workspace one.

The panel groups skills by source; unticking one saves it to the policy file
immediately.

## Configuration

| Variable | Meaning |
| --- | --- |
| `SKILLS_POLICY_PORT` | port for the local panel |
| `SKILLS_POLICY_NO_OPEN` | do not open a browser automatically |
