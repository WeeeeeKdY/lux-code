# pi-stats

Cost and usage stats for Pi.

Pi reports `usage.cost.total` on every assistant message but keeps no running
total. This extension adds:

1. `message_end` accumulates tokens and spend for the session, shown in the status bar
2. `/stats` shows the session and today's total (persisted in `<agentDir>/stats.json`)
3. one reminder when today's spend passes `PI_DAILY_BUDGET`

It only reminds — it never cuts the session off. Being interrupted mid-task is
worse than the money; the number is put in front of you and you decide.

## Install

```bash
pi install npm:@lux/pi-stats
```

Requires the latest Pi release and Node.js 22.19 or newer.

## Command

```text
/stats              # this session, and today
```

## Configuration

| Variable | Meaning |
| --- | --- |
| `PI_DAILY_BUDGET` | daily budget in USD (unset = no reminder) |
