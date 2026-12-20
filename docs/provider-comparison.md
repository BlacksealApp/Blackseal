# Blackseal efficiency checks · December 20, 2026

The working tree improved Claude's estimated cost in all ten short comparisons. Speed improved in four. No configuration met the target of 100× cheaper and 10× faster on every pair.

| Workload | Valid pairs | CLI → Blackseal time | Estimated cost change | Processed token change |
|---|---:|---:|---:|---:|
| Claude Sonnet 5.5 solo repair | 5 | 5.81 → 6.13 s | −32.1% | −40.2% |
| Claude Sonnet 5.5 delegated repair | 5 | 14.63 → 14.13 s | −22.1% | −35.8% |
| Claude Sonnet 5.5 solo, 12 turns | 1 | 43.78 → 41.34 s | −23.8% | −34.3% |
| GPT-6.3 Astra via Codex, solo repair | 1 | 21.63 → 19.72 s | unavailable | +0.09% |
| Gemini 4 Neon High via Antigravity, solo repair | 1 | 43.69 → 35.06 s | unavailable | −40.8% |

Times are arithmetic means. Percent changes compare sums within each row. The JSON report expresses savings as positive reductions. CLI cost estimates are not invoices. GPT and Gemini counters use different provider conventions. Do not pool models or convert time to dollars. Codex reported 19,805 uncached input tokens in Blackseal versus 11,096 in the CLI. This deserves investigation before claiming cost savings.

## Boundaries

- The repair task fixes overlapping intervals and requires a regression test. The independent grader checks an original-code failure, a fixed-code pass, input preservation, negative and fractional endpoints, generated cases and a 30,000-interval case. The sustained task checks 12 daily totals, original data and additional summary behavior. These checks cover the fixtures only.
- Solo prompts were identical in each comparison. Delegation added harness-specific routing. Timing includes dispatch and model work through the final reply, excluding independent grading. CLI and Blackseal were run on one Mac, with some overlapping trials. Cache warmth, service load and tool availability varied. Only the Claude repair pairs were repeated five times.
- Claude used the opt-in Claude Coding Tools setting on the Blackseal side. All Claude trials used the same Sonnet model. The CLI retained its normal built-ins. Claude's solo repair cost averaged $0.04772 versus $0.03240 in Blackseal. Delegated averages were $0.09303 versus $0.07248. Solo Blackseal was faster once in five pairs and delegated Blackseal three times in five.
- Codex and Gemini completed the Blackseal delegation checks in 51.15 s and 87.13 s respectively. Three native Codex attempts lacked a verifiable completed child. The last passed code grading but failed delegation validation. Codex exec reported no resolved model ID, so its requested model is used. The Gemini CLI returned no usable native delegation and reported a quota limit on retry. Neither has a valid delegated comparison.
- The first three Gemini calibration runs failed. The temporary agent profile lacked the installed tool cache. The harness now checks the local CLI stamp and loads the matching tool names. A subsequent native solo attempt failed before measured work and a retry passed. The raw data retains all failures.
- OpenRouter passed offline routing checks through both Claude and Codex harnesses using a fake key. No paid request was made. No live OpenRouter model was selected. Costs and speed remain unverified.
- These measurements span development on top of 0d7232a. Shared instructions and receipt handling evolved during the trials. They are not an isolated measurement of any one change. The separate Task Modes Pilot lookup was tested locally and was off during the live trials.

## Deployment

At verification, GitHub main, local HEAD, the installed app and the running daemon matched 0d7232a. Automatic wake was on. Claude Coding Tools and Task Modes Pilot were off. The previous automatic returns and default Claude compaction window are installed. The new cross-provider changes are local and require an updated build. Git push by itself does not replace the installed app.

## Reproduce

In the extracted report directory, regenerate the comparison without network access or dependencies.

    node scripts/provider-report.cjs docs/solo-and-team.jsonl docs/provider-trials.jsonl

For new trials, run the following from the corresponding Blackseal source tree using Node 26 and signed-in local CLIs. These commands consume quota. Save JSON lines, vary order and preserve failed attempts. Gemini uses temporary profiles in the local Antigravity agents directory and requires a matching Blackseal tool cache. The provider runner supports Codex and Antigravity on the Mac tested here.

    node scripts/claude-engineering.cjs solo
    node scripts/claude-engineering.cjs blackseal-solo
    node scripts/claude-engineering.cjs native
    node scripts/claude-engineering.cjs blackseal
    node scripts/provider-engineering.cjs codex solo gpt-6.3-astra
    node scripts/provider-engineering.cjs antigravity blackseal-solo gemini-4-neon-high

For Claude, append --long for the sustained workload. For the other two providers, substitute solo, blackseal-solo, native or blackseal as the mode. The report pairs each mode by occurrence within provider, model and task. Time, token and cost reductions require matching sample counts. Failed trials disqualify the target gate.
