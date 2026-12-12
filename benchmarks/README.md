# Comparing reader performance

Run the same benchmark code on both revisions, on the same machine with other workloads idle. Give each run a separate output file.

```sh
bun benchmarks/web-bench.ts --label candidate --out /tmp/web-candidate.json
bun benchmarks/compare.ts --baseline /tmp/web-base.json --optimized /tmp/web-candidate.json
```

The comparison reports sample counts, medians and p95. The 30% target applies separately to HTTP latency, browser elapsed time, browser main-thread work and Android host timings. Each group uses the geometric mean of candidate-to-baseline median ratios. Extra metrics need a baseline before they count. Small samples can put p95 at the maximum.

- **Web** uses Chromium with synthetic feeds. Startup and first article opening use fresh contexts with 25 ms of simulated API delay. Navigation, search, scrolling and read toggles measure script, layout and style work in a shared session. The `reader-v3` workload checks the article reached after each navigation burst. Rerun both revisions to compare it with an older build.
- **Storage** uses fake IndexedDB and a local responder. Unchanged writes and warm reads can hit memory. Changed writes, reloads and replay of 20 queued edits are separate measurements. Request counts tell you about batching. Replay timings exclude network and server work.
- **Android** runs on the host JVM with `bun benchmarks/android-bench.ts --label candidate --out /tmp/android-candidate.json`. For device measurements, use `scripts/android-review-benchmark.sh --serial <test-device> --output <directory>` on a dedicated physical test device. It measures cold startup and frame timing while opening the synthetic article. App launch is outside the reader frame measurement.

Running `bun benchmarks/compare.ts` without arguments reads the historical JSON files in this directory. It does not build or benchmark the working tree.

## CI performance budgets

After the browser tests, CI runs the production web benchmark and checks its medians with `bun benchmarks/check-regressions.ts /tmp/web-candidate.json`. The reader-v3 workload allows six early startup requests, ten total after 2.5 seconds including exactly one Saved page, one request for 20 pending edits, zero article detail requests during warm scrolling and its 300 ms settling period and 205 KiB of gzipped startup assets. Repeated sanitization and warm offline snapshot reads must each take at most a quarter of their cold time on the same runner. Missing or incompatible results fail the check. Use the full comparison above to investigate changes in absolute latency.
