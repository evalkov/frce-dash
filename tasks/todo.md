# FRCE dashboard implementation checklist

See the [specification](../SPEC.md) and [plan](plan.md).

## Task 1: Establish the collection contract and bounded runner

Create the Python package/CLI, validated configuration, command-result types, timeout behavior, and source-level timestamps. Use the existing planning documents as the baseline; do not incorporate unrelated files from the home directory.

Acceptance:

- [x] Configuration names the account, two SSH aliases, explicit paths, and refresh intervals; no secrets or unbounded arbitrary command input.
- [x] Commands retain stdout, stderr, exit status, duration, and attempt time; error and empty-success results differ, and command/group timeouts terminate only the task's own processes.
- [x] The normalized contract represents unknown, unlimited, approximation, and byte strings above 2^53 without losing meaning.

Verify: `python3 -m unittest discover -s tests -p 'test_collector.py' -v`; use mocked commands for success, empty output, nonzero exit, malformed response, and timeout.

Dependencies: none after plan approval. Likely files: `frce_dashboard/__init__.py`, `frce_dashboard/__main__.py`, `frce_dashboard/collector.py`, `config.json`, `tests/test_collector.py`. Scope: medium.

## Task 2: Serve the overview with honest freshness states

Deliver a loopback page with the planned visual hierarchy and source-status plumbing. Initially unimplemented sources display unavailable, rather than synthetic readings.

Acceptance:

- [x] The page and status endpoint load; refresh is constrained to known collector IDs and the local session, and remote text is escaped.
- [x] Loading, no-data, cached, partial-failure, and error states render with the correct times; one panel's failure leaves other panels intact.
- [x] The layout is readable at desktop and narrow widths; Refresh, auto-refresh pause, and disclosure controls work with a keyboard.

Verify: `python3 -m unittest discover -s tests -p 'test_server.py' -v`; browser check with injected section results, including an HTML-like node reason rendered literally.

Dependencies: 1. Likely files: `frce_dashboard/server.py`, `web/index.html`, `web/dashboard.css`, `web/dashboard.js`, `tests/test_server.py`. Scope: medium.

### Checkpoint: foundation

- [x] A local page works end to end and never depicts missing collectors as zero usage or healthy resources.

## Task 3: Render correct compute allocation and maintenance

Connect Slurm node, partition, job-allocation, and policy data to the compute panel.

Acceptance:

- [x] Unique-node totals, CPU allocation, GPU model totals, and unavailable resources reconcile within a recorded snapshot; composite states retain their allocations and maintenance reason.
- [x] Personal usage counts allocated resources correctly for multi-GPU/multi-node jobs; reserved/planned or CPU/memory-blocked capacity is not advertised as generally available.
- [x] Partition restrictions and current QoS context are visible; missing policy remains unknown, and typed GPU caps never override the overall cap.

Verify: `python3 -m unittest discover -s tests -p 'test_slurm.py' -v`; compare a fresh read-only snapshot with `scontrol --json show nodes`, `squeue --json --user="$(whoami)"`, and policy output. Include repeated partition memberships, `MIXED,DRAIN`, untyped/typed GRES, grouped indexes, unknown memory, and inconsistent counts.

Dependencies: 1–2. Likely files: `frce_dashboard/slurm.py`, `frce_dashboard/collector.py`, `web/dashboard.js`, `tests/test_slurm.py`, `tests/fixtures/slurm.json`. Scope: medium.

## Task 4: Render Pool 1 personal and shared capacity

Connect BeeGFS pool/target inventory and owner/group quota results to the SSD panel, with Pool 2 available as context.

Acceptance:

- [x] Shared Pool 1 capacity is derived only from its unique targets and reports measurement precision and target coverage.
- [x] Personal, CryoSPARC, and lab scopes remain separate; finite, unlimited, exceeded, and unavailable quotas display accurately, including chunk semantics.
- [x] Empty pools, duplicate CSV headers, parse failures, and changes in mirror topology cannot produce misleading capacity or personal guarantees.

Verify: `python3 -m unittest discover -s tests -p 'test_beegfs.py' -v`; compare same-window Pool 1/2 target outputs and quota CSV with the rendered values. Test byte-string round trips above JavaScript's safe-integer limit.

Dependencies: 1–3. Likely files: `frce_dashboard/beegfs.py`, `frce_dashboard/collector.py`, `web/dashboard.js`, `tests/test_beegfs.py`, `tests/fixtures/beegfs.json`. Scope: medium.

### Checkpoint: compute and SSD answers

