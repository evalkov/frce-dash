# Implementation plan: FRCE dashboard

See the [specification](../SPEC.md), [checklist](todo.md) and
[verification guide](../docs/verification.md).

## Result to build

A Mac launcher opens a compact HTML dashboard, obtains read-only readings through existing SSH connections, and keeps them current while the page is visible. It answers compute allocation/maintenance, storage availability, Pool 1 personal/shared capacity, and observed BeeGFS health. Source failures stay visible and do not erase good readings from other collectors.

## Architecture decisions

| Decision | Rationale |
| --- | --- |
| Local Python standard-library service with plain HTML/CSS/JS | Supports SSH collection and live refresh without installing a frontend framework or a cluster web service. |
| `frce` for Slurm; `frce-xfer` for storage | Both connections work; the supplied storage guide identifies the transfer host for storage work. |
| Fixed probe helper sent over SSH in isolated Python mode | No remote deployment is required; isolates collection from the documented remote `PYTHONPATH` issue. |
| Independent compute, policy, target-health, quota, and filesystem results | A missing quota service or storage timeout cannot blank the whole dashboard or imply healthy zero usage. |
| Unique-node inventory, allocation/state separation | Adds maintenance reasons and unavailable-state detail to the existing combined down/drain view, and avoids summing overlapping partitions. |
| Native BeeGFS target membership and quota reporting | Distinguishes SSD from capacity storage and personal ownership from shared free space. |
| Private snapshots and local history | Provides a useful offline view with a small implementation. History is outside V1. |
| Explicit scope/precision/unknown states | Prevents global free bytes, unlimited quota, or nominally free GPUs from becoming false personal guarantees. |

