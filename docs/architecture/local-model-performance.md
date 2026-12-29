# Local model performance

Measured on one laptop: Windows 11, NVIDIA RTX 4050 with 6 GB, 16 GB of memory, Ollama
0.40.25, model `ibm/granite4:tiny-h` (6.9B parameters in a 4 GB file). Your computer and model will differ, so
measure your own; see the end of this page.

## Team missions

`node scripts/mission-benchmark.mjs 3` gives six small JavaScript goals to a team, three
times each, in slightly different words. Every goal needs code, tests and a package.json. The
result is graded by checks that neither the agents nor Lumey can see.

| Goal | Finished and correct | Time when finished | Tokens when finished |
|---|---|---|---|
| Count words | 3 of 3 | 37 to 167 s | 25,000 to 63,000 |
| Split a list into chunks | 3 of 3 | 36 to 61 s | 19,000 to 38,000 |
| Convert temperatures | 2 of 3 | 38 s, 46 s | 14,000 to 27,000 |
| Text to web address | 1 of 3 | 86 s | 62,000 |
| Shopping cart class | 1 of 3 | 149 s | 54,000 |
| Seconds to "1h 2m 5s" | 1 of 3 | 78 s | 93,000 |
| **All** | **11 of 18** | half within 61 s | |
| **Handed over as finished, but wrong** | **0 of 18** | | |

The other seven stopped as **Blocked** and said why, after 2 to 14 minutes and 134,000 to
353,000 tokens. In one of them the code was right and the tests the agents wrote were wrong.

What this means: with a model this small, expect about 6 in 10 goals of this size to be
finished. The last row matters most to us: work that is handed over as finished and is wrong.
It was zero here, but 18 missions are too few to promise that, so read what you accept.

**Small changes matter to small models.** The model runs almost without chance, so the same
words give nearly the same result every time, and other words can change it. Temperatures
worked in the first two wordings and failed in the third. If a mission is blocked, saying the
goal differently is worth a try. An earlier run without different wording finished 6 of 12,
also with none wrong; its repeats were nearly copies of each other, so it says less.

Lumey was improved while watching the first four of these goals, so they flatter it a little.
Chunks and seconds were new to it when first tried.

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
LUMEY_EMAIL=you@example.com LUMEY_PASSWORD=... node scripts/mission-benchmark.mjs 3
```

Six goals, three times, took about 50 minutes on this laptop. It creates 18 small projects.
