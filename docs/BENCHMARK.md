# Compare cost and time per verified task

Use one official CLI or IDE per experiment. The runner prepares independent Git repositories, presents the same task to each setup, times the attempt and grades the files locally. You operate the clients and enter their usage. The runner never signs in, starts a provider, or executes agent-written code.

## Try one comparison

From the Blackseal checkout with Node 22+, npm and Git, choose a **new** results directory outside the checkout.

```sh
npm run bench -- ../blackseal-pilot 1 trace
```

1. Record the versions, routing, cache state, price basis and time limit before seeing results. Use a separate test profile. Give each client access only to its trial folder. Keep the grader, neighboring trials and previous answers out of context.
2. Open the printed folder in a fresh session. Use the setup named below. Press Enter to start, then paste the displayed prompt unchanged. The timer includes dispatch, work, review, handoffs and grading. It excludes client setup and recording usage. Use the same operator and machine.
3. When the work is ready in the printed folder, press Enter. If the client fails or reaches the limit, stop its work and enter `f`. Late submissions fail automatically. The runner cannot stop external clients.
4. Enter seven space-separated values in order. Use `?` for any unknown, including missing worker usage. For example, `2 1 0 ? 850 420 175` means two agents, one retry, no human corrections, unknown USD and measured token counts. Do not enter zero for unreported usage.
5. Repeat for each setup. Open `report.md` in the results folder. Per-trial JSON preserves usage and checks. At a start prompt, `q` pauses. Run the command again with the same folder to resume. An interruption during timed work is recorded and invalidates the aggregate comparison.

| Setup | Control |
|---|---|
| solo | One agent in the official product, delegation off |
| native | Same product with its own subagents. Configure delegation in advance and verify at least one worker actually ran |
| blackseal | Blackseal using a declared routing policy. Record actual workers, even when the lead elects to work alone |

If needed, set the mode using a standing instruction before dispatch. Keep that instruction limited to the mode and count its cost. A product without native workers cannot supply the native control. Do not relabel parallel independent clients. Keep the raw attempts if a control fails.

## Test concurrent swarms

```sh
npm run bench -- ../blackseal-swarm 4 all --swarm
```

This opt-in study rotates four setups across 48 attempts. It keeps solo and normal Blackseal routing, adds a forced Blackseal swarm and requires the native control to run a swarm too. Use the same fixed team size for both swarms, with one lead and at least two concurrent workers. Count every agent, retry and review in the seven usage fields. A trial without complete team costs gets `?` for USD.

For native and swarm trials, record each worker’s start and finish in milliseconds from dispatch using local logs. Leave out the lead. Use distinct anonymous labels such as `w1:100-900 w2:400-1200` for 500 ms of overlap. Use `?` if the timing is unavailable. The runner saves these operator-reported intervals with the trial and measures how long at least two workers were active. Missing evidence, zero overlap, inconsistent counts or unequal team sizes suppress comparisons. Keep the original logs private for verification.

Resume with the same results folder. Existing three-setup studies keep their original schedules. Use a new folder to enable swarm testing.

## Run the suite

```sh
npm run bench -- ../blackseal-study 6 all
```

Six rounds create 54 timed attempts with rotating order. This is an example study size. Choose the sample and stopping rule before running. Repeating the same three fixtures measures variability on those fixtures, with limited coverage of real work.

| Task | What the grader checks |
|---|---|
| trace | Exact transitive import and test paths, including an aliased re-export and a misleading same-name test |
| rollout | Both JSON configs follow the active decision, regional exception and unit conversion. Unrelated settings survive |
| audit | Exact request IDs and usage totals across nested delegation, a retry, a duplicate delivery and cancellation |

All three reject missing outputs, unexpected files and edits to unrelated inputs. Only the working files are graded. Git metadata is excluded. These are public synthetic cases. Add held-out tasks, larger projects and behavioral regression checks before extrapolating to engineering work.

### Fair comparisons