A loose `file://` HTML document cannot perform ordinary SSH collection, and browsers treat local-file origins specially. The proposed launcher serves assets and JSON from one loopback origin. A portable snapshot remains a delivery alternative, but its freshness depends on regeneration. [MDN file-origin behavior](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Same-origin_policy#file_origins).

## Build order

```text
1. Contract and bounded collector runner
       ↓
2. Local page with refresh/freshness states
       ↓
3. Compute allocation, personal policy context, maintenance
       ↓
4. Pool 1 personal/shared capacity, with Pool 2 context
       ↓
5. BeeGFS observed health and target exceptions
       ↓
6. Storage locations and quota/access distinctions
       ↓
7. Mac launcher, persistence, reconnect and lifecycle
       ↓
8. Live comparison, browser verification and documentation
```

Each feature slice must be usable from collector to rendered panel before the next is treated as complete. Detailed acceptance and verification are in the checklist, rather than duplicated here.

Checkpoint after task 2: the local page handles no-data, loading, cached, and failed-collection states honestly.

Checkpoint after task 4: the two highest-risk daily questions—compute availability/maintenance and SSD personal/shared space—are correct against fixtures and live reads.

Checkpoint after task 6: every requested fact has an implemented source, scope label, failure state, and visible result.

Checkpoint after task 8: the launcher works, the page has been inspected in a real browser, and the verification record distinguishes measured behavior from remaining limitations.

After the review package is accepted, these checkpoints are verification gates within the authorized implementation. Routine reversible edits and read-only checks do not need repeated permission requests.

## Collection and normalization details

- Batch lightweight commands by host while retaining per-command results. Limit concurrent remote work; start with at most two SSH collection groups and a small bounded command pool. Target status calls query services once, not one SSH session per compute/storage node.
- Use Slurm JSON for nodes, partitions, and user jobs. Keep installed-version fixtures and reject unsupported shapes explicitly. Query policy with parsable `sacctmgr` output. Discovery/policy are slower-cadence than allocation reads.
- Prefer GPU TRES allocation and configuration fields; correlate typed and generic counts instead of summing them. Preserve allocations on unavailable nodes. Test that `MIXED,DRAIN` with reason `maint` is maintenance while still carrying running allocations.
- Obtain pool membership, target space/state, metadata state, and quota CSV through BeeGFS 7.4.7 commands. Batched UID queries can cover the personal and CryoSPARC accounts; no service-account login is necessary for these reads.
- Validate target coverage and quota output, including exit-zero diagnostics. Suppress the verified informational license banner per invocation and recognize the exact successful “No mirror buddy groups defined.” observation; arbitrary stderr must not disappear.
- Use configured paths, resolved mount identity, `df`/statfs, targeted quotas, and permission observations. Never enumerate dataset files or assume a filesystem total is a personal quota.
- Normalize bytes as integer strings in JSON, counts as integers, absent values as null, and quota status as explicit finite/unlimited/unknown. Keep rounded target capacity labeled approximate.
- Cache success per source with the original observation time. Record new failed attempts separately. Compute freshness from source age and cadence; collection state and resource health remain separate.

## Verification strategy

Start parser and arithmetic work with fixture-driven failing tests for the identified hazards, then implement the smallest correct behavior. Use `unittest` and mocks from the standard library. Do not create superficial tests for static spacing or copy.

For live checks, compare normalized results with captured command outputs from the same collection window. Counts can change between commands, so preserve source timestamps and investigate mismatches rather than forcing equality to an earlier reading. Round only at the presentation layer.

For failures, inject timeout, inaccessible-path, malformed-output, missing-target, finite/exceeded-quota, unknown-policy, stale-cache, and reconnection responses. Do not change real node states or quotas to test the UI.

Inspect the page in a real browser at 320, 768, 1024, and 1440 pixels. Verify visible focus, filtering, expandable details, Refresh, auto-refresh pause, no horizontal page overflow, honest unknown/stale states, and no console errors. Capture representative overview and failure-state screenshots. Record any unavailable test capability explicitly.

## Risks and mitigations

| Risk | Consequence | Mitigation |
| --- | --- | --- |
| “Available to me” confused with unallocated resources | Overpromises a job start or writable allowance | Separate candidate capacity, policy context, quota headroom, and shared space. |
| Maintenance is encoded as a composite state | Underreports unavailable nodes | Parse raw flags before workload classification; retain reasons and allocations. |
| Policy or hardware changes | Stale caps or invented devices | Discover inventory and limits live; no hardcoded counts from the October guide. |
| NFS quota RPC errors return code zero | False unlimited quota | Parse diagnostics and track quota availability independently of `df`. |
| BeeGFS returns rounded space and repeated CSV headers | Wrong arithmetic or apparent precision | Schema-check positional columns, normalize units, and expose source precision. |
| Partial targets or later mirroring changes | Misstated SSD capacity/health | Compare expected/reporting IDs; mark partial; distinguish raw and effective capacity. |
| SSH/VPN failure or a stuck mount | Slow or frozen page | Independent deadlines, no overlapping retries, previous readings clearly marked stale. |
| Multiple browser tabs poll aggressively | Unnecessary cluster load | One local collector/cache, request coalescing, cadence controls, hidden-tab pause. |
| Unknown extra servers/paths | Incomplete personal inventory | Start with the verified inventory; add explicit configurable locations once identified. |

## Resource planning roadmap

[Delivery checklist](todo.md#resource-planning) · [Verification guide](../docs/verification.md)

The first release answers four questions in one local Resource planner panel. It takes priority over the older storage allowance backlog. Keep the existing overview, full cluster, live lab jobs and historical panels available. Preserve the current lab roster for compute, including only attributable CryoSPARC jobs. Former members remain storage only.

| Release | User question | Decision and evidence |
| --- | --- | --- |
| 1 · Job fit | Which nodes could run this job now? | Match an editable single-node request against current candidate GPUs by model, CPUs and memory on the same node. Show policy caveats and stale readings. |
| 1 · Availability | When have GPUs usually been free? | Build a four-week weekday/hour heatmap from successful scheduler snapshots. Keep sample counts, distinguish zero from missing, and allow optional 15-minute sampling while the page is closed. |
| 1 · Storage runway | Which shared storage is approaching its limit? | Estimate growth to the critical threshold from comparable measurements. Require enough elapsed time and distinct days. Reset the estimate when capacity changes materially or scope changes. |
| 1 · Job failures | What needs attention in the lab? | Reuse hourly accounting to count failures by member and cause in the last day and week. Make partial history visible. |
| 2 · Queue | Why are requests waiting? | Start with pending age, reasons and requested hardware. Add typical waits by partition and model only after validating submission, eligibility and start timestamps and showing sample sizes. |
| 2 · Efficiency | Are allocations being used effectively? | Check which CPU time, memory high-water and GPU telemetry records are reliable. Compare like units within a job. Omit unsupported metrics. |
| 3 · Alerts | What changed since I last looked? | Add local opt-in rules for matching GPUs, new failures and storage thresholds. Deduplicate repeated observations, suppress stale alerts and support quiet hours. |
| 3 · Reporting | What happened this month? | Export a local monthly summary of resource hours, storage changes, failures and observation coverage. Verify totals against dashboard filters and explain missing history. |

### Delivery and safeguards

Use additive fields on the cached status response, local SQLite for bounded observation history, and isolated browser modules for each view. Ship fit and failure summaries against existing reads first. Integrate the two storage and availability time series next. Finish with the optional collector and end-to-end verification. Queue and efficiency work can follow independently. Alerts need reliable refresh and coverage reporting. Reports need verified historical scopes.

The page should show cached results immediately. Never infer historical free GPUs from job hours or forecast a shared pool from account usage. Keep cluster probes read-only and bounded. Background sampling defaults off, never starts folder scans and requires a running local service. No raw job history in planning storage. Test old caches, outages, partial results, mobile layouts, dark mode and keyboard navigation before release.

### Milestones and acceptance criteria

| Milestone | First deliverable | Ready when |
| --- | --- | --- |
| 2A · Queue | Show pending duration, current reason and requested resources next to each queued lab job. | Held requests have separate submission and eligibility ages. A missing timestamp stays unknown. Historical median and 90th-percentile waits show the filter, period and number of jobs. |
| 2B · Efficiency | Check a small sample of completed lab jobs for CPU time, memory and GPU utilization coverage. | The dashboard reports measurement coverage and separates allocated resources from actual work. It withholds ratios if the numerator and denominator refer to different job scopes. |
| 3A · Alerts | Provide an on-page rule list with matching hardware, recent failures and shared capacity as triggers. | A condition fires once, clears on recovery and never triggers from a stale sample. The user controls quiet hours and can disable every rule. |
| 3B · Reporting | Produce a local month-by-month export with usage, storage movement, failures and coverage. | Totals reconcile with the dashboard over the same Eastern date range. Daily failure totals have been collected for the report period. Reports mark gaps and exclude live job paths. |

Release 2 adds the live request comparison, seven-day wait distribution
and efficiency measurements for the current lab. FRCE returned CPU time
and single-task batch memory peaks. GPU utilization remains unavailable
in the measured records, so the planner displays telemetry coverage and
allocated GPU-hours.

Release 3 adds opt-in browser alerts for matching GPUs, shared pool
pressure and new failed attempts. Monthly reports use daily failure
aggregates by Eastern end date, alongside measured compute and storage.
The CSV and print summary flag missing observations. See the
[verification record](../docs/verification.md#alerts-and-reports).

## Progressive Pool 1 sunburst

**Proposal for review** · [Implementation checklist](todo.md#progressive-pool-1-sunburst) · [Folder accounting rules](../SPEC-pool1-folder-growth.md)

The first question is “Which folder should I open?” Show the first ring as
soon as there is evidence for it. Refine the project and run rings while
the same scan continues. Keep the selected folder, colors and keyboard
focus stable across updates.

### What changes

The current three-level scan already visits folders in depth order within
each account. It checks files stored directly at each level. A folder
with no direct files can still contain the largest project on the system.
The first pass has a 45-second budget, followed by up to 215 seconds on
timeout. The browser normally reads the map every 15 seconds.

Separate the order of **display** from the order of **collection**.
[BeeGFS directory defaults](https://doc.beegfs.io/7.4.7/advanced_topics/storage_pools.html)
govern new files and can be overridden. [Quotas](https://doc.beegfs.io/7.4.7/advanced_topics/quota.html)
follow users and groups. Neither supplies a recursive Pool 1 size for a path.

### What the user sees

1. **Open the saved map immediately.** Keep all available rings. Show the age
   of saved data and separate bytes checked this pass from older readings.
   A new scan should never clear a useful map.
2. **On the first scan, list the top-level folders.** Unchecked branches
   show “Pending” in the table. Draw a first-ring sector as soon as a branch
   contributes verified bytes, including bytes found below it. Label the
   center “Pool 1 mapped so far” and percentages “of mapped bytes”.
3. **Split each branch as evidence arrives.** Give the first ring priority
   in the chart's limited space. Reveal level two across branches before
   spending the remaining sector budget on level three. Selecting a folder
   reveals its available detail immediately. Keep each parent total equal
   to direct files plus children, including any grouped children.
   A folder with no size evidence stays in the table without a sector.
   Show coverage gaps separately from folders still waiting.

### How to get an early answer

- Reuse the existing discovery and account routing. Rotate among top-level
  branches in shuffled rounds. On each turn randomly pick one unvisited
  level-two folder and check one of its level-three children if present.
  Draw one more from that account's shared queue of discovered children.
  Sample without replacement, preserve the queue across the continuation
  and drain it when discovery ends.
  A wide branch gets attention early and smaller branches still get a turn.
- Maintain bounded batches across both existing access streams. Yield
  between batches in a huge directory so a single listing cannot monopolize
  the scan. Keep partial listings separate until they pass validation.
  Stop at depth three for **Scan 3 levels**. Only an explicitly started deep
  scan or opted-in background update can collect deeper records.
- Keep a temporary preview in the local service. On a validated directory
  listing, replace its previous contribution and update its ancestors.
  Count allocated bytes once per file identity, including aliases crossing
  branches. Reuse only compatible cached placements. A newly verified empty
  listing replaces old direct files. Failure leaves the last reading dated.
- Publish a small, versioned preview after the first useful batch, then
  coalesce changes into three-second updates. Maintain per-branch totals
  in memory so each update avoids rereading the whole index. Poll
  `/api/folders` at this rate only while the scan is active and the page
  is visible. Keep ordinary refresh, concurrency, deadlines, scan
  locking and opt-in behavior unchanged. Discard the preview on cancellation,
  profile change or failed validation. Invalidate incompatible results when
  Pool 1 targets change.

### How much to estimate

On repeat visits, estimate a branch by combining fresh listings with
dated, unrefreshed listings. For a new branch, rank the bytes found so far.
A few very large files can dominate an entire project. Multiplying a
handful of sampled sizes by the number of children can reverse the ranking.
Use sampling to choose where to look. Defer any extrapolated sizes until
they can be calibrated against independent completed inventories.

Only established scan checkpoints enter saved history. Keep preview values
out of weekly growth, quota reconciliation and reports. Opening the chart
or selecting a sector never initiates storage work.

### How to judge success

First ship the preview with the existing traversal order, then compare the
rotating order under the same budget. Replay identical observations with
many deterministic seeds. Measure the first useful ring, when the leading
branch stays in first place, and how many of the final top projects appear
early. Report folder counts and elapsed time separately. Check placement
requests, error rates, memory and total runtime before adopting a new order.
Both orders must converge to the same totals on a fixed, fully readable tree.
