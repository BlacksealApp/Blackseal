# Blackseal vs Claude Code · 20 December 2026

**The 100× cost and 10× speed targets failed.** The Blackseal configuration cost less in all five short comparisons with Claude's native subagent. It finished sooner in three of those five. Solo Claude Code won every short comparison on both cost and elapsed time.

## Five independent interval-repair trials per mode

| Mode | Mean estimated USD | Mean seconds | Calls per task | Requests per task | Checks passed |
|---|---:|---:|---:|---:|---:|
| CLI solo | 0.05021 | 6.47 | 2.8 | 3.4 | 5/5 |
| CLI native Agent | 0.08985 | 14.80 | 5.0 | 6.0 | 5/5 |
| Blackseal delegated | 0.07527 | 13.83 | 4.4 | 6.2 | 5/5 |

Against native delegation, Blackseal spent 16.2% less and took 6.5% less time across all runs. Its worst paired cost was 99.1% of native and its worst paired time was 105.5%. Against solo it cost 49.9% more and took 113.7% longer. At the solo means the desired thresholds are about $0.00050 and 0.65 seconds. The automated gate requires every pair to meet both ratios and pass correctness.

Each agent received a new identical broken interval-union implementation and passing test for separate intervals. The checker ran the submitted tests, required an assertion failure on the old implementation, checked input preservation, negative and fractional endpoints, duplicates, empty and nested spans, 50 generated examples and a 30,000-span case. Passing establishes these behaviors. It does not prove asymptotic complexity or general code quality.

## Sustained work

| Mode | Estimated USD | Seconds | Calls | Requests |
|---|---:|---:|---:|---:|
| CLI solo | 0.21940 | 47.24 | 13 | 25 |
| CLI native Agent | 0.25199 | 56.31 | 17 | 29 |
| Blackseal delegated | 0.18565 | 57.23 | 16 | 29 |

One 12-turn run per mode. The first turn repaired aggregation of non-void rows and computed a daily total. The two delegated modes assigned that work to a same-model worker. Eleven further requests continued in the caller chat. All 12 totals, original data and extra function checks passed in all three modes. Blackseal used 391,136 cache-read tokens versus 544,402 solo and 598,991 with native delegation. It cost 15.4% less than solo and 26.3% less than native delegation, taking 21.2% and 1.6% longer respectively. This is a repeated data-processing exercise, not a large repository study. Treat it as a single observation.

## What ran

One Mac, Node 26.13.0, Claude Code 2.1.353, claude-sonnet-5-5 for every caller and worker, automatic permissions, isolated temporary projects, no personal settings sources. The CLI used its standard built-ins and strict MCP configuration. Blackseal used the working tree, fresh desks, the new Claude Coding Tools option, and the local team and Docket handlers. This option narrows built-ins to file operations, search, shell and tool discovery. The model still has Blackseal delegation. There was no fixture-specific precomputed solution, cheaper worker model or bypass of the parent review. The comparisons measure the whole configuration. A CLI user could also narrow the tool list.

The delegated prompts differed only in the routing instructions. The solo prompt used the same engineering task without delegation. Timing covers dispatch through the final response including tool execution and waiting. It excludes setup, independent grading, app launch and teardown. Costs use the CLI's cumulative total_cost_usd per process, including cache reads and writes. For native Agent the CLI aggregates subagent usage. Blackseal adds both process totals. These are CLI estimates, not subscription charges. Tool counts are distinct tool-use IDs visible in the stream. Some native internal events may be hidden.

Run order varied. The short observations are consecutive groups of three in the raw file. Provider caches and network load were not controlled. Three calibration executions without the new tool profile were excluded after a temporary-directory symlink caused false grading failures. A later fix canonicalizes those paths. No production installation was updated.

## Reproduce from the Blackseal source tree

Use an authenticated Claude CLI and Node 26. Each live command consumes quota. Run each mode once per group, rotate order and keep all runs. Use separate files for each workload. The analyzer itself requires only Node and the raw data.

    node scripts/claude-engineering.cjs solo
    node scripts/claude-engineering.cjs native
    node scripts/claude-engineering.cjs blackseal

Append --long to each command for the 12-turn exercise. The result analyzer returns exit code 1 on a missed target. From the source tree or the extracted report archive run

    node scripts/claude-pairs.cjs solo blackseal < docs/claude-engineering.jsonl
    node scripts/claude-pairs.cjs native blackseal < docs/claude-engineering.jsonl
    node scripts/claude-pairs.cjs solo blackseal < docs/claude-daily.jsonl
    node scripts/claude-pairs.cjs native blackseal < docs/claude-daily.jsonl
