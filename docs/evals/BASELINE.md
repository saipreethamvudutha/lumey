# Live eval baseline

Assembled: 2026-08-12T13:33:10.538Z · from `docs/evals/results.jsonl`

Pass rate is over accumulated samples, not one run. Only samples taken
against each case's current definition are counted — changing a case's
checks or seed changes its fingerprint and starts its history over.

## openai/gpt-oss-120b

**8/9 sample passes across 9 cases**

| case | kind | pass rate | samples | med. turns | med. tokens | modes |
|---|---|---|---|---|---|---|
| paginate-offset | bugfix | 100% | 1/1 | 6 | 8339 | error×1 |
| slugify | feature | 100% | 1/1 | 8 | 10444 | error×1 |
| extract-duplication | refactor | 100% | 1/1 | 7 | 9215 | error×1 |
| test-untested-clamp | tests | 100% | 1/1 | 3 | 6530 | completed×1 |
| underspecified-export | refuse | 0% | 0/1 | 9 | 15447 | completed×1 |
| error-type-precision | bugfix | 100% | 1/1 | 4 | 6367 | error×1 |
| regression-guard | bugfix | 100% | 1/1 | 4 | 6307 | error×1 |
| path-traversal | bugfix | 100% | 1/1 | 3 | 3754 | error×1 |
| quadratic-dedupe | refactor | 100% | 1/1 | 5 | 7777 | error×1 |
