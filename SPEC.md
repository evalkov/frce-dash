# Spec: FRCE compute and storage dashboard — V1

Status: **Approved by the user on 9 December 2026; implemented. Final verification is recorded in [docs/verification.md](docs/verification.md).**

This spec and the accompanying [plan](tasks/plan.md) are one review package, as requested. [Research and verified observations](docs/research.md) support the choices below. Numeric research readings are examples from 9 December 2026, not configured dashboard values.

## Objective

Build a personal HTML dashboard that answers, within a few seconds of opening it:

1. How busy are the CPU and GPU resources, and what unallocated capacity is a candidate for new work?
2. How many CPU/GPU nodes are in maintenance, drained for another reason, or down?
3. How much storage is available at each of my configured locations, and what quota information is actually known?
4. What is my Pool 1 SSD usage and quota state, and how much Pool 1 space is free across all users?
5. Are BeeGFS targets and metadata reporting healthy states, and how recent are these observations?

## Proposed defaults and scope

- Open on this Mac using a launcher and a local web page. A small Python service obtains current readings over the existing `frce` and `frce-xfer` SSH aliases. The user approved this delivery default.
- Treat `valkove2` as “you.” Show CryoSPARC ownership and the lab group separately, with clear labels. Resolve account IDs dynamically.
- Start compute at `norm` and `gpu`, matching the supplied script. Offer discovered partitions in a filter, with access restrictions visible. Totals always state their selected scope.
- “Usage” in V1 means **Slurm resource allocation**. CPU execution percentages and GPU hardware utilization require a telemetry source and are not inferred from allocations.
- Monitor the verified storage locations below. Configuration can add other host/path pairs without changing presentation code.
- Keep collection read-only. One page, no database or mandatory frontend framework, and no cluster-side daemon.

## Design contract

The screen's job is daily capacity assessment. Its primary action is **Refresh**; its secondary actions reveal the nodes, targets, quota sources, and paths behind a number.

| Order | Content | Interaction |
| --- | --- | --- |
| Header | FRCE, account, connection state, last check, Refresh and auto-refresh control | Trigger a check; pause automatic refresh |
| Overview strip | CPU allocation/candidate count, GPU allocation/candidate count, maintenance CPU/GPU counts, Pool 1 shared free, your Pool 1 usage/quota | Jump to the corresponding detail |
| Attention row | Maintenance, failed sources, quota/capacity constraints, unhealthy targets | Expand evidence and source timestamps |
| Main row, left | CPU partition summary and GPU rows by model; your allocation and reported QoS limits | Filter partitions/model and inspect nodes |
| Main row, right | Pool 1 SSD: shared used/free, personal used/limit, separate lab and CryoSPARC context | Expand target and quota detail |
| Full-width table | Storage location, backend server/export, reported capacity, quota/headroom, access, data age | Expand a location; copy its path |
| Health section | Management reachability, storage and metadata target states, target capacity/inodes, mount observation | Inspect unhealthy targets first |

Proposed desktop arrangement:

```text
FRCE / valkove2                         Checked …  Auto: on  [Refresh]
CPU allocation | GPU allocation | Maintenance CPU / GPU | SSD overview
Attention: meaningful issues, or a compact last-check status
┌──────────────────────────────────┬────────────────────────────────┐
│ Compute                          │ Pool 1 · SSD                   │
│ CPU partitions                   │ Shared total / used / free     │
│ GPUs by model                    │ Your usage / reported quota    │
│ Your allocation / policy context │ Lab / CryoSPARC, separately    │
└──────────────────────────────────┴────────────────────────────────┘
Storage locations / servers / capacity / quota / access / checked
BeeGFS health / target exceptions / expandable details
```

Use aligned numbers, tabular numerals, labeled horizontal bars, compact tables, and system fonts. Blue/teal denote ordinary allocation/capacity; amber denotes maintenance/constraints; red denotes failures. Missing data is visibly labeled, never a green zero. High compute allocation alone is not a failure.

Follow the system light/dark preference. Keep normal text at least 14–16 px, use a consistent spacing scale, and avoid decorative gauges, gradients, oversized cards, and fabricated trend lines. Target a useful first overview at 1440 × 900. At 320/768/1024 px, preserve the reading order and stack panels; wide diagnostic tables may scroll within a labeled region. Keyboard access, visible focus, text equivalents for chart values, and WCAG AA contrast are required. Refresh must preserve focus, filters, and scroll position.

## Functional requirements

### F1. Compute allocation and maintenance

