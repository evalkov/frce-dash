# Spec Delta: Daily incremental folder updates

Status: implemented and verified; the existing legacy scan is allowed to finish
before the next scheduled update initializes the production index.

Date: 14 December 2026

## Objective

Reduce repeated BeeGFS scanning for the whole Valkov lab, including CryoSPARC,
by retaining a reusable index. Perform incremental daily updates and a full
verification approximately weekly. Preserve a clear distinction between fresh
measurements and estimates that reuse previously verified file placement.

This changes the collection and retention behavior in
[the folder explorer specification](SPEC-pool1-folder-growth.md). The existing
Python standard-library implementation, frontend conventions, account routing,
read-only access, and testing commands are inherited.

## Current behavior and evidence

- Each daily scan reruns the recursive native Pool 1 finder. The installed
  finder supports placement, owner, and size filters; its help exposes no
  changed-since filter. Filtering output alone would not avoid traversal.
- The current SQLite history retains directory aggregates for 30 days and
  deletes temporary per-file records after each scan. Those aggregates cannot
  support an incremental file index or identify all existing directories.
- At 16:04 UTC the first scan had processed 42 of 107 groups in 43 minutes.
  It remained active in `cryoem/CS-not7-binders` during this investigation.
- The transfer account's PATH exposes no `bee-index`, `bee-update`, `bee-query`,
  or BeeGFS event-listener command. Its client configuration has no explicit
  `sysFileEventLogMask` entry. This does not establish the configuration of
  other nodes or rule out an administrator-operated index elsewhere.
- BeeGFS 7.4.7 provides modification events, but complete coverage requires
  configuration across clients and metadata servers, listeners, and handling
  dropped/missed events. No such feed is configured for this dashboard.
  [Official event documentation](https://doc.beegfs.io/7.4.7/advanced_topics/filesystem_modification_events.html).
- A directory's modification timestamp describes changes to its entries;
  checking only a project root cannot establish that all descendant file
  contents are unchanged. Existing Pool 1 files need individual metadata checks.
  [Linux inode timestamps](https://man7.org/linux/man-pages/man7/inode.7.html).

## Approved behavior

1. Keep a private, versioned local index of directory identities, hierarchy,
   timestamps, and observed entries, plus Pool 1 file identities, paths,
   allocations, timestamps, and verified placement. Preserve hard-link
   accounting and separate observations from different access scopes.
2. Bootstrap this richer index during a full collection. The running scan may
   finish normally; its aggregate history remains usable but is not a complete
   incremental index. Initialization is a one-time cost, with explicit progress.
3. Each daily update checks known directories and known Pool 1 files. Rediscover
   entries in changed directories and walk newly discovered subtrees. Refresh
   placement for new, replaced, or changed candidates, including files previously
   outside Pool 1 when encountered in affected directories. Reuse unchanged
   placement records instead of querying placement for the entire namespace.
4. Do not infer an unchanged subtree from an unchanged top-level directory.
   Confirm deletions with successful parent/entry checks. Permissions failures,
   disappearing mounts, and interrupted work remain unknown, never deletions.
5. Call the daily result **Incremental estimate** whenever it depends on cached
   placement or incomplete rediscovery. Show the last full-verification time,
   update time, cached coverage, and gaps. An unobserved migration may require
   full reconciliation; do not claim that metadata timestamps detect every
   possible placement change.
6. Run a full reconciliation when due after seven days, or on explicit request.
   Refresh file placement and namespace membership, repair the index, and
   produce a fully verified observation only for successfully traversed scopes.
   Invalidate affected placement caches if Pool 1 target membership changes.
7. Preserve the two-hour collection budget, cancellation, one-scan lock, and
   visible-page scheduling. Retain completed index work and a resume cursor so
   unfinished bootstrap/reconciliation can continue without repeatedly scanning
   only the first groups. Distinguish each scope's actual observation interval;
   observations made on different days are not a single fresh snapshot.
   Approved extension, 15 December 2026: a time-limited unfinished index resumes
   in another two-hour batch after a one-minute pause while the dashboard is
   visible with both automatic controls enabled. The backend enforces that
   delay; the visible page initiates continuation. Explicit cancellation,
   collection errors, and completed scans with coverage gaps do not enter this
   continuation loop. Ordinary daily scheduling remains available. Show the
   paused state and the next continuation rather than leaving a static progress
   bar without its stopping reason.
8. Preserve verified seven-day comparisons. If either side relies on an
   incremental estimate, label the comparison estimated and show its dates and
   verification age. Missing coverage remains unavailable rather than zero.
9. Expose scan mode, processed/reused work, and progress. Retain 30 days of
   directory observations; retain the latest file/directory index across scans
   with user-only permissions. Commit updates transactionally so a failure does
   not replace the last usable index.

The daily work still includes metadata checks. Its duration depends on the
directory count, Pool 1 file count, and how much changed. No fixed runtime or
speedup is promised before a representative benchmark.

## Success criteria

- Bootstrap followed by a quiet incremental pass skips unchanged placement
  queries. Benchmark a quiet and an active representative subtree against the
  current collector and report elapsed time and operation counts.
- Fixtures cover in-place file growth with an unchanged parent timestamp,
  nested additions, deletion, rename, replacement, hard links, sparse files,
  changed placement, permission failures, and changed target membership.
- An unobserved or uncertain placement change cannot produce a falsely
  verified daily total or verified growth figure.
- Index migration, cancellation, restart, and budget exhaustion preserve prior
  observations and resume unfinished work without duplicate accounting.
- Daily versus weekly cadence, manual full scan, and browser labels/progress
  work with the existing status collectors and ordinary auto-refresh controls.
- Verify with `python3 -m unittest discover -s tests -q`,
  `python3 -m compileall -q frce_dashboard`,
  `node --test tests/ui.test.mjs tests/folders.test.mjs`, and the existing Chrome
  harness pointed at the updated local service.

Implemented in the folder collector/history modules in `frce_dashboard/`,
`web/folders.js`, related tests, and the README. See the
[verification record](docs/verification/incremental-folders.md) for test results,
bounded live benchmarks, and limits on runtime conclusions.

## Boundaries and open choice

The proposed change is local indexing and read-only collection. It does not
enable cluster event logging, install a daemon, submit Slurm jobs, alter remote
permissions, or broaden the lab root. Integrating an administrator-provided
event feed or index would be a separate approach once access and coverage are
verified.

The user approved the accuracy/performance tradeoff: **daily incremental
estimates plus weekly full verification**, rather than a freshly traversed,
placement-verified inventory on every day. If every daily result must be fully
verified, an available complete change feed or continued full verification is
required instead.
