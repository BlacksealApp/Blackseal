# Task modes pilot

Leave automatic mode selection off. On small synthetic edits, narrower excerpts reduced median uncached input for Codex and Claude. The benchmark supplied the correct location. It cannot establish the cost of finding that location or the safety of enabling Quick Fix automatically.

## Using the pilot

In Team settings, enable **Task Modes Pilot**. In the composer’s **Model and Modes** menu, choose Quick Fix, Standard or Deep Work for one request. Choose the selected mode again to clear it. The model and reasoning effort stay unchanged. Turn off the setting to remove mode guidance and disable code lookup. Idle sessions pick up the new tool list on their next request.

Quick Fix aims for three source files or 150 lines. Standard aims for eight files or 500 lines. Deep Work has no preset target. The first read beyond a target asks for one of four reasons. Activity displays the reason and scope. Provider-native reads are outside these limits. Usage and Docket show the latest 200 tasks, including separate background turns. Missing data stays unknown. Tool volume covers measured text output before display clipping.

The code tool searches tracked source files in the active Git worktree. It recognizes common declarations and relates tests by file name. Search checks up to 2,500 files and returns up to 16 hits. Read returns at most 100 lines and 10,000 characters. Repeated reads can return changed lines, or use reread for the full range. In-memory excerpt fingerprints expire at compaction or turn end. Native shell output cannot be shortened before it reaches the model. The conversation view summarizes Node test results and allows expanding the retained output.

Component inspection requires an unpackaged build with BLACKSEAL_COMPONENT_INSPECTION=1 in both client and daemon. The separate BLACKSEAL_CHART_PREVIEW=1 development flag enables region previews for the Usage chart bars only. Right-click the chart to choose a preview. Review the image before sharing. Closing the preview sends nothing. Sharing saves a project attachment. Neither flag is on by default.

## Results

Each cell shows full input → excerpt. Times are in milliseconds. The first two providers have three paired rounds per task. Antigravity has one complete pair per task before its quota stopped the remaining runs. A dash means the field was unavailable. Calls are completed CLI turns. Retries count visible Codex error events only. Provider-internal attempts, charges and quota savings are unknown.

| Provider | Edit | Uncached input | Cache hits | Output | Calls | Retries | Median time | Correct |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| codex | label | 5492 → 4114 | 12160 → 12160 | 21 → 21 | 1 → 1 | 0 → 0 | 5503 → 5077 | 3/3 → 3/3 |
| codex | layout | 5334 → 4094 | 12160 → 12160 | 21 → 21 | 1 → 1 | 0 → 0 | 4892 → 4518 | 3/3 → 3/3 |
| codex | validation | 5334 → 4094 | 12160 → 12160 | 20 → 20 | 1 → 1 | 0 → 0 | 5182 → 5235 | 3/3 → 3/3 |
| claude | label | 7962 → 5754 | 27123 → 27123 | 33 → 33 | 1 → 1 | — → — | 3027 → 2855 | 3/3 → 3/3 |
| claude | layout | 5103 → 3516 | 29259 → 29259 | 22 → 22 | 1 → 1 | — → — | 2564 → 2687 | 3/3 → 3/3 |
| claude | validation | 5191 → 3535 | 29259 → 29259 | 26 → 26 | 1 → 1 | — → — | 2857 → 2708 | 3/3 → 3/3 |
| agy | label | — → 12599 | 0 → 0 | 119 → 118 | 1 → 1 | — → — | 4876 → 5427 | 1/1 → 1/1 |
| agy | layout | — → 12547 | 0 → 0 | 130 → 153 | 1 → 1 | — → — | 4537 → 4240 | 1/1 → 1/1 |
| agy | validation | — → 12539 | 0 → 0 | 120 → 112 | 1 → 1 | — → — | 5843 → 5325 | 1/1 → 1/1 |

The three tasks changed an accessible label, corrected a grid gap and fixed a minimum-order check. An exact line comparison verified each generated replacement against the expected result. No project source was sent. Each run used a fresh temporary folder, the provider default model and low effort. Model versions were not pinned. Cache state was provider-controlled and varied between runs. The first Claude baseline label request was cold. Antigravity’s first baseline did not record uncached input. One extra unpaired Antigravity label result was excluded from the medians.

## Reproduction

Run `node scripts/usage-benchmark.cjs codex baseline 1` and repeat with `pilot`. Substitute `claude` or `agy` to select a different provider. Alternate order in successive rounds. The runner makes three live provider requests per successful invocation. Each prompt contains a generated 80-line fixture or an 11-line excerpt from the same fixture. It never executes model output. Use `node_modules/.bin/electron scripts/check-usage-chart.cjs` for the isolated chart layout and PNG check with synthetic values. This does not start the Blackseal daemon.

Before enabling automatic selection, repeat with comparable cache conditions and fixed model versions, include the cost of searching and checking changes, finish missing provider runs and verify the full workflow in an authorized test build.
