# Pool 1 folder growth and sunburst

## Objective

Show which folders use Pool 1 space, how their sizes have changed, and
where the inventory is incomplete. A configured folder can contain files
owned by many accounts. The folder map and ownership quotas answer
different questions.

The [dashboard specification](SPEC.md) covers the runtime and local service.
[Incremental updates](SPEC-incremental-folder-scans.md) covers index reuse.

## Scope and measurement

1. Start at the user-selected BeeGFS folder and include hidden directories,
   nested projects and every owner. Display the configured root explicitly.
   Account-owned data outside that root is outside this view and must not be
   implied to be covered by a lab-folder total.
2. Use read-only metadata collection on the transfer host. Use a shared
   account only when configured and authorized for its project trees. Combine access
   results by canonical path/file identity, with no duplicate account passes
   contributing additional bytes. Do not change permissions or credentials.
3. Identify files actually allocated on Pool 1. Resolve pool target membership
   from current BeeGFS observations, including placement verification where
   needed. If a file spans pools and Pool 1 bytes cannot be attributed reliably,
   report it as unmeasured rather than assigning its whole size to Pool 1.
4. Measure allocated regular-file bytes, separately from logical file sizes.
   Label the result as an estimate from file metadata. It does not equal total
   target occupancy or include all filesystem overhead and deleted-open files.
5. Deduplicate hard-linked files. Use a documented, deterministic canonical
   path for additive chart attribution and expose that shared links may have
   other paths. Do not follow directory symlinks or cross filesystem boundaries;
   record aliases without adding their targets again.
6. Retain scan start/end times, roots, identities, measurement version, errors,
   inaccessible subtrees, and coverage. Concurrent writes mean a scan is an
   observation interval, not an atomic filesystem snapshot.

## User interface

- Add a full-width **Pool 1 explorer** panel beneath the current
  compute/Pool 1 overview, using the existing light/dark visual language.
- The sunburst shows current measured usage: inner rings are larger folders,
  outer rings are descendants, and segment area represents allocated bytes.
  Its center shows the selected folder and measured total. The legend makes
  clear that this is lab file usage, not the whole shared pool's capacity.
- Clicking a segment drills into that folder. Breadcrumbs and an Up control
  restore context. Hover and keyboard focus reveal the full path, size, and
  share of the selected folder. Provide a Copy path action.
- Preserve additive hierarchy: direct files have an explicit segment; small
  children can be grouped as Other with their exact combined value and an
  accessible way to inspect them. Render a bounded number of rings/segments
  and request deeper aggregates on drill-down rather than loading millions of
  file records into the browser.
- Alongside the chart, rank folders by positive seven-day net change, showing
  path, baseline size, current size, signed change, observation dates, and
  coverage. Selecting a row focuses that folder in the current-usage chart.
  Provide an all-changes view so decreases remain inspectable. Parent and
  descendant totals must not be added together as independent growth.
- The sunburst remains a current-usage chart. Signed net changes belong in the
  table, where deletions and reductions can be represented accurately.
- Before sufficient history exists, show **Building history** and the date of
  the first usable scan. Missing history is unknown, never zero growth.
- A separate **Recent activity** table may show current bytes in files modified
  in the preceding seven days from the same inventory. Label it explicitly as
  current size of recently modified files; it is not net growth or bytes written.
- Show scan progress, last completed observation, Cancel, and Scan folders.
  Partial/stale observations and unreadable paths remain visible. Unknown
  regions cannot be given invented sector sizes.
- Supply an equivalent navigable folder table, keyboard controls, readable focus
  states, text labels, and mobile layout; chart color and hover are supplementary.

## History and collection behavior

The [incremental update design](SPEC-incremental-folder-scans.md) defines
how to retain progress and display the dates for cached estimates.

- Store compact directory observations locally with user-only permissions and
  atomic persistence. Retain 30 days independently of `latest.json`.
- Keep the long inventory separate from the ordinary status collectors. One
  inventory runs at a time, with bounded memory, streaming metadata, cancellation,
  and a default two-hour wall-clock budget. A timeout produces a partial result,
  not a successful whole-lab measurement.
- Keep background inventory off until explicitly enabled. The normal
  Refresh action does not request a recursive scan.
- An already-started scan may finish within its budget after the tab is hidden;
  do not start another while hidden or closed. No login item, cron job, or
  permanent remote monitoring service is installed. Sleep/offline periods can
  leave history gaps, which must be shown rather than filled with estimates.
- Compare compatible complete observations for each reported subtree. Choose
  a baseline between seven and eight days before the latest complete scan and
  display the actual interval and both timestamps. Otherwise show the seven-day
  comparison as unavailable; an optional shorter comparison must name its dates.
- A failed/partial scan never replaces the last complete baseline or implies
  deleted files. A missing folder is zero only when a successful complete
  traversal of its enclosing scope establishes its absence.
- Renames and pool migrations change path-level occupancy. Describe the metric
  as net change in attributed Pool 1 file usage, not new data written. Do not
  claim to distinguish migration, creation, and deletion without supporting
  per-file history.

## Success criteria and verification

1. Synthetic inventories prove Pool 2 exclusion, incomplete/mixed placement,
   sparse files, hard-link deduplication, symlink handling, and every-owner scope.
2. Personal and optional service account access paths work in bounded read-only preflights;
   unreadable lab-member subtrees remain explicit gaps.
3. Tests cover history retention, restarts, missing/changed scopes, time-window
   selection, failed scans, new/deleted folders, positive and negative deltas,
   values above JavaScript's safe-integer range, and missing-history states.
4. Scan timeout/cancel cleans up its own subprocesses and preserves completed
   observations. Repeated tabs/refreshes cannot create duplicate scans.
5. Browser checks verify sunburst arithmetic, drill-down, breadcrumbs, tooltips,
   keyboard/table access, mobile layout, dark mode, and partial/empty states.
6. A representative live scan reports its measured scope, duration, scan gaps,
   and spot-checked Pool 1 file allocations; historic fixtures remain visibly
   separate from live observations.
7. Existing status collection and source freshness checks pass. The dashboard
   remains responsive while an inventory runs.

Verification uses the repository's existing commands, with new focused tests:

```sh
python3 -m unittest discover -s tests -v
python3 -m compileall -q frce_dashboard
node --test tests/ui.test.mjs
node tests/browser.mjs
```

Implementation belongs in `frce_dashboard/` for collection/history, `web/` for
the panel/chart, and `tests/` for fixtures and checks. Update README.md with
measurement meaning, scan controls, costs, coverage, and history retention.

## Boundaries

Folder inventory never moves or deletes files. It requires no permission
changes, job modifications or content hashing. The chart cannot establish
historical growth before a comparable baseline exists.
