# AgentMemory benchmarks

This fork runs AgentMemory 0.9.40 with PostgreSQL, Qdrant, Neo4j and Tantivy on localhost. The current benchmark tables live in the [root README](../../README.md).

## This fork's current numbers

Measured on the full corpus of about 900k observations, 1,700 sessions and 3.4M graph records. Same benchmark harness, 25 curated queries repeated 4 times (100 searches), 100 sequential observes, 10 thread mixed 12 second stress run. Fork rows were rerun after the graph index migration finished; stock 0.9.40 and 0.9.29 rows are saved baseline runs. Graph search enrichment is disabled in this deployment with `AGENTMEMORY_GRAPH_WEIGHT=0`; the full graph stays available to graph APIs and the viewer.

| Build | p50 | p95 | p99 | mean | Backend |
| --- | ---: | ---: | ---: | ---: | --- |
| Stock 0.9.40 (default file state, BM25 only) | 651.2 ms | 3,422.7 ms | 4,432.5 ms | 909.9 ms | file state |
| 0.9.29 (old external backend setup) | 52.0 ms | 501.1 ms | 3,449.7 ms | 187.3 ms | PG + Qdrant + Neo4j + Tantivy |
| **This fork, first pass (cold query cache)** | 14.4 ms | 529.3 ms | 706.1 ms | 124.4 ms | PG + Qdrant + Neo4j + Tantivy |
| **This fork, clean idle (warm query cache)** | **13.8 ms** | **17.9 ms** | **22.8 ms** | **14.3 ms** | PG + Qdrant + Neo4j + Tantivy |

| Build | Observe x100 p50 | Observe x100 total | Stress throughput | Stress p50 | Stress p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Stock 0.9.40 (file state) | 62.4 ms | 55.5 s | 6.0 ops/s | 1,614.6 ms | 3,969.8 ms |
| 0.9.29 (external backends) | 133.9 ms | **19.8 s** | 11.6 ops/s | 666.9 ms | 2,495.5 ms |
| **This fork (external backends)** | 443.7 ms | 67.9 s | **16.6 to 23.3 ops/s** | 386.3 to 461.8 ms | 1,314.2 to 1,351.4 ms |

| Build | recall@5 | MRR | Why |
| --- | ---: | ---: | --- |
| Stock 0.9.40 (file state) | **0.96** | **0.86** | In memory BM25 reads the full corpus |
| 0.9.29 (external backends) | 0.64 | 0.54 | Tantivy holds 20,000 docs, Qdrant 39,757 vectors |
| **This fork (external backends)** | 0.64 | 0.475 | Same external indexes as 0.9.29 |

The 102k observation staging run, operational costs, published competitor comparisons and the full methodology are in [README.md](../../README.md).

## Archived upstream results (stock file state)

Everything below documents upstream AgentMemory 0.9.x releases on the stock file state store, including in-memory fixtures in CI. These numbers are not measurements of this fork's external backend setup. For this fork's numbers, use [README.md](../../README.md).

[**Archived upstream: the AgentMemory 0.9.37 candidate ranked first in six local retrieval comparisons**](2026-12-15-retrieval.md) on HotpotQA and LoCoMo against archived peer runs. At 400 tokens, it covered 175 of 200 HotpotQA questions and 978 of 1,531 LoCoMo questions.