- [x] The two primary panels match source observations and clearly explain candidate capacity and shared free space.

## Task 5: Add BeeGFS health and target exceptions

Extend the BeeGFS adapter and interface to cover management reachability, storage/metadata state, target capacity/inodes, and client mount observations.

Acceptance:

- [x] Fresh, complete checks distinguish healthy observations, degraded targets, capacity pressure, partial collection, and unknown health.
- [x] Missing/duplicate targets and non-Online/non-Good states surface with IDs and timestamps; a failed check cannot erase a known fault.
- [x] Target details are expandable and keyboard accessible; an empty balancing pool is neutral and thresholds are configurable dashboard policy.

Verify: focused BeeGFS tests plus browser fixtures for an offline target, low-space target, missing metadata check, management timeout, and successful recovery. Verify live reads without changing service state.

Dependencies: 4. Likely files: `frce_dashboard/beegfs.py`, `web/dashboard.js`, `web/dashboard.css`, `tests/test_beegfs.py`, `tests/fixtures/beegfs.json`. Scope: medium.

## Task 6: Add the storage locations table

Connect the five configured paths to filesystem/quota/access observations, showing backend servers and aliases.

Acceptance:

- [x] Each row distinguishes reported filesystem capacity, personal quota/usage where known, and access. Each location is labeled by scope.
- [x] Duplicate path aliases do not inflate totals; BeeGFS mount and pool totals are not added together.
- [x] A quota diagnostic with exit code zero, missing path, denied access, or unreachable host produces a local row state while other rows remain usable; no recursive scan is performed.

Verify: `python3 -m unittest discover -s tests -p 'test_filesystems.py' -v`; read-only `df`/mount/quota comparisons per configured path; inspect the compact and expanded table at narrow widths.

Dependencies: 1–5. Likely files: `frce_dashboard/filesystems.py`, `frce_dashboard/collector.py`, `web/dashboard.js`, `tests/test_filesystems.py`, `tests/fixtures/filesystems.json`. Scope: medium.

### Checkpoint: all requested facts

- [x] Compute, maintenance, storage locations, personal/shared Pool 1, and observed BeeGFS health all have real sources and truthful failure behavior.

## Task 7: Finish launch, cache, and reconnect behavior

Provide the Mac launcher, service reuse, atomic latest-snapshot persistence, refresh coalescing, and idle shutdown. Document the exact launch and stop behavior.

Acceptance:

- [x] Opening the launcher reuses or starts the correct loopback service, displays the previous reading promptly, and initiates bounded fresh checks.
- [x] Multiple tabs or repeated Refresh do not multiply SSH work; hidden pages stop periodic collection requests, and source-specific cadence/deadlines are enforced.
- [x] Offline/reconnect behavior preserves timestamps and restores fresh data on success; user-only cache files are atomic, and idle service shutdown leaves no task-owned remote probes running.

Verify: server/runner tests with a controllable clock and failed sources; launch twice; exercise hidden-tab/reopen behavior and reconnection through test doubles, without changing VPN/SSH settings globally.

Dependencies: 2–6. Likely files: `Open FRCE Dashboard.command`, `frce_dashboard/__main__.py`, `frce_dashboard/server.py`, `tests/test_server.py`, `README.md`. Scope: medium.

## Task 8: Validate the complete dashboard and record results

Complete real-browser inspection, focused live comparisons, visual refinement, and the setup/verification record. Fix issues found before calling the implementation complete.

Acceptance:

- [x] All spec acceptance conditions have evidence or a clearly stated unresolved limitation; unit tests and compilation pass.
- [x] At 320/768/1024/1440 px, the page has no unexplained overflow, inaccessible controls, color-only status, or console errors; capture overview and failure-state screenshots.
- [x] The Mac launcher opens the dashboard. A fresh install starts with an empty profile and stores settings outside Git.

Verify: `python3 -m unittest discover -s tests -v`; `python3 -m compileall -q frce_dashboard`; browser keyboard/responsiveness/failure-state checks; a final read-only collection with timestamps. Repeat focused checks only after relevant fixes.

Dependencies: 1–7. Likely files: `web/dashboard.css`, `web/dashboard.js`, `docs/verification.md`, `README.md`, `tasks/todo.md`. Scope: medium; parser fixes should return to their originating task and tests.

### Checkpoint: complete

- [x] User-facing entry point works, every requested fact is covered, limitations are explicit, and verification artifacts are saved.

## Storage allowances

Use the [storage checklist](../docs/next-iteration.md) to test home,
scratch, and user-selected shares independently.