- First hold model, effort, permissions, cache policy, worker cap and limits constant across products. Run mixed-model Blackseal separately to isolate routing savings. Record cold and warm results separately. Keep discarded attempts, including setup failures, visible in the study log.
- Count the lead, workers, retries, reviews, compaction and any special indexing or compute charges once. Record total agents including the lead, retries, human interventions beyond ordinary dispatch, total USD, uncached input, cached input and output. Check Blackseal’s linked task usage against provider totals. Save redacted receipts outside the trial folders.
- Use actual billed USD across all arms or use estimates across all arms with one dated price sheet. Include provider-specific cache writes and other charges. A subscription with no per-task bill has unknown marginal cost. Label a price-equivalent estimate clearly. Token counts alone do not establish savings.
- Read pass rate first. Cost/pass and seconds/pass divide **all** spend and elapsed time by verified passes. Passes/hour is derived throughput. A zero-pass arm has no cost/pass. Missing costs suppress cost totals for that arm. Deltas are shown only when pass outcomes match on every paired trial and at least one pair succeeds.
- Report the exact tool, model, versions, budget, sample size, failures and variance. Publish the per-task table alongside the aggregate. Include losses. Do not treat an unmeasured product as a baseline.

## Local checks without provider calls

```sh
npm run bench:check
npm run bench:context
```

The first command tests grading, scheduling, accounting and resumption. The second needs Rust and a Git checkout. It calls the real Blackseal code index for three known files and verifies a source fact, an unchanged response and an explicit reread for each. Compare serialized response bytes with the identical plain excerpt. A plain excerpt has less metadata. The repeat assumes the previous text is still available in context. This probe excludes discovery, prompts, model calls and billing.

To test a new search backend, reuse the trace task in separate runs with the backend off and on. Add larger repositories with known callers and impacted tests. Track missed paths, irrelevant results, tool bytes, billed tokens, indexing time and end-to-end cost. Measure setup separately and include it in cold-start totals.

### Search across handoffs

Run `npm run --silent bench:search` to build the debug CLI and print the raw JSON samples. The probe creates 96 temporary Claude-format logs with 64 messages each and fixed modification times. It removes the logs and indexes on exit.

Each batch looks up three independent decisions, one each in the first, middle and last parts of different handoff chains. For each decision, six newer conversations by the same agent and one by another agent contain the same question. Both searches filter by agent. The scoped version also supplies the latest session ID. The probe checks the ordered matches, selects by known thread root and reads exactly the matched question and following answer using the returned session ID and local message number. A wrong answer, extra hit or missing result fails the run. Two additional queries must return nothing, one for an absent phrase and one for a real phrase in the wrong thread.

Six rounds rotate the order of the six configurations. Each starts with a fresh index shared by its three lookups, then immediately repeats with that index warm. The OS file cache stays intact. Serial runs one lookup at a time. Parallel starts all three together. Staged completes one lookup before starting the remaining two together. Each batch makes six CLI calls. Wall time includes process startup and verification. Overlap measures time with at least two lookup requests outstanding.

#### Local results on January 1, 2027

On an M1 Max with macOS 27.2.1, Node 26.13.0 and Rust 1.100.1, all 216 lookups and both negative checks passed. Times are median milliseconds per batch with the full range in parentheses across six rounds.

| Scope | Schedule | Cold index | Warm index |
|---|---|---:|---:|
| Agent | Serial | 240.7 (239.3–742.0) | 72.8 (70.4–75.7) |
| Agent | Parallel | 496.4 (494.4–565.5) | 26.9 (26.8–27.1) |
| Agent | Staged | 217.6 (217.2–240.6) | 49.8 (48.5–51.5) |
| Thread | Serial | 237.1 (235.8–243.8) | 68.1 (67.4–80.9) |
| Thread | Parallel | 495.3 (490.1–586.3) | 25.5 (25.3–27.9) |
| Thread | Staged | 215.8 (214.2–231.5) | 47.2 (46.3–48.9) |

Thread scope reduced search responses from 3,646 to 1,192 bytes per batch. Reads added 1,897 bytes in both cases, bringing the total from 5,543 to 3,089 bytes, down 44.3%. Staging was fastest on a fresh index. Full parallelism was fastest on a warm index.

The probe assumes the thread is known and the desired hit fits on the first page. These numbers cover serialized CLI responses and local processes only. The desktop service calls the history engine in process. Confirm scheduling effects there before changing how workers run. Provider latency, tokens and costs remain unmeasured.
