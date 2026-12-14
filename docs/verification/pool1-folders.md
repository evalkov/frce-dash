# Pool 1 folder explorer verification

Verified 14 December 2026 against build `d499ec6b0fb69583dec1` at
`http://127.0.0.1:8770`. The dashboard was reopened at `/#folders-panel`.

## Automated and browser checks

- `python3 -m unittest discover -s tests -q`: 75 passed.
- `python3 -m compileall -q frce_dashboard`: passed.
- `node --test tests/ui.test.mjs tests/folders.test.mjs`: 8 passed.
- `FRCE_TEST_URL=http://127.0.0.1:8770 node tests/browser.mjs`: passed;
  [machine-readable results](browser-results.json).
- Baseline selection was temporarily mutated to accept an incomplete newer
  candidate unconditionally. The regression test failed as expected, the
  original code was restored, and the complete suite passed.
- Independent review findings were addressed: mirrored placement ambiguity,
  usable baseline preference, folder-request races, deleted-subtree rows, and
  scan liveness during long aggregation. Restart cleanup and compatibility
  with the CryoSPARC account's older Python were also verified.

The folder tests cover exact large integers, sparse allocation, symlinks,
hard-link deduplication, incomplete coverage, new/deleted folders, signed
changes, scope changes, missing/stale baselines, checkpoints, restart cleanup,
30-day retention, concurrent monitors, and cross-instance cancellation.

Chrome checks cover keyboard drill-down and breadcrumbs, ranking changes while
a read is pending, previous/current/delta columns, deleted-subtree history,
missing baseline/inventory, responsive widths 320/768/1024/1440, dark mode,
hidden-tab polling, offline recovery, and the existing dashboard checks.
No browser console errors were reported. Inspected screenshots:
[light](folders-sunburst-fixture.png) and [dark](folders-dark-fixture.png).
These screenshots use explicit **Browser test fixture** data, including a
synthetic 102 TiB folder tree and dated changes; they are not live measurements.

## Live read-only evidence

- Discovery returned 107 scopes below `/mnt/beegfs/valkov`, including 13 routed
  through the existing CryoSPARC account hop. There is no owner filter.
- The ordinary account's shallow root probe found seven Pool 1 files without
  probe errors. A CryoSPARC shallow probe of `CS-not6-pabp` ran as UID 100180,
  finished successfully, and reported no Pool 1 files or gaps in that shallow
  scope. This confirms access and execution, not a complete project inventory.
- An independent stat and placement check of
  `/mnt/beegfs/valkov/rigid_148a_mask.mrc` matched the cached observation:
  67,109,888 allocated bytes and 67,109,888 logical bytes, owned by UID
  200501008. Its RAID0 targets 4202, 4203, 5201, and 5202 all belonged to Pool 1.
- The full inventory started at 15:21:15 UTC. At approximately 15:35 UTC,
  40/107 scopes were complete, 29 files had been observed, and the saved partial
  map contained 75,490,304 bytes. These are progress figures, not lab totals.
  One unreadable lab-member directory was already reported; pending scopes
  are separately marked as not scanned yet. Large CryoSPARC projects remain
  part of the ongoing collection.
- All five ordinary sources returned `collection_state=ok`, without
  diagnostics, between 15:35:55 and 15:35:57 UTC while the folder inventory ran.

## Limits and ongoing operation

The first full inventory is still running. Its two-hour budget, cancellation,
progress polling, and daily-while-open cadence remain active. New daily scans
require a visible dashboard with both automatic controls enabled; an active
scan may finish after the tab closes. The Mac must remain awake and connected.

No compatible seven-day baseline exists yet. The live explorer shows
**Building history** and coverage gaps, rather than reconstructed growth.
Recent activity is current allocation of recently modified files, not net
growth. Permission errors and ambiguous placements remain unmeasured.

## Progress bar follow-up

On 14 December at 15:46 UTC, build `11b16cbf619ae66fb504` added a native,
accessible progress bar with the processed/total group count, percentage, and
current folder. The live view showed 41 of 107 groups processed (38%), matching
the running inventory. Inspected [live screenshot](dashboard-full.png).
The scope note distinguishes lab scan groups from individual nested folders
and explains that groups differ in size and may have coverage gaps.

The eight JavaScript checks and existing Chrome suite passed, including
responsive widths 320/768/1024/1440 and clean browser diagnostics. The current
browser results and screenshots correspond to this newer build. Reopened
`http://127.0.0.1:8771/#folders-panel`; the existing inventory continued running.
