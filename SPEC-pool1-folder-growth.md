# Spec Delta: Valkov lab Pool 1 folder growth and sunburst

Status: implemented; first full live inventory in progress

Date: 14 December 2026

## Objective

Show which Valkov lab folders consume Pool 1 space and which have the largest
measured increases over approximately seven days. Include all file owners in
the lab tree and CryoSPARC. Add a clickable sunburst inspired by the user's
FolderSizes screenshot, with a ranked growth table alongside it.

This is one addition to the existing dashboard. It inherits the Python standard
library, browser ES modules, styling, source timestamp conventions, and testing
tools in [SPEC.md](SPEC.md).

## Current behavior and evidence

- The dashboard observes pool targets and overlapping UID/GID quotas, and saves
  only the latest normalized snapshot. It has no folder measurements or time
  series. See SPEC.md, Storage, BeeGFS, and Refresh/cache sections.
- `/mnt/beegfs/valkov` contains files from multiple lab members, CryoSPARC
  projects at its root, and additional projects beneath `cryoem` and
  `lea-collaborations`. Scope must not be restricted to `valkove2`'s UID.
- Read-only checks on 14 December verified the existing noninteractive hop from
  `frce-xfer` to `ncifvalkocryosparc@fsitgl-xfer03p.ncifcrf.gov`. That account can
  read its archived inventories. Ordinary dashboard access remains `valkove2`.
- A top-level lab directory was unreadable as `valkove2`. More access gaps may
  occur below the inspected level. Whole-lab coverage cannot yet be claimed.
- The 8 December CryoSPARC inventory covered 14 recognized projects and only
  UID 100180. It excluded inaccessible discovery paths and external symlink
  targets. P50 and P52 scans took 1,784 and 1,960 seconds, respectively. Their
  manifests contain millions of paths. These are not suitable for the normal
  15-second page polling loop or 28-second status collection budget.
- The archived inventory precedes a large Pool 1-to-Pool 2 migration. It is not
  a complete lab baseline for 7 December and must not be presented as one.
- Installed BeeGFS 7.4.7 supports `--find --storagepoolid=1 --onlyallocated` and
  batched `--getentryinfo --null`. Directory stripe defaults alone cannot
  establish the placement of existing file data.

## Scope and measurement

1. Start at `/mnt/beegfs/valkov`, including hidden directories, every owner, and
   nested CryoSPARC project/job folders. Display the configured root explicitly.
   Account-owned data outside that root is outside this view and must not be
   implied to be covered by a lab-folder total.
2. Use read-only metadata collection on the transfer host. Use the verified
   CryoSPARC account hop for its project trees where necessary. Combine access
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

- Add a full-width **Valkov lab · Pool 1 folders** panel beneath the current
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

The approved [incremental update delta](SPEC-incremental-folder-scans.md)
extends these original requirements: retain a current per-file/directory index,
perform daily incremental estimates with weekly full verification, resume
unfinished directory work, and label cached comparisons with both observations'
actual scope dates. It supersedes the original daily full-scan behavior below.

- Store compact directory observations locally with user-only permissions and
  atomic persistence. Retain 30 days independently of `latest.json`.
- Keep the long inventory separate from the ordinary status collectors. One
  inventory runs at a time, with bounded memory, streaming metadata, cancellation,
  and a default two-hour wall-clock budget. A timeout produces a partial result,
  not a successful whole-lab measurement.
- After the initial inventory, request a due scan at most once per 24 hours
  while the dashboard is visible and automatic collection is enabled. The
  regular Refresh control must not trigger a new recursive scan. An explicit
  Scan folders control can start one sooner when none is running.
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
- Historic migration manifests may later support explicitly dated, limited-scope
  comparisons if their coverage/metric compatibility is verified. Do not import
  their selected migration-candidate totals as complete lab history.

## Success criteria and verification

1. Synthetic inventories prove Pool 2 exclusion, incomplete/mixed placement,
   sparse files, hard-link deduplication, symlink handling, and every-owner scope.
2. Both ordinary and CryoSPARC access paths work in bounded read-only preflights;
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

## Boundaries and deferred work

This delta introduces bounded folder inventories and retained history as a
specific exception to V1's prohibition on automatic recursive scans. Existing
frequent status refreshes remain lightweight. No data migration, deletion,
permission change, active-job modification, content hashing, or cluster-wide
scan is part of this feature.

Deferred: exact retrospective reconstruction of the unrecorded last seven days;
whole-pool attribution outside lab paths; always-on scheduled collection when
the Mac/dashboard is closed; live CryoSPARC master integration; event-level
classification of every write, rename, deletion, and pool migration.

## Open questions

No further scope choice is needed: the user selected the whole Valkov lab,
including CryoSPARC, and supplied the sunburst reference. Remaining access gaps
and practical scan throughput will be measured during implementation and shown
as limitations rather than silently narrowing coverage.