## Resource planning

[Roadmap and constraints](plan.md#resource-planning-roadmap) · Tasks 15–21 build on the current dashboard independently of the earlier quota backlog.

- [x] **15. Single-node fit** — In `web/fit.js` and its stylesheet, add editable presets, partition and model filters. Verify same-node limits, incomplete data, stale readings and persistent controls with Node tests. Medium.
- [x] **16. Lab failures** — In `usage_history.py` and `web/failures.js`, classify completed failures by end time, user and cause. Verify deduplication, current membership, zero vs missing and both windows using Python and Node tests. Medium.
- [x] **Checkpoint A** — Confirm the live jobs and accounting queries retain their scope, cost and privacy boundaries.
- [x] **17. Storage runway** — In `storage_history.py` and `web/runway.js`, collect comparable capacity observations and show a qualified estimate to the critical threshold. Test inventory changes, gaps and flat or declining usage. Medium.
- [x] **18. Availability history** — In `availability.py` and `web/availability.js`, aggregate successful node observations by model and quarter hour and render local weekday/hour coverage. Verify bucketing, retention, missing vs zero and time zones. Medium.
- [x] **Checkpoint B** — After 17–18, verify history is bounded, survives restarts and excludes incomplete reads and synthetic backfill.
- [x] **19. Optional sampling** — After 17–18, add a local opt-in session control in `server.py`, `service.py` and `sources.py`. Test authorization, cadence, idle behavior and exclusion of job and file scans. Medium.
- [x] **20. Dashboard integration** — After 15–19, connect planner navigation, views and freshness in `web/index.html` and `web/dashboard.js`. Exercise selection, refresh and fallback in `tests/browser.mjs`. Medium.
- [x] **21. Release check** — After 20, update `README.md`, run Python, Node and Chrome checks, inspect responsive views and compare live status without initiating deep scans. Small.
- [x] **Checkpoint C** — Verify the running build, sampling default, privacy and repository state.
- [x] **22. Queue diagnostics** — Verified pending ages and reasons, requested resources and comparisons across the last seven days. Tested held jobs, missing timestamps, separate eligibility and submission delays, median and 90th percentile.
- [x] **23. Allocation efficiency** — Verified CPU time, comparable batch memory peaks, GPU-hours and missing telemetry. Tested per-account aggregation, incompatible measurements, cache recovery and live comparisons. See [Phase 2 verification](../docs/verification.md).
- [x] **24. Local alerts** — Verified opt-in, deduplication across refreshes, quiet hours, stale readings and recovery after outages.
- [x] **25. Monthly exports** — Reconciled the selected month with dashboard totals, current and former account boundaries, and Eastern dates. Checked the CSV and printed summary. See [Phase 3 verification](../docs/verification.md).

## Progressive Pool 1 sunburst

[Proposed behavior and scan order](plan.md#progressive-pool-1-sunburst)

- [ ] **26. Publish a temporary first ring.** In `level_scan.py` and
  `folders.py`, expose validated folder readings during a manual scan.
  In `test_level_scan.py`, hold the last batch open and verify the first
  branch is available, a cross-branch hard link counts once and saved
  history stays unchanged. Medium.
- [ ] **27. Display the preview.** After 26, use `web/folders.js` and
  `web/sunburst.js` to show mapped, cached and pending states. Test
  parent sums, direct files and grouped children in `tests/folders.test.mjs`.
  Verify selection, stable colors, keyboard focus and narrow layouts in
  `tests/browser.mjs`. Medium.
- [ ] **Checkpoint D.** With the existing traversal order, verify the chart
  updates before a saved checkpoint. Check that cancellation, a profile
  switch or changed targets cannot leak preview data into a saved map.
- [ ] **28. Rotate across branches.** After 27, change `index_probe.py` and
  `level_scan.py`. In `test_index_probe.py` and `test_level_scan.py`, use
  repeatable trees with a very wide branch, a large late file and two access
  accounts. Check fairness, no repeated completed listings on continuation,
  bounded work and no entry into level four. Medium.
- [ ] **29. Compare orders.** After 28, use `tests/test_level_scan.py` and
  `docs/verification.md` to record a reproducible synthetic replay. Compare
  early ranking, placement batches and final totals. Keep private paths,
  timings and inventories out of the repository. Small.
- [ ] **Checkpoint E.** Run the [verification suite](../docs/verification.md).
  On a fixed tree, confirm byte-for-byte agreement at completion. Measure
  elapsed time separately on a representative authorized scan before
  claiming a speedup or extending the approach to deep scans.
