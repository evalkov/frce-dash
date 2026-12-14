# Incremental folder updater verification

Verified 14 December 2026 against dashboard build `56abce21d7755d6d8b91`
at `http://127.0.0.1:8772`. The implementation follows the
[approved specification](../../SPEC-incremental-folder-scans.md).

## Automated and browser checks

- Python unittest discovery: **105 tests passed**.
- Python compileall: passed.
- JavaScript unit tests: **8 tests passed**.
- Chrome harness: passed at 320, 768, 1024, and 1440 pixels; no console errors.
  [Results](browser-results.json), [light screenshot](folders-sunburst-fixture.png),
  [dark screenshot](folders-dark-fixture.png).
- Browser checks cover cached estimates, estimated seven-day change, current
  and baseline scope dates, manual full-verification requests, discovered-folder
  progress, placement reuse counts, disabled controls during collection, and
  the existing live-refresh, keyboard, responsive, and failure scenarios.
- The unchanged-signature branch was mutated in memory to reuse placement
  unconditionally. The in-place-growth regression failed (`0 != 1` placement
  queries), confirming it catches this stale-cache defect. Source files were
  not modified by this experiment.

Index and collector tests cover atomic directory replacement, durable restart
and budget resume, account outage isolation, confirmed deletions, nested
additions, in-place growth without parent changes, hard links, sparse and
zero-allocation files, symlinks, changed target membership, account rerouting,
failed-directory retry, cancellation, missing coverage, and estimated baseline
provenance. A timeout after the work queue empties but before final verification
must still produce a gap and an estimated result.

Independent review findings were addressed in the implementation: gap overflow,
changed account routing, retry of a failed full directory, final-verification
timeout uncertainty, account failures starving remaining work, and missing
baseline observation dates. Changes retain the legacy probe and history table
layout so the already-running scan can finish.

Final independent review approved `efbb0ad9069c4a768b8a5a17436f485158702185`
with no remaining blockers after confirming a clean checkout and running 44
focused Python tests plus eight JavaScript tests. The final dashboard was
reopened on port 8772; all five status sources reported successful observations
within the preceding 16 seconds. The legacy scan remained running.

## Bounded live benchmarks

All remote work was read-only, through the configured transfer host and the
existing CryoSPARC account hop. No remote files, permissions, jobs, or software
were changed. Benchmark indexes/history were temporary local databases,
separate from the production scan.

The integration check covered **direct files only** in `/mnt/beegfs/valkov` and
`/mnt/beegfs/valkov/CS-not6-pabp`. It used actual pool discovery, both SSH workers,
index transactions, and history publication:

| Pass | Elapsed | File metadata checks | Files queried for placement | Reused placements |
| --- | ---: | ---: | ---: | ---: |
| Initial full indexing | 3.029 s | 184 | 92 | 0 |
| Quiet incremental update | 2.736 s | 7 | 0 | 7 |

Both published 75,478,016 allocated bytes across seven Pool 1 files with no gaps
in those two shallow scopes. The second observation was correctly labeled
estimated and retained the first pass's placement verification dates.
[Complete integration results](incremental-integration-benchmark.json).

Worker-only measurements within already-open SSH sessions also compared a quiet
pass with forced revalidation. Direct lab-root files required 88 placement
checks for a full pass (0.086 s), zero for a quiet incremental pass (0.002 s),
and seven when the cached signatures were intentionally invalidated in the
request (0.013 s). That last case forces the changed-file path without writing
remote data; it is not a measurement of a naturally active project.
[Worker results](incremental-worker-benchmark.json).

A separate recursive attempt on `NOT10-11-GPBP1` reached its deliberately short
45-second benchmark budget before completion. It supplies no completed
subtree runtime comparison. These small, warm-cache measurements demonstrate
query reuse and integration, not a whole-lab speedup forecast or a comparison
with the legacy native recursive finder. Daily runtime still depends on known
directory and Pool 1 file counts, changes, access failures, and cluster load.

## Production transition and limits

The legacy whole-lab scan remains active and untouched. At 16:39 UTC it had
processed 44 of 107 groups. Its aggregates remain usable history, but they do
not contain the directory/file metadata required to initialize the index.
The next authorized due update must perform that one-time indexing pass;
completed directories survive the two-hour budget for later continuation.

After indexing, visible-page scheduling requests daily incremental estimates
and a full pass after seven days. Manual full verification is also available.
The Mac must remain awake and connected, and a visible dashboard with both
automatic controls enabled is required to start a new update. This is not an
unattended cron service. Placement changes invisible to retained metadata may
remain undetected until full reconciliation. Scope dates and coverage gaps
remain visible rather than presenting reused values as freshly verified.
