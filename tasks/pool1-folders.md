# Pool 1 folders implementation

Approved spec: [folder growth and sunburst](../SPEC-pool1-folder-growth.md).
This checklist is separate from the unfinished storage-allowances iteration.
Approval authorizes these implementation and verification checkpoints.

1. [x] Read-only inventory and persistent history. Verify real Pool 1 placement,
   all-owner scope, deduplication, failures, seven-day comparison, and retention
   with focused Python tests. Stream file records; keep large inventories off
   the browser and ordinary status path.
2. [x] Local scan lifecycle and API. Verify authenticated fixed actions, single
   scan concurrency, daily cadence, progress, cancellation, restart behavior,
   and bounded requests. Start the first live inventory after preflight.
3. [x] Sunburst and folder tables. Verify arithmetic, drill-down, signed changes,
   keyboard/mobile/dark views, and honest empty/partial/history states in Node
   and real Chrome. Use the existing colors, typography, and UI utilities.
4. [x] Integration and review. Run the existing suites, inspect screenshots,
   validate representative live allocations, record limitations, update docs,
   and reopen the dashboard.

Dependencies follow the order above. The inventory is sequential and cancellable;
only its collection runs in the background while implementation continues.

Completed 14 December 2026. Verification: 75 Python tests, 8 JavaScript tests,
and the Chrome browser suite passed. Independent review findings were fixed;
the baseline-selection mutation was caught by its regression test.
See [verification evidence](../docs/verification/pool1-folders.md).

The first whole-lab inventory remains in progress, with pending scopes and
permission gaps visible. CryoSPARC access was verified separately. Historical
seven-day changes remain unavailable until compatible observations accumulate;
this does not block using the live inventory or the completed explorer.
