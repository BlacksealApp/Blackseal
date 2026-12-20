# Blackseal token bench v1

Run with Node 22 or newer from the unpacked directory. No packages or network access are required for analysis. The bench reads local Claude Code JSONL transcripts. Live trials use your usual provider and quota.

## Historical baseline · December 20, 2026

The accompanying token-baseline.json covers 24 top-level Claude transcripts from the Blackseal repository folder on one Mac. This narrower sample uses explicit filters and differs from the earlier 19-session survey.

| Sample | Requests | Processed | Fresh | Peak input |
|---|---:|---:|---:|---:|
| 14 coding sessions | 974 | 162,085,272 | 8,097,542 | 366,707 |
| 1 short worker turn | 5 | 961,108 | 11,311 | 195,053 |

455 coding requests above 160k input accounted for 115,242,667 processed tokens (71.1%). These are whole requests. Their share is **not** a savings estimate. Exact duplicate tool results within files accounted for 382,442 of 44,318,389 bytes (0.86%). This misses overlapping excerpts and reformatted results. The short worker read 949,797 cached tokens. Its caller and review were not identified.

Test the 160k window first on sessions that actually cross it. Track summary overhead and fresh tokens alongside cache reads. For delegation, compare fresh versus reused workers on the same task after equivalent prior work, then measure automatic return separately. Check that the caller gets the right answer without a second reporting call.

## Reproduce a profile

    node --test test/token-bench.test.cjs
    node scripts/token-bench.cjs profile /path/to/claude-project > profile.json

Use a frozen directory of top-level .jsonl files. A long session has at least 20 distinct assistant requests and a Bash, Read, Edit or Write call. A short worker starts with the Blackseal task header and has 1–10 requests before the next user text. These cohorts can overlap. The header can include user-assigned tasks. Inspect the assignment locally before drawing conclusions. Files sharing request IDs with earlier files are skipped and counted. Nested subagents are excluded unless added explicitly in a paired run.

## Run a controlled pair

    node scripts/token-fixture.cjs setup trial-A longCoding
    node scripts/token-fixture.cjs setup trial-B longCoding

Use a new directory per trial. Repeat with shortDelegation for the second workload. Open only the generated project in the build being tested. Send each printed paragraph separately, waiting for completion in the same chat. The long exercise has 12 turns. It tests context reuse and may stay below compaction thresholds. For a compaction study, use the same longer task sequence on both builds and confirm threshold exposure in the baseline. The short exercise requires one worker and a caller review. Verify actual delegation and the returned total. A direct answer fails this exercise.

    node scripts/token-fixture.cjs check trial-A longCoding
    node scripts/token-fixture.cjs check trial-B longCoding

Review generated code before checking. The checker executes the local summary module, tests it on extra inputs, and checks every daily total and source data file. Use the matching workload argument. Record failures and retries. Never silently discard failed trials.

Keep build IDs, model versions, effort, tools, OS, CLI version, warm-up history, cache conditions and acceptance results with the experiment. Change one setting at a time. Alternate A/B order across at least five pairs per workload and report failure counts. Keep cold and warm results separate.

## Compare and share

Create a private pairs.json beside the logs. Each entry is one matched pair. Use actual filenames and request boundaries. The example splits each parent after request 2. Ranges are inclusive, one-based and count distinct non-synthetic assistant message IDs in file order. Include every retry, child and continuation once. Use whole files for isolated chats. Exclude unrelated history by range, keeping any cached input charged to the selected requests.

```json
[
  {
    "workload": "longCoding",
    "baseline": {"passed": true, "session": ["a.jsonl"]},
    "candidate": {"passed": true, "session": ["b.jsonl"]}
  },
  {
    "workload": "shortDelegation",
    "baseline": {
      "passed": true,
      "caller": [{"file": "parent-a.jsonl", "last": 2}],
      "worker": ["worker-a.jsonl"],
      "review": [{"file": "parent-a.jsonl", "first": 3}]
    },
    "candidate": {
      "passed": true,
      "caller": [{"file": "parent-b.jsonl", "last": 2}],
      "worker": ["worker-b.jsonl"],
      "review": [{"file": "parent-b.jsonl", "first": 3}]
    }
  }
]
```

    node scripts/token-bench.cjs compare pairs.json > results.json

Set passed only after verifying the exercise. The operator certifies matching tasks, complete logs and checks. The analyzer requires passing sides, matching model sets by role, unique request IDs across selections and complete counters. It merges repeated message chunks by maximum counter. It cannot detect omitted logs or verify a build label.

Processed sums plain input, cache writes, cache reads and output. Fresh excludes reads. Neither measures dollars. Peak is the largest input including cache. Reduction is 100 × (baseline − candidate) / baseline, negative for regressions and null for zero denominators. Groups use summed tokens and show the worst individual processed reduction.

Share successful results.json with a sanitized experiment description and failure count. Output contains fixed labels and numeric statistics only. Keep transcripts, manifests, prompts from real sessions and error output private.

## Tool traffic

The tools object counts unique calls, matched result bytes, requests with multiple calls and the first assistant request following one or more tool results. Follow-up tokens include the entire request. A new user prompt resets the association. Categories are fixed to prevent leakage of custom tool names. ReadWithImage counts the full serialized result if it contains an image. Missing or unmatched replies contribute no matched bytes. Use persisted transcripts because live partial assistant blocks may undercount output.

See token-results.md and token-results.json for the first paired trials.
