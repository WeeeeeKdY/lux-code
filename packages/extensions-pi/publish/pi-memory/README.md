# pi-memory

Long-term memory for Pi: sessions are archived, notes are embedded, and relevant
memories are injected into the conversation.

- a record is written when a session ends, and on `remember`
- retrieval is embedding search over the archive, with keyword (BM25) fallback
- injection appends a `message`, never rewrites the system prompt — changing the
  prompt would invalidate the whole KV cache prefix on every turn
- every stage degrades silently; it never interrupts a session

## Install

```bash
pi install npm:@lux/pi-memory
```

Requires the latest Pi release and Node.js 22.19 or newer.

## Tools and commands

| | |
| --- | --- |
| `remember` | store a note |
| `recall` | search the archive |
| `/memory` | inspect the store, stats and current mode |

## Configuration

### Embedding model (`<agentDir>/memory.json`)

You can switch the embedding model by editing one file — no environment variables needed:

```json
{
  "embedModel": "Xenova/bge-small-zh-v1.5",
  "embedDtype": "q8",
  "embedPooling": "cls"
}
```

| Key | Default | Meaning |
| --- | --- | --- |
| `embedModel` | `Xenova/bge-small-zh-v1.5` | any ONNX `feature-extraction` model transformers.js can pull; `"off"` = keyword-only (BM25) |
| `embedDtype` | `q8` | `q8` / `fp16` / `fp32` |
| `embedPooling` | `cls` | `cls` (bge family) or `mean` (e5 / MiniLM family) — wrong pooling degrades quality |

**Switching models rebuilds vectors.** Dimensions may differ, so old vectors are not
comparable; the store records which model built them and re-embeds the whole archive in the
background on the next session start. You can also drive it explicitly:

```
/memory model BAAI/bge-m3     # write config + re-embed now
/memory model off             # keyword-only: no model is loaded
/memory reembed               # force a rebuild
/memory stats                 # current model, dim, whether a rebuild is pending
```

### Environment variables

| Variable | Meaning |
| --- | --- |
| `PI_MEMORY_MODE=off` | disable injection and writes (subagents use this) |
| `PI_MEMORY_INJECT` | override how much is injected per turn (`brief` / `full` / `off`) |
| `PI_MEMORY_ARCHIVE=0` | disable the automatic hot/cold archiving run |
| `PI_MEMORY_MODEL` | embedding model — overrides `memory.json` |
| `PI_MEMORY_MODEL_DTYPE` / `PI_MEMORY_MODEL_POOLING` | overrides `memory.json` |
| `PI_MEMORY_OFFLINE=1` | never download the model (pre-fetch it instead) |
| `PI_MEMORY_MODEL_DIR` | embedding model cache directory |
| `PI_MEMORY_DIR` | store directory (default `<agentDir>/memory`) |
| `PI_MEMORY_DEBUG` | verbose logging |

Embeddings come from `@huggingface/transformers`, which is a normal dependency of
this package. The model is downloaded on first use; without it, search falls back
to keywords.
