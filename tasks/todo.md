# FRCE dashboard implementation checklist

First iteration: [SPEC.md](../SPEC.md) and [plan.md](plan.md) approved on 9 December 2026. Implementation and verification complete. Evidence: [verification record](../docs/verification.md). Proposed next-iteration work starts at Task 9 below.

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

Connect Slurm node, partition, job-allocation, and policy data to the compute panel. Reuse concepts from the supplied terminal script, while preserving its current file and correcting the identified accounting issues in the new adapter.

Acceptance:

- [x] Unique-node totals, CPU allocation, GPU model totals, and unavailable resources reconcile within a recorded snapshot; composite states retain their allocations and maintenance reason.
- [x] Personal usage counts allocated resources correctly for multi-GPU/multi-node jobs; reserved/planned or CPU/memory-blocked capacity is not advertised as generally available.
- [x] Partition restrictions and current QoS context are visible; missing policy remains unknown, and typed GPU caps never override the overall cap.

Verify: `python3 -m unittest discover -s tests -p 'test_slurm.py' -v`; compare a fresh read-only snapshot with `scontrol --json show nodes`, `squeue --json --user=valkove2`, and policy output. Include repeated partition memberships, `MIXED,DRAIN`, untyped/typed GRES, grouped indexes, unknown memory, and inconsistent counts.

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

- [x] Each row distinguishes reported filesystem capacity, personal quota/usage where known, and access; the cryo-EM root and transfer-local scratch have accurate scope labels.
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
- [x] The documented launcher works from this Mac, current readings reconcile with their source windows, and the original terminal script and cluster data remain unchanged.

Verify: `python3 -m unittest discover -s tests -v`; `python3 -m compileall -q frce_dashboard`; browser keyboard/responsiveness/failure-state checks; a final read-only collection with timestamps. Repeat focused checks only after relevant fixes.

Dependencies: 1–7. Likely files: `web/dashboard.css`, `web/dashboard.js`, `docs/verification.md`, `README.md`, `tasks/todo.md`. Scope: medium; parser fixes should return to their originating task and tests.

### Checkpoint: complete

- [x] User-facing entry point works, every requested fact is covered, limitations are explicit, and verification artifacts are saved.

## Next iteration — storage allowances

Status: **Proposed; implementation has not started.** Prepared 10 December 2026 at the user's request for a development guide. Source: [next-iteration guide](../docs/next-iteration.md) and [quota assessment](../docs/quota-assessment-2026-12-10.md). Tasks 1–8 above remain complete.

### Task 9: Show the live home-directory allowance

Represent home as an observed directory-capacity scope and display its useful remaining space even when the separate UID quota query returns no record.

Acceptance:

- [ ] The home row displays live total, used, and remaining bytes with a directory/source label; it does not fabricate a UID quota, inode limit, or reserved allowance.
- [ ] Scope evidence includes the configured account/path, observed mount/backend, and a bounded parent comparison; failed or changed identity/evidence cannot silently retain a fresh personal-allowance label.
- [ ] Existing snapshots without the new fields render conservatively, and different directory-capacity views on one export remain distinct.

Verify: focused filesystem tests and JavaScript label tests; compare home, a child, and `/home` on both SSH hosts in one observation window. Include quota failure with successful statfs, changed backend, and an old snapshot.

Dependencies: none. Likely files: `config.json`, `frce_dashboard/filesystems.py`, `web/storage.js`, `tests/test_filesystems.py`, `tests/ui.test.mjs`. Scope: medium.

### Task 10: Display documented scratch policy separately

Add source-attributed policy metadata without treating policy text as a live quota measurement.

Acceptance:

- [ ] Scratch shows “5 TB documented default” with the FRCE source URL and review date; exact byte semantics and account-specific overrides remain unverified.
- [ ] Missing personal usage leaves personal remaining space and utilization unknown; the shared export reading is displayed with shared scope.
- [ ] Optional policy metadata is validated and absent metadata preserves current behavior; no public-document request is added to each dashboard refresh.

Verify: focused configuration validation and JavaScript presentation tests; inspect a fixture containing policy plus an RPC failure and no personal usage.

Dependencies: Task 9's display/scope conventions. Likely files: `config.json`, `frce_dashboard/collector.py`, `web/storage.js`, `tests/test_collector.py`, `tests/ui.test.mjs`. Scope: medium.

### Checkpoint: personal storage meaning

- [ ] Home has a useful live directory allowance; scratch distinguishes policy, shared free space, and unknown personal remaining space. Existing quota/parser regressions still pass.

### Task 11: Add the verified writable lab paths