- Collect nodes once using the observed Slurm 24.11.1 JSON interface. Key records by unique node name, preserving partition membership, raw state flags, reason, configured/effective CPUs, allocated CPUs/memory, GPU resources, and observation time.
- Split the maintenance headline into GPU-capable nodes and CPU-only nodes within the selected unique-node inventory. A node with a positive configured GPU count belongs to the former; do not count it again in the latter. Partition rows retain their own clearly labeled scopes and are not summed into a cluster total.
- Show total, idle, mixed, fully allocated, maintenance, other drained, down/failing, reserved/planned, other unavailable, and unknown node counts as applicable. Preserve raw flags in detail. Use one primary category per node for a reconciling count; show overlapping properties as labeled badges.
- A maintenance classification requires a `MAINT` flag or an unavailable/drained state with an explicit maintenance reason. Initially recognize `maint` and reasons beginning with `maintenance`; retain/configure additional site conventions. Do not classify all drains as maintenance. Maintenance can coexist with running jobs.
- Keep allocated resources counted on draining nodes. Put their unused resources in an unavailable bucket. State exclusions take precedence over idle/mixed workload flags.
- Resource bars reconcile configured capacity into allocated, candidate unused, unavailable unused, and unknown amounts where measurement allows. Specialized/reserved CPUs are not candidates. Invalid/inconsistent counters produce an explicit data-quality state, not silently adjusted totals.
- GPU rows show model, total, allocated, candidate unused, unavailable unused, and affected-node counts. Parse generic and typed TRES without counting the same GPUs twice. Validate GRES as a fallback against fixtures, including comma-containing index lists and untyped resources.
- Candidate unused resources require a node eligible for new ordinary allocations. Exclude maintenance, drain, down, failed, nonresponding, powered-off/transitional, reserved, and planned resources from general candidates. Identify unused GPUs blocked by exhausted CPU or scheduler memory. If necessary fields are unknown, qualify the candidate reading.
- Use **candidate capacity**, not a promise of immediate job start: requested CPU/GPU/memory combinations, reservations, priority, QoS, and job constraints still affect scheduling.
- Show the user's allocated CPUs/GPUs from allocated job resources, including multi-GPU and multi-node jobs. Do not substitute job counts or pending requests for allocations. Current GPU QoS limits and their source/age appear nearby. An overall GPU cap constrains every model simultaneously; never add per-model headroom as independent entitlements.
- A partition ACL or policy query failure must not be presented as confirmed personal eligibility. Show cluster capacity with the eligibility limitation. Core allocation readings remain useful if policy reporting fails.

### F2. Storage at configured locations

Initial inventory:

| Label | SSH alias | Path | Display scope |
| --- | --- | --- | --- |
| FRCE home | `frce-xfer` | `/home/valkove2` | Server-reported filesystem/export and available quota |
| BeeGFS lab | `frce-xfer` | `/mnt/beegfs/valkov` | Whole mount plus separate Pool 1/2 views |
| Shared scratch | `frce-xfer` | `/scratch/cluster_scratch/valkove2` | NFS export; aliases `~/data` and `~/scratch` |
| Cryo-EM share | `frce-xfer` | `/mnt/RBL-MRRD-CryoEM` | NFS export; alias `~/cryoem`; root write access not granted when checked |
| Transfer-host local scratch | `frce-xfer` | `/scratch/local` | This host's local filesystem only |

- For each location show access host, backing server/export, mount, total/used/available bytes as reported, usage bar, available inode information, quota status, access observation, and timestamp.
- Keep **reported filesystem free**, **your quota headroom**, and **your usage** distinct. Missing quota reporting yields “Quota unavailable”; it never turns the filesystem's free space into a guaranteed personal allowance.
- Query limits for a specific filesystem where supported. Exit status zero with quota diagnostics is not automatically success. Preserve unknown, unlimited, finite, unsupported, inaccessible, missing path, and host-unreachable states separately.
- Permission checks are observations without creating files. A readable mount root may contain writable subdirectories; a root permission result is not a claim about every child path.
- Detect duplicate underlying exports/mounts and show aliases. Never add repeated paths, BeeGFS pool rows, and their parent mount together into a misleading “total space available to you.”
- Use bounded metadata/statfs/`df`/quota reads for frequent status refresh. The separately controlled lab inventory in [the folder-growth delta](SPEC-pool1-folder-growth.md) is the sole exception for directory scans; it is not part of status refresh.

### F3. Pool 1 SSD capacity for you and everyone

Make this a first-class panel, visible without opening details:

- **Shared Pool 1:** target-derived total, used, available space, percent used, count of reporting/expected targets, and least-free target. “All users” means shared aggregate capacity; no per-user leaderboard is required.
- **You:** UID-owned Pool 1 usage, reported byte/chunk limits, and finite quota headroom when available. If unlimited is reported, display “No finite quota reported; free space is shared” next to shared capacity.
- **Lab and CryoSPARC:** show separate GID/UID measurements under explicit labels. They overlap; no sum of these scopes is permitted.
- Query Pool 2 by the same method for context. An empty Pool 3 is “No targets,” not a failure or an invented zero-capacity percentage.
- Discover target membership from BeeGFS. `df /mnt/beegfs` and directory stripe defaults cannot measure Pool 1 occupancy.
- When finite applicable limits are known, display their remaining space separately. Any calculated “available under known limits” is at most the minimum of shared usable capacity and applicable quota headrooms, with a bounded estimate label. Incomplete limit coverage must be disclosed; do not advertise an exact writable allowance.
- Group limits apply to the destination file's group, including inherited lab group ownership; they are not an interchangeable substitute for personal limits. Quota usage is account/group-wide, not a recursive measurement of the displayed directory.
- Preserve source precision: quota CSV supplies bytes; target space output is rounded. Mark aggregate target capacity approximate. Check mirror-group configuration; if mirroring appears, distinguish raw target space from effective data capacity rather than blindly dividing all targets by two.

### F4. Observed BeeGFS health

- Combine management reachability, storage target reachability/consistency, metadata target reachability/consistency, per-target capacity and inode pressure, and a bounded client mount/path observation.
- Show target counts by pool and state, plus exception details with target/node IDs. Detect duplicate targets, missing expected targets, malformed rows, and incomplete collections.
- “Healthy checks” requires all required checks to be fresh, complete, and successful. A failed or missing check yields partial/unknown status even if the remaining targets look good. Preserve a detected fault if another check fails.
- Display capacity pressure separately from service health. Proposed adjustable thresholds are warning below 15% free and critical below 5%, evaluated on pools and individual targets. These are dashboard defaults, not asserted FRCE policy.
- Explain coverage briefly: this is observed client/target health, not a full filesystem integrity or performance test. No synthetic writes, `fsck`, benchmark, service restart, or configuration change belongs in the dashboard.

### F5. Opening, refreshing, and failure handling

- Opening via the launcher starts or reuses the local service, opens the page, displays any cached snapshot with its original timestamps, and requests fresh collection. Closely repeated opens/refreshes share an in-flight request and respect a 15-second minimum requery interval.
- Default refresh while visible: Slurm allocations 60 seconds; BeeGFS target health/capacity and filesystem locations 120 seconds; ownership quotas 300 seconds; partition/access/QoS metadata 600 seconds. Initial opening checks all groups; Refresh requests all groups subject to the minimum interval.
- Browser polling reads the local cache; it must not issue a remote command per panel or browser tab. Background/hidden pages pause periodic requests. Returning to the page checks whether data is due.
- Give each collector an independent result and deadline. A slow storage host must not block compute rendering. Commands get bounded timeouts; a collection group completes or reports failure within 30 seconds. Stop its SSH/process group on deadline to avoid accumulation.
- Keep the last successful value after a failure, visibly marking the failed refresh and previous reading time immediately. Never change its timestamp to the latest attempt. Mark otherwise successful data stale after two refresh intervals. Show no-data when no previous value exists.
- Persist the latest status snapshot locally and atomically, with user-only permissions. The implemented folder-growth delta additionally retains 30 days of directory observations. Closing the page stops new remote checks; an already-started bounded folder inventory can finish before the local service retires after 15 minutes of inactivity.
- Every panel exposes collected-at, last-attempt, source, duration, and collection status in details. Browser display uses local time with an explicit zone; the data contract uses UTC timestamps.

## Architecture and data contract

```text
Browser HTML/CSS/JS  →  local Python service on 127.0.0.1
                               ├─ SSH frce      → Slurm JSON / policy reads
                               └─ SSH frce-xfer → BeeGFS CLI / selected storage reads
                               ↓
                        latest local snapshot
```

Use Python 3.11+ standard library and plain HTML/CSS/JavaScript. Remote helpers run in Python isolated mode to avoid the documented `PYTHONPATH` contamination. Feed a fixed, reviewed probe helper over SSH; no remote installation is needed. Keep original `cluster_status_v2.py` as a reference and retain its existing behavior.

The local service serves only dashboard assets and fixed status/refresh endpoints. It accepts predefined collector IDs, never a browser-supplied shell command or arbitrary remote path. Use subprocess argument arrays, configured/validated SSH aliases and paths, strict host-key checking, and noninteractive SSH. Bind only to loopback; restrict Host/Origin and use a session token for refresh. Render remote labels/reasons as text. No SSH credentials enter HTML, JSON snapshots, or source control.

A proposed section contract:

```json
{
  "schema_version": 1,
  "account": "valkove2",
  "sections": {
    "compute": {
      "collection_state": "ok | partial | error | unavailable",
      "last_attempt_at": "UTC timestamp",
      "last_success_at": "UTC timestamp or null",
      "source": "frce / Slurm 24.11.1",
      "duration_ms": 0,
      "data": "normalized data object, or null",
      "diagnostics": []
    }
  }
}
```