Pick the question you need to answer. [Compare retrieval methods](https://www.agent-memory.dev/benchmarks) within AgentMemory, [compare local tools](https://www.agent-memory.dev/vs) on the same questions, or run the checks below from a checkout.

## Multi-hop evidence in 200 tokens

On 450 HotpotQA questions, the revised selector fit all supporting sentences into 200 tokens for **369 questions (82.0%)**. GPT-6.3 Astra matched the reference answer on 278 questions and Claude Fable 5.2 on 292. [Explore the results](https://www.agent-memory.dev/benchmarks#multi-hop) or [check the methods, comparison questions and regressions](2026-12-14-multi-hop-evidence.md). This passage experiment runs separately from the eight workspace suites below.

## Run without model keys

Use Node.js 22, Git, curl and Python 3.12 available as `python3` with `venv` on Linux or macOS. Run from the repository root. Start with the small fixture, then use the workspace suite to exercise the built server.

```sh
npm install --legacy-peer-deps
npm run eval:check
npm run eval:atmbench:smoke
npm run eval:workspace:smoke
```

The last command builds the CLI, starts isolated local instances and uses `workspace-session` by default. Allow loopback connections. First use can download the pinned engine, public data, upstream scorers and Python dependencies. It never submits a result. A missing dependency or a failed check can leave a partial report.

Look in the new `eval/reports/workspace-*/checks.json`. Expect **seven** passing entries for eight suites. The `qa` entry covers both LongMemEval-S and LoCoMo. Check individual reports in the same directory for failures. Mock answers and grades verify the pipeline only.

## Choose a workload

The commands below need no paid API. Run them after setup. The last column describes the measurement recorded in the [12 December 2026 explorer data](../../website/public/benchmark-runs.json). Smoke fixtures are much smaller than those runs. The data file identifies the builds, methods and denominators for each chart.

| Suite | Local starting point | What the explorer measured |
| --- | --- | --- |
| ATM-Bench | `npm run eval:atmbench` | Mean fraction of required archive items retrieved in the top ten. A single hit can still miss most of the evidence. |
| LongMemEval-S | `npm run eval:qa:smoke` | Complete session coverage at five results for 470 answerable questions out of 500. |
| LoCoMo | `npm run eval:qa:smoke` | Complete session coverage at ten results for 1,534 questions with labeled sources. |
| DolphinBench | `npm run eval:dolphinbench -- --retrieval-only --adapter workspace-session` | Required facts with a supporting source among the first ten hits. Action execution and grading were omitted. |
| PersonaMem | `npm run eval:personamem:smoke` | Multiple-choice accuracy with a local reader. The 32K run covered the full split. Larger tiers were samples. |
| BEAM | `npm run eval:beam -- --smoke` | Execution across four history lengths with simulated generation and grading. |
| MemoryAgentBench | `npm run eval:memoryagentbench:smoke` | Execution across four competencies with simulated generation and grading. |
| EnterpriseRAG-Bench | `npm run eval:enterpriseragbench:smoke` | Cost estimation on an index of 978 sampled documents. The full archive scan did not put every document in the index. |

For the real LongMemEval-S retrieval workload, [download and verify the data](../../eval/README.md#longmemeval) and pass `--data` to `npm run eval:longmemeval`. For local hybrid search, cache the model with `npm run eval:atmbench -- --local-hybrid` before selecting `--adapter workspace-hybrid-session`. See the [runner guide](../../eval/README.md) for scoring, reader and judge requirements, and output formats. Full answer and action commands can incur charges.

## Why the comparisons differ

[Cross-tool runs](../../website/public/comparison-runs.json) check whether all required **text** fits into 400 tokens, 1,200 tokens or five results. The LoCoMo comparison resolves individual turns. It uses 1,531 questions because three more have identifiable sessions but lack usable turn references. The separate HotpotQA sample uses the first 200 distractor validation questions and searches only their supplied articles. Neither comparison generated answers.

The [measurement guide](../../benchmark/COMPARISON.md) shows where the ordering changes. The [overlap counts](../../website/public/locomo-overlap-2026-12-12.json) let you check the LoCoMo totals. The [website instructions](../../website/README.md#cross-tool-comparisons) explain how to aggregate existing archives. Running the eight-suite smoke test does not regenerate the cross-tool archives.

## More checks and reports

- [Local memory, team and worker checks](../../eval/README.md#run-locally) exercise isolation, restarts and handoffs. [Add and Search](../../eval/contract.md) exposes a temporary HTTP service for paired experiments.
- [Capture costs and recovery](../../benchmark/README.md) measure the built CLI, storage and hooks.
- [October retrieval results](2026-10-28-retrieval-evaluation.md), [October baseline](2026-10-09-evaluation-baseline.md) and [May coding fixture](2026-05-20-coding-agent-life-v1.md) are archived upstream runs of their own checked-out versions.
- [Report template](TEMPLATE.md) records the exact command, selection rules, failed cases and evidence for a new measurement.
