# Implementation plan: FRCE dashboard

Status: Approved on 9 December 2026; implemented. Source: [SPEC.md](../SPEC.md). Task checklist: [todo.md](todo.md). Research: [observations and references](../docs/research.md). Results: [verification](../docs/verification.md).

The user requested a spec and plan before implementation and approved the combined package. This document preserves the build order and decisions; the dashboard and launcher now exist.

The [next development iteration](../docs/next-iteration.md), requested as a guide on 10 December, is proposed work rather than an implemented change. Its task list is appended to [todo.md](todo.md#next-iteration--storage-allowances). The completed first-iteration plan below remains the historical baseline.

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
| Latest snapshot cache; no historical database | Provides a useful offline view with a small implementation. History is outside V1. |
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

## Work coordination and review choices

No parallel agents are required for this plan. Once the normalized contract exists, domain parsers are separable, but changes to the shared web renderer and collector integration should remain sequential.

The user approved local delivery and the personal account as the headline scope. Additional host/path pairs can be configured later. Approved defaults are in [the spec](../SPEC.md#approved-defaults-and-future-configuration).

## Next iteration plan — 10 December 2026

Status: proposed development work, documented at the user's request; not yet implemented. The detailed rationale, source evidence, file map and verification commands are in [the development guide](../docs/next-iteration.md). Acceptance criteria live in the appended Tasks 9–14 in [todo.md](todo.md#next-iteration--storage-allowances).

| Order | Slice | Dependency |
| --- | --- | --- |
| 9 | Live home-directory allowance from collector through display | Existing first iteration |
| 10 | Source-attributed scratch policy alongside unknown personal usage | 9 |
| 11 | Verified writable lab paths with shared-capacity labels | 9 |
| 12 | Host-local quota mechanisms and explicit host scope | 9 |
| 13 | Independent live-quota freshness and cache handling | 9–10; integrate 12 |
| 14 | Browser/live verification and final documentation | 9–13 |

Checkpoints follow personal-storage semantics (Tasks 9–10), collection/scope integration (Tasks 11–13), and final verification (Task 14). Preserve the first iteration's architecture and source bounds. Use additive snapshot fields where possible, since existing schema-version-1 caches can survive a source-build change.

The main risks are confusing export free space with personal allowance, treating policy as a measurement, collapsing directory scopes on one backend, and assigning fresh dates to cached quota values. The task acceptance tests explicitly cover each risk. A supported live scratch quota/usage source remains an external unknown; displaying its documented default with unknown personal usage is sufficient for this iteration.

## Resource planning roadmap

Releases 1 and 2 delivered on 16 December 2026 · [Delivery checklist](todo.md#resource-planning) · [Release 1 verification](../docs/verification/resource-planning.md) · [Release 2 verification](../docs/verification/queue-efficiency.md)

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
[verification record](../docs/verification/alerts-reports.md).
