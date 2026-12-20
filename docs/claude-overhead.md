# Historical short text benchmarks

**The 100× cost and 10× speed targets failed.** The earlier poem trials also included a Blackseal estimate above native. Averages cannot establish a ceiling.

## Ten titles per request

Each request asked for ten different two-word titles for a poem about rain. All five Blackseal requests passed the check for line count, distinctness and format. One native Sonnet delegation failed it. The test does not score relevance, creative quality or a tenfold quality improvement.

| Pair | Native API estimate | Blackseal API estimate | Native seconds | Blackseal seconds | Format |
| --- | ---: | ---: | ---: | ---: | --- |
| Sonnet to Haiku 1 | $0.075736 | $0.054015 | 6.026 | 4.014 | Native failed |
| Sonnet to Haiku 2 | $0.010032 | $0.006610 | 5.137 | 4.066 | Both passed |
| Sonnet to Haiku 3 | $0.072753 | $0.054168 | 5.244 | 4.006 | Both passed |
| Haiku direct 1 | $0.003441 | $0.000184 | 4.387 | 1.491 | Both passed |
| Haiku direct 2 | $0.000381 | $0.000049 | 4.358 | 1.329 | Both passed |

The highest Blackseal-to-native cost ratio was 74.5% for delegation and 12.8% for direct Haiku. The highest time ratios were 79.2% and 34.0%. The required ceilings were 1% for cost and 10% for elapsed time in every pair. Costs use Claude Code list-price estimates, not subscription limits.

The delegation comparison includes the Sonnet caller, a real tool invocation through a fixture bridge and the Haiku worker. The fixture accepts a single delegation and substitutes a local team for the production queue. Direct text compares one Haiku CLI request with a separate lightweight Haiku request. It omits the parent and tools, so its savings apply only to standalone writing. All tests used temporary folders on Mac. Project configuration, cold starts, prior messages and Windows may change results.

## Scope

Direct text was an experimental shortcut and has been removed. These trials do not measure normal engineering work or overnight delegation. The current compact delegation tool defaults to a full worker.

## Reproduce

The first command uses live quota. The two comparisons work offline with the supplied JSONL file and exit with status 1 when the target fails.

```sh
node scripts/claude-overhead.cjs --ten native direct subagent chain chain subagent direct native chain subagent > results.jsonl
node scripts/claude-pairs.cjs native direct < docs/claude-ten-results.jsonl
node scripts/claude-pairs.cjs subagent chain < docs/claude-ten-results.jsonl
```

The first two chain rows have null worker fresh-token and combined processed-token fields because the parser undercounted streamed output. Costs and timing are independently measured. The third pair ran after the fix. Replaying the comparison uses cost, time and validation, never a guessed token count.

## Earlier poem trials

On macOS with Claude Code 2.1.353, a short Sonnet 5.5 to Haiku 5.5 delegation averaged 3.14 seconds in Blackseal and 4.87 seconds with Claude Code's built-in Agent tool. Both paths returned valid two-line poems. The sample is too small to establish a 1% overhead ceiling or a tenfold speedup.

| Path | Seconds | Tokens processed | Estimated API cost |
| --- | ---: | ---: | ---: |
| Native Agent, first | 4.889 | 70,705 | $0.073332 |
| Blackseal compact, first | 3.213 | 41,480 | $0.085306 |
| Native Agent, repeat | 4.851 | 70,614 | $0.072153 |
| Blackseal compact, repeat | 3.061 | 41,469 | $0.053327 |

The first compact run cost 16% more at list prices. The repeat cost 26% less. Sonnet wrote 20,384 cache tokens in the first compact run and 12,195 in the repeat. Cache state was uncontrolled. The CLI's list-price estimates do not measure subscription consumption.

The Blackseal processed-token totals in this earlier table are provisional. The worker stream could report partial output before the final count. The fix now accounts for final usage. List-price estimates came separately from Claude Code’s result events. The native path reports both models in modelUsage. Blackseal adds the separate worker to the caller. Process time includes CLI startup and the local bridge. The test uses a temporary project, a synthetic team, a preapproved fixture tool and no session persistence. It excludes Electron rendering, production queue delays, project-specific roles and other concurrent work. The native CLI uses the local user's configured tools. This was a Mac CLI comparison, not a reproduction of the Windows session.

## What changed

A compact text tool is available up front in eligible Claude chats. It forwards to the same checked delegation path as team delegate with inline=true. The agent can use a teammate name or a unique Claude model family. One tool-free worker returns its answer directly, without a result message, follow-up wake or Docket calls. The caller needed three requests before the compact tool and two afterward. Full delegation remains available for tools, roles, ongoing work and larger answers.

Earlier isolated worker measurements averaged 7.23 seconds for full delegation and 1.77 seconds inline. Those trials preceded the compact caller tool. They exclude the parent and should be compared separately.

## Repeat the checks

These commands use live Claude quota. Run from the repository root.

- `node scripts/claude-overhead.cjs subagent chain` compares both models together. Reverse the arguments on alternating runs.
- `node scripts/claude-overhead.cjs native chat full inline` measures direct Haiku CLI, Blackseal chat, a full worker with a simulated recipient and an inline worker.
- Record processed tokens, cache writes, reads, output, total estimated cost, elapsed time and correctness. Keep the same CLI, model versions and settings. The poem check validates format and, for the compact chain, verbatim delivery. It does not grade creative quality.

Before extending the result to the whole app, measure paired cold and warm runs on Windows and Mac, including long chats, code edits and tool-heavy tasks. Compare against native Claude Code and the previous Blackseal release separately.
