# pi-render-ui

> `render_ui`: lets the model emit interfaces, not just text.

Replies stay markdown. When something really is better as an interface — a
dashboard, a metric comparison, a table, a draft form, a timeline — the model
calls `render_ui` with a short OpenUI Lang program, and the front end renders it.

Three deliberate choices:

1. **The grammar is not in the system prompt.** That costs 800+ tokens every turn.
   Only a one-line snippet goes in, pointing at the bundled `openui-lang` skill,
   which loads only when the model is actually about to render something.
2. **Validation fails hard.** OpenUI silently drops named parameters and orphaned
   variables; without a hard stop the user gets a half-empty interface and nobody
   knows why.
3. **The source program is passed through** to the front end in the tool result,
   so it can be re-rendered, edited and cached.

## Install

```bash
pi install npm:@lux/pi-render-ui
```

Requires the latest Pi release and Node.js 22.19 or newer. The package ships the
`openui-lang` skill; it is loaded with the package.

## Tool

```text
render_ui(lang)         # OpenUI Lang program → rendered interface
```
