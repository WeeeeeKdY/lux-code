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

| Variable | Meaning |
| --- | --- |
| `PI_MEMORY_MODE=off` | disable injection and writes (subagents use this) |
| `PI_MEMORY_INJECT` | override how much is injected per turn |
| `PI_MEMORY_ARCHIVE` | where the archive lives |
| `PI_MEMORY_MODEL` | embedding model (default `Xenova/bge-small-zh-v1.5`) |
| `PI_MEMORY_MODEL_DIR` | embedding model cache directory |
| `PI_MEMORY_DEBUG` | verbose logging |

Embeddings come from `@huggingface/transformers`, which is a normal dependency of
this package. The model is downloaded on first use; without it, search falls back
to keywords.
