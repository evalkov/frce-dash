# Daily incremental folder updates

Approved: [specification](../SPEC-incremental-folder-scans.md). Existing unrelated
storage-allowance tasks are preserved. Approval covers implementation; the
following checkpoints verify the approved work rather than add approval gates.

Dependency order: durable index → remote directory operations → collection and
history → controls and labels → integration verification.

1. [x] Durable directory/file index and resumable work queue. Test atomic
   replacement, retained values after failures, deletions, restart, target-set
   invalidation, and daily/full scheduling in temporary SQLite databases.
   Files: folder_index.py, test_folder_index.py.
2. [x] Bounded read-only remote operations. Verify unchanged-directory reuse,
   in-place growth, new/deleted/replaced/renamed entries, symlinks, sparse files,
   mixed placement, permissions, and cancellation. Keep Python 3.6 compatibility
   for the service account; retain the running legacy probe unchanged.
   Files: index_probe.py, index_scan.py, test_index_probe.py.
3. [x] Publish indexed observations and their provenance through the existing
   monitor and authenticated API. Preserve the old history schema while the
   current scan runs. Verify resume, index migration, estimated comparisons,
   weekly cadence, and explicit full verification.
   Files: folders.py, folder_history.py, server.py, test_folders.py,
   test_server.py.
4. [x] Show daily incremental/weekly full modes, cached coverage, actual date
   ranges, index progress, and manual full verification. Verify in Chrome with
   the existing harness and scoped fixtures.
   Files: folders.js, sunburst.js, browser.mjs, README.md.
5. [x] Benchmark bounded representative quiet/active cases, run appropriate
   suites, review the implementation, record evidence and limitations, and
   reopen the final dashboard. Enable future incremental collection while
   allowing the current legacy scan to finish.

Design: one private index database alongside history.sqlite. Atomic directory
replacement is the commit boundary; files have path and identity so hard links
remain deduplicated at publication. A durable breadth-first directory queue
avoids repeating already finished prefixes after a timeout. Batched directory
stats avoid one SSH session per directory. Failed directories retain their
previous index with explicit gaps. No cluster software installation is needed.

Verification: 105 Python tests, 8 JavaScript tests, Chrome fixtures and bounded
live checks through both accounts. Evidence and benchmark limitations are in
[the verification record](../docs/verification/incremental-folders.md).
The live active-path check forced cached-signature revalidation without changing
remote files; no whole-lab speedup is claimed. Final independent review approved
`efbb0ad`; the dashboard was reopened on port 8772 with all five sources current.

## Automatic continuation — approved 15 December 2026

- [x] Reproduce the daily-gate failure and cancellation-at-timeout edge case;
  permit unfinished timed-out work after a one-minute pause without resetting
  the directory queue. Keep completed and cancelled work on ordinary scheduling.
- [x] Show the time-limit pause, saved progress, resume control and automatic
  continuation status. Request continuation only while visible with both
  automatic controls enabled, including a visibility recheck after authentication.
- [x] Verify backend scheduling, browser pause/visibility/cancellation behavior,
  review and publish the change, and reopen the updated dashboard while the
  current batch keeps running.

Completed: 110 Python tests, eight JavaScript tests and Chrome checks passed.
Independent review approved `8635d82` after the publication and paused-cancellation
regressions were fixed. Final dashboard: `http://127.0.0.1:8767/#folders-panel`.
See [continuation verification](../docs/verification/folder-continuation.md).