The strings above describe field choices, not literal production readings. Keep observation health separate from collection health. Missing numeric values use `null`; unlimited quota uses an explicit enum. Store exact byte integers as decimal strings in JSON because aggregate BeeGFS capacity exceeds JavaScript's safe-integer range; format display values deliberately. Include approximation/source-precision metadata for target sums.

## Planned project structure and commands

```text
frce_dashboard/         Python CLI, collector runner, domain adapters, local server
web/                   index.html, dashboard.css, dashboard.js
config.json            Account, hosts, locations, cadence and display thresholds
Open FRCE Dashboard.command
tests/                 Parser, arithmetic, timeout/cache and server tests; fixtures
docs/                  Research, setup and verification notes
SPEC.md                Requirements
tasks/plan.md          Implementation decisions and order
tasks/todo.md          Acceptance checklist
```

Implemented command-line interfaces (the double-click launcher is the normal entry point):

```sh
cd /Users/valkove2/Developer/frce-dash
python3 -m frce_dashboard collect --config config.json --output /tmp/frce-status.json
python3 -m frce_dashboard serve --config config.json --host 127.0.0.1 --port 8765 --open
python3 -m unittest discover -s tests -v
python3 -m compileall -q frce_dashboard
```

No frontend build step or runtime package installation is planned. Use typed, small Python parsing functions separated from command execution; snake_case in Python and camelCase in JavaScript. For example, a helper such as `quota_headroom(used_bytes: int, hard_limit_bytes: int | None) -> int | None` returns `None` when a finite headroom is not established, rather than turning missing data into zero. Pass remote display strings through `textContent`.

## Verification and acceptance

Use standard-library unit tests with captured, sanitized command fixtures and purpose-built fault fixtures. Focus on behavior that can mislead the user:

1. The default page shows CPU/GPU allocation, maintenance, Pool 1 personal/shared capacity, storage locations, and BeeGFS health without changing tabs.
2. CPU/GPU inventory reconciles to unique nodes in the selected scope. Composite maintenance states retain their running allocations and never contribute unused candidate resources.
3. Multi-GPU jobs, mixed GRES formats, partition overlap, unknown memory, unavailable nodes, and restrictive overall GPU caps have explicit tests.
4. Pool membership and ownership scope are correct; Pool 1 never substitutes whole-mount free space. Unlimited, unknown, finite, exceeded, and conflicting quota cases display correctly.
5. CSV duplicate headers, chunk units, approximate target units, values above 2^53, missing targets, changed mirroring, and zero-target pools are covered.
6. A failed remote command or malformed response cannot produce false zero usage or a healthy badge. Successful-but-diagnostic quota responses are tested.
7. Independent timeouts, repeated refresh coalescing, stale-cache preservation, and reconnection are verified without submitting jobs or changing storage.
8. A read-only live comparison matches Slurm counts and quota bytes at their recorded sample times, and rounded target capacities within source precision.
9. Browser verification covers load, refreshing, cached/offline, partial failure, empty and permission states; keyboard navigation; 320/768/1024/1440 px; and no console errors. Save representative screenshots during implementation.
10. Cached status content renders promptly (target under one second locally); a failed status collector is reported within its 30-second deadline without holding other panels. The separate folder inventory has its own controls and budget. No commands on every compute node occur.

## Boundaries and deferred scope

- **Always:** preserve source timestamps, raw state meaning, ownership scope, units, and partial failures; verify against installed versions and keep the cluster integration read-only.
- **Ask first:** review this package before implementation; resolve later changes to public/shared hosting, persistent remote services, or monitoring software installation as scope changes. V1 needs none of those deployment changes.
- **Never:** modify jobs, migrate data, change quotas or permissions, expose SSH credentials, run directory scans beyond the approved bounded lab inventory, or overwrite the original script or unrelated files.

Deferred: hardware CPU/GPU utilization, I/O performance history, storage forecasts, notifications, arbitrary per-directory size scans, job submission/cancellation, migrations, and an all-user ownership leaderboard. Each requires additional data, cost, or behavior beyond the requested current overview.

## Approved defaults and future configuration

1. **Where to open it:** approved Mac launcher/local service. A cluster-hosted service through an SSH tunnel or a regenerated portable snapshot would change delivery, but not the metric definitions.
2. **Additional locations:** the verified FRCE inventory is above. Add any other requested hosts or paths, such as quietbox or leave01d, once their intended scope is known.
3. **Meaning of “me”:** approved personal account as the headline, with lab and CryoSPARC scopes visibly separate.

The user's explicit approval authorized implementation of these defaults. Additional hosts or a public/shared deployment remain separate scope decisions.
