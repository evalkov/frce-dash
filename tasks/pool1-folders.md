# Pool 1 folders implementation

See the [folder inventory specification](../SPEC-pool1-folder-growth.md).

1. [x] Read-only inventory and persistent history. Verify real Pool 1 placement,
   all-owner scope, deduplication, failures, seven-day comparison, and retention
   with focused Python tests. Stream file records; keep large inventories off
   the browser and ordinary status path.
2. [x] Local scan lifecycle and API. Verify authenticated fixed actions, single
   scan concurrency, daily cadence, progress, cancellation, restart behavior,
   and bounded requests.
3. [x] Sunburst and folder tables. Verify arithmetic, drill-down, signed changes,
   keyboard/mobile/dark views, and honest empty/partial/history states in Node
   and real Chrome. Use the existing colors, typography, and UI utilities.
4. [x] Integration and review. Run the existing suites, inspect screenshots,
   validate representative live allocations, record limitations, update docs,
   and reopen the dashboard.

See [storage and folder checks](../docs/verification.md#storage-and-folders).
