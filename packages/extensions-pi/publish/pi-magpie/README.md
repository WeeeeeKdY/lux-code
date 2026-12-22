# pi-magpie

Registers a local [magpie](https://github.com/) gateway as a Pi provider.

The model list on a gateway changes all the time — routes get added, prices and
context windows change — and Pi only knows the models listed explicitly in
`models.json`. This extension fetches `/v1/models` at startup, so the provider is
registered with whatever the gateway currently serves. If the gateway is not
running, the provider is not registered at all.

## Install

```bash
pi install npm:@lux/pi-magpie
```

Requires the latest Pi release and Node.js 22.19 or newer.

## Configuration

| Variable | Default |
| --- | --- |
| `MAGPIE_BASE_URL` | `http://127.0.0.1:3425/v1` |
| `MAGPIE_API_KEY` | any value — the local gateway does not check it |

The provider is named `magpie`; its models show up in the model picker and in
`pi --list-models` on the next start.