Surface `/mnt/RBL-MRRD-CryoEM/static`, `/mnt/rnabl-work/Valkov`, and `/mnt/projects/RNABL-GRID-SPE/active/Valkov` as explicit useful locations.

Acceptance:

- [ ] The three paths show their own access observations and their enclosing shared capacity; their paths and backend hosts are copyable/inspectable.
- [ ] `~/cryoem` is identified as the parent share, and `~/cryoem/static` as the writable child; aliases and shared backends do not inflate totals or collapse distinct quota scopes.
- [ ] A missing/inaccessible lab path affects only its row, and existing disclosure, focus and scroll state survive updates.

Verify: read-only metadata probes for the exact configured paths; browser fixtures for parent/child permission differences, a failed path, and the expanded inventory at narrow widths.

Dependencies: Task 9. Likely files: `config.json`, `web/storage.js`, `tests/browser.mjs`, `README.md`. Scope: medium.

### Task 12: Interpret host-local quota mechanisms

Use mount options and appropriate read-only quota queries to distinguish disabled quota accounting, group accounting without finite limits, and unavailable results.

Acceptance:

- [ ] XFS `noquota` on the transfer host is described as disabled quota accounting; a failed generic user quota query alone cannot establish that state.
- [ ] When group accounting is enabled, relevant group records are inspected with bounded commands; zero limits, missing records, and permission failures remain distinct.
- [ ] Every local-scratch value names its host and does not imply compute-node or cluster-wide capacity.

Verify: filesystem fixtures for `noquota`, finite and zero group limits, unsupported commands, and query failure; compare the login and transfer hosts without allocating files.

Dependencies: Task 9's scope conventions. Likely files: `frce_dashboard/filesystems.py`, `web/storage.js`, `tests/test_filesystems.py`, `tests/ui.test.mjs`. Scope: medium.

### Task 13: Preserve quota-specific freshness

Keep a successful path-capacity probe from making a failed or cached quota observation appear fresh.

Acceptance:

- [ ] Capacity and live quota retain their own last-success and last-attempt dates; a later quota failure preserves any displayed prior value with its original date.
- [ ] Restart seeding and old-cache handling preserve scope and timestamps; an incompatible snapshot is migrated or invalidated explicitly.
- [ ] A failed quota query cannot become “unlimited,” and documented policy never receives the live probe's success timestamp.

Verify: source/cache regressions for success then failure, restart while offline, successful recovery, and old schema-compatible snapshots. Check the rendered quota details in the final browser task.

Dependencies: Tasks 9–10; integrate with Task 12's result states. Likely files: `frce_dashboard/filesystems.py`, `frce_dashboard/sources.py`, `frce_dashboard/service.py`, `tests/test_sources.py`, `tests/test_server.py`. Scope: medium.

### Checkpoint: collection and scope

- [ ] Verified lab paths and host-local values have accurate scope; quota failures preserve dates; extra probes remain inside the existing concurrency and deadline budgets.

### Task 14: Verify the updated dashboard and record evidence

Finish presentation of source/scope/freshness and verify the assembled iteration before marking the new work complete.

Acceptance:

- [ ] Current Python/JavaScript checks and browser fixtures pass, including the new allowance, policy, local-quota, cached-quota and permission states; the launcher works from `Developer/frce-dash`.
- [ ] Same-window comparisons reconcile exact bytes and attribution; the storage view works at 320/768/1024/1440 px in both themes with keyboard controls and preserved UI state.
- [ ] README, spec, verification record and screenshots describe the implemented behavior and retain the unresolved live scratch-quota limitation.

Verify: use the complete commands in [the guide](../docs/next-iteration.md#verification-workflow), then a bounded live comparison. Run additional checks after fixes only where their changes require them.

Dependencies: Tasks 9–13. Likely files: `web/storage.js`, `tests/browser.mjs`, `README.md`, `SPEC.md`, `docs/verification.md` plus generated verification artifacts. Scope: medium.

### Checkpoint: next iteration complete

- [ ] All new acceptance criteria have evidence, source limitations are explicit, and the development guide/checklist are updated to reflect the delivered state.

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
- [x] **23. Allocation efficiency** — Verified CPU time, comparable batch memory peaks, GPU-hours and missing telemetry. Tested per-account aggregation, incompatible measurements, cache recovery and live comparisons. See [Phase 2 verification](../docs/verification/queue-efficiency.md).
- [x] **24. Local alerts** — Verified opt-in, deduplication across refreshes, quiet hours, stale readings and recovery after outages.
- [x] **25. Monthly exports** — Reconciled the selected month with dashboard totals, current and former account boundaries, and Eastern dates. Checked the CSV and printed summary. See [Phase 3 verification](../docs/verification/alerts-reports.md).
