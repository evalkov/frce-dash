# Daily incremental folder updates

See the [specification](../SPEC-incremental-folder-scans.md).

Dependency order: durable index → remote directory operations → collection and
history → controls and labels → integration verification.

1. [x] Durable directory/file index and resumable work queue. Test atomic
   replacement, retained values after failures, deletions, restart, target-set
   invalidation, and daily/full scheduling in temporary SQLite databases.
   Files: folder_index.py, test_folder_index.py.
2. [x] Bounded read-only remote operations. Verify unchanged-directory reuse,
   in-place growth, new/deleted/replaced/renamed entries, symlinks, sparse files,
   mixed placement, permissions, and cancellation. Keep Python 3.6 compatibility
   for any optional service account.
   Files: index_probe.py, index_scan.py, test_index_probe.py.
3. [x] Publish indexed observations and their provenance through the existing
   monitor and authenticated API. Preserve the history schema across upgrades. Verify resume, index migration, estimated comparisons,
   weekly cadence, and explicit full verification.
   Files: folders.py, folder_history.py, server.py, test_folders.py,
   test_server.py.
4. [x] Show daily incremental/weekly full modes, cached coverage, actual date
   ranges, index progress, and manual full verification. Verify in Chrome with
   the existing harness and scoped fixtures.
   Files: folders.js, sunburst.js, browser.mjs, README.md.
5. [x] Benchmark bounded representative quiet/active cases, run appropriate
   suites, and document any limitations without publishing personal data.

The private index lives next to folder history. Record directory updates
atomically and leave unfinished work resumable. A failed or cancelled scan
must not erase a usable baseline.

See the [verification guide](../docs/verification.md#storage-and-folders).
