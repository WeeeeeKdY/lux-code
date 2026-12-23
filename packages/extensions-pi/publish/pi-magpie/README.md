# pi-magpie

Registers a local [magpie](https://github.com/) gateway as a Pi provider.

The model list on a gateway changes all the time — routes get added, prices and
context windows change — and Pi only knows the models listed explicitly in
`models.json`. This extension fetches `/v1/models` at startup, so the provider is
registered with whatever the gateway currently serves. If the gateway is not
running, the provider is not registered at all (no empty shell provider).

## Install

```bash
pi install npm:@weeeeekdy/pi-magpie
```

Requires the latest Pi release and Node.js 22.19 or newer.

## Configure it

Two ways, both write the same file (`<agentDir>/magpie.json`, e.g. `~/.pi/agent/magpie.json`):

```bash
# from inside pi — changes take effect immediately
/magpie                                  # status: gateway, filter, how many models
/magpie url http://127.0.0.1:3425/v1     # point at another gateway
/magpie key <api-key>                    # local gateway ignores it; a proxy may not
/magpie models auto/*,deepseek-*         # only expose these (prefix with * allowed)
/magpie models all                       # expose everything the gateway serves
/magpie reload                           # re-fetch and re-register
```

…or edit the file directly:

```json
{
  "baseUrl": "http://127.0.0.1:3425/v1",
  "apiKey": "magpie",
  "models": ["auto/*"]
}
```

| Key / variable | Default | Meaning |
| --- | --- | --- |
| `baseUrl` / `MAGPIE_BASE_URL` | `http://127.0.0.1:3425/v1` | gateway address |
| `apiKey` / `MAGPIE_API_KEY` | `magpie` | bearer token — the local gateway does not check it |
| `models` | empty = all | allowlist of model ids (`prefix*` matches by prefix) |

Environment variables win over the file (handy for CI / a one-off run); the file is what
`/magpie …` edits.

The provider is named `magpie`; its models show up in the model picker and in
`pi --list-models` on the next start.
