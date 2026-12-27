# Local model performance

Measured on one laptop: Windows 11, NVIDIA RTX 4050 with 6 GB, 16 GB of memory, Ollama
0.40.25, model `ibm/granite4:tiny-h` (6.9B parameters in a 4 GB file). Your computer and model will differ, so
measure your own; see the end of this page.

## Team missions

`node scripts/mission-benchmark.mjs 2` gives six small JavaScript goals to a team, twice
each. Every goal needs code, tests and a package.json. The result is graded by checks that
neither the agents nor Lumey can see.

| Goal | Finished and correct | Time | Tokens |
|---|---|---|---|
| Convert temperatures | 2 of 2 | 32 s, 38 s | 14,000 |
| Count words | 2 of 2 | 45 s, 69 s | 34,000 to 58,000 |
| Split a list into chunks | 2 of 2 | 41 s, 48 s | 19,000 |
| Shopping cart class | 0 of 2, blocked | 622 s, 280 s | 175,000 to 191,000 |
| Text to web address | 0 of 2, blocked | 93 s, 290 s | 97,000 to 246,000 |
| Seconds to "1h 2m 5s" | 0 of 2, blocked | 260 s, 293 s | 167,000 to 194,000 |
| **All** | **6 of 12** | | |
| **Handed over as finished, but wrong** | **0 of 12** | | |

What this means: with a model this small, expect about half of such goals to be finished.
The rest stop as **Blocked** with the reason. The last row matters most to us:
work that is handed over as finished and is wrong. It was zero here, but twelve missions are
too few to promise that, so read what you accept.

Lumey was improved while watching the first four of these goals, so they flatter it a little.
The other two, chunks and seconds, were new to it when first tried. In an earlier version
the cart goal was finished correctly once.

### What the hidden checks taught us

Before they existed, "the tests pass and the reviewer approved" looked like success. In one
mission it was not: the code dropped the dashes the goal asked for, the tests expected the
same mistake, and the reviewer approved it.

We then gave the reviewer eight small changes with known answers, four right and four wrong,
all with passing tests. Reading the code, this model approved all eight. Asked for examples
from the goal alone, which Lumey then ran, it noticed the fault in 10 of 12 attempts on
broken code, and raised 4 false alarms in 12 attempts on correct code. Two of those false
alarms, and two of the ten catches, came from comparing whole objects, which Lumey no longer
does. It now asks for a fix only when two examples disagree, and shows a single one to you.
These rules were chosen on this small sample, so treat the numbers as a direction, not a rate.

## Long conversations

A task that needs more context than Ollama's default window. The old code used the
OpenAI-compatible route, where the start of a long prompt is dropped without a word.

| | Before | After |
|---|---|---|
| Finished correctly | 0 of 10 | 20 of 20 |

On short tasks there was no clear difference: 9 of 36 before, 26 of 81 after.

## What Lumey does by itself

- Asks for the window the model supports, up to 32,768 tokens, and never sends a prompt that would be cut. If one does not fit, the history is shortened and sent again.
- Keeps the start of every prompt the same, so the server can reuse its cache.
- Loads the model when Lumey starts.
- Lets one request at a time use the GPU. If you raise `OLLAMA_NUM_PARALLEL`, set the same value for Lumey; each extra slot needs memory for its own window.
- Uses a temperature of 0.2 unless the model file names one. Ollama's default of 0.8 suits stories, not code.
- Notices a model that is stuck repeating itself, and asks it to go on differently instead of sending the same prompt again.
- Uses no model for things code can decide: order of work, merging, running tests, finding missing or unreadable files, and import fixes that are certain.

**Models → Check** shows the window, whether the model can call tools, and how much of it
fits in graphics memory. If it does not all fit, choose a smaller model or lower
`LUMEY_MODEL_CONTEXT_TOKENS`.

## Settings that help

| Setting | Effect |
|---|---|
| `OLLAMA_KEEP_ALIVE=30m` | Keeps the model loaded between runs |
| `OLLAMA_FLASH_ATTENTION=1`, `OLLAMA_KV_CACHE_TYPE=q8_0` | Less memory for the window |
| `LUMEY_LOCAL_MODEL`, `LUMEY_LOCAL_MODEL_URL` | Which model, and where its server is |
| `LUMEY_MODEL_TIMEOUT_MS` | Longest wait for one reply (300 seconds for local models) |
| `LUMEY_MODEL_CONTEXT_TOKENS` | Limit for one prompt; found automatically if unset |
| `LUMEY_API_FALLBACK` | `off` (default), `ask` or `auto`; see [model routing](../modules/MODEL-ROUTING.md) |
| `LUMEY_EMBED_MODEL` | Model for recalling project memory, for example `nomic-embed-text` |

When memory is short, everything slows down. Close other programs before blaming the model:
running our test suite beside the model left under 200 MB free and made both crawl.

## Measure your own model

```bash
LUMEY_EMAIL=you@example.com LUMEY_PASSWORD=... node scripts/mission-benchmark.mjs 2
```

Six goals twice took about 35 minutes on this laptop. It creates twelve small projects.
