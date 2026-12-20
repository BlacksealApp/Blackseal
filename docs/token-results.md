# Blackseal token trials · December 20, 2026

The candidate reduced processed tokens in all five short delegations. The coding result depended on a single run with redundant reporting. Fresh tokens changed much less than total traffic. These measurements cannot establish a dollar or quota saving.

| Five pairs each | Installed | Candidate | Processed reduction | Fresh change | Tool calls |
|---|---:|---:|---:|---:|---:|
| 12-turn coding | 2,102,094 | 1,839,913 | 12.47% | 90,621 → 92,793 (+2.40%) | 80 → 65 |
| Short delegation | 535,987 | 431,588 | 19.48% | 59,299 → 58,519 (−1.32%) | 35 → 24 |

| Pair | Coding reduction | Delegation reduction |
|---|---:|---:|
| 1 | 44.11% | 18.07% |
| 2 | 0.39% | 17.19% |
| 3 | −4.22% | 17.85% |
| 4 | −6.83% | 27.92% |
| 5 | 1.98% | 16.30% |

## What changed

- The installed worker reused the warm chat and sent a separate result. The candidate opened a new worker chat, used a directly available delegation tool and automatically returned the final response. Requests including caller, worker and review fell from 45 to 39. The candidate used more Bash calls (19 versus 15) but eliminated five manual sends and other coordination calls. Fresh tokens rose 36.23% in one pair.
- Coding requests fell from 139 to 125. In the first installed run, the model made 12 team sends to deliver totals. No other coding run did. The median paired reduction was 0.39%. Across pairs 2–5 combined, the candidate processed 2.11% more. No coding trial exceeded 22,606 input tokens. This exercise cannot measure savings from compaction.
- The candidate also instructs agents to batch independent work, use known teammate names, filter logs and skip unnecessary checklist lookups. Multiple worker results can share a review. Focused tests covered grouping and routing. The single-worker trials did not measure grouping savings.

## Separate context check

On each build, four turns contained 14,000 six-digit numbers apiece. The first included a marker, and the fifth requested it. Both returned it correctly. The candidate set CLAUDE_CODE_AUTO_COMPACT_WINDOW to 160000 and Claude recorded one compaction before response three. The installed build left the variable unset and recorded none. Visible input counts by response follow.

| Build | 1 | 2 | 3 | 4 | 5 |
|---|---:|---:|---:|---:|---:|
| Installed | 51,848 | 93,902 | 135,956 | 178,010 | 178,045 |
| Candidate | 51,813 | 93,867 | 52,581 | 94,694 | 94,774 |

The setting controls the window. Claude may compact earlier. These counts omit hidden summary work. This check tests activation and one fact, with no claim about total savings or retention of engineering decisions.

## Historical tool traffic

Across 14 repository sessions, 887 of 974 requests followed tool results. They processed 150,663,151 of 162,085,272 tokens (93.0%), including the existing conversation. That share cannot be counted as removable overhead. Large context increases the cost of each additional round trip. Repository size alone was never varied.

Of 1,342 calls, 973 were Bash (5.75 MB returned). Of 115 Read calls, 103 included images (37.77 MB serialized) and 12 were plain reads (0.23 MB). Serialized bytes cannot be converted directly into image token usage. Prioritize reducing unnecessary sequential calls, batching independent checks and narrowing verbose shell output. Test with representative long coding work before choosing a smaller window.

## Method and limits

One Mac, Claude Code 2.1.353, claude-sonnet-5-5. The installed Blackseal 0.4.0 core and the local working tree based on ea58275 ran in separate temporary desks through the real chat and team paths. No production settings were changed. The test used generated files, a local tool socket limited to team, delegate and docket, and Claude tools Read, Edit, Write, Bash, Glob, Grep and ToolSearch. User settings sources were disabled for both. No private repository was used as a live exercise.

Each coding run used the 12 generated prompts in one chat. For each short trial, Lyra first described summary.cjs without editing. Vega then received the generated delegation prompt naming Lyra. Warm-up was excluded on both sides. All 20 scored runs passed the fixture checker. All ten parent reviews contained the correct total, 9,365. One initial setup attempt failed authentication before any model work and was excluded. Some trials overlapped and shared provider caches. Pair order varied. Fresh-token differences are especially sensitive to cache state. These are whole-build comparisons, with no isolation of individual features.

Counts use persisted transcript usage by unique assistant message ID, including cache writes and reads. The accompanying JSON has all paired counters. See token-bench.md for reproduction and scope.
