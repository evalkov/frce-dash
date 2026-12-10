# Next development iteration

Prepared 10 December 2026. This is a development handoff and proposed work plan. The changes below have **not** been implemented. The existing dashboard is functional; its first iteration remains documented in [SPEC.md](../SPEC.md) and the completed portion of [tasks/todo.md](../tasks/todo.md).

## Objective

Make the storage overview answer three questions for each location: what allowance applies to this user or directory, how much of that allowance is used, and what capacity remains shared with others. Preserve the existing compute allocation, maintenance, Pool 1, and BeeGFS health panels.

The main gap is interpretation of storage sources. The dashboard already collects home capacity correctly, but its separate quota column says “Quota unavailable” because the standard Linux UID quota query returns no record. Home exposes a useful directory-specific capacity through NFS. Other shares expose only their enclosing shared capacity, and scratch has a documented default without a working live personal quota source.

## Start here

The local Git repository is `/Users/valkove2/Developer/frce-dash`. `/Users/valkove2/frce-dashboard` is a compatibility symlink to it. Keep that link while older launcher references or a running service still use it. The repository has no configured remote.

```sh
cd /Users/valkove2/Developer/frce-dash
git status --short
./'Open FRCE Dashboard.command' --no-open
```

The launcher prints the actual URL. It checks ports 8765–8774 and reuses a service only when the application, configuration, and source build match. A source/configuration change can start the updated service on a different port; use the newly printed URL. Python package names, application identity, and cache directory retain their existing `frce_dashboard` / `FRCE Dashboard` names.

Read these documents before changing data semantics:

1. [Quota assessment](quota-assessment-2026-12-10.md): evidence, units, scope, permissions, and unresolved questions.
2. [Full mount inventory](verification/quota-inventory-2026-12-10.tsv): timestamped discovery evidence, not a list to poll on every refresh.
3. [Original research](research.md) and [verification record](verification.md): established sources and regression coverage.
4. [Implementation plan](../tasks/plan.md) and [task checklist](../tasks/todo.md): the next iteration is appended after the completed first iteration.

Raw quota assessment evidence is available locally at `docs/verification-raw/quota-assessment-2026-12-10.json`. That directory is excluded from Git. Convert only the observations needed for tests into small fixtures with explicit scope and timestamps. A fresh clone will not contain the ignored evidence.

## Evidence that changes the design

These are observations from 10 December, not constants to embed in production:

| Location | Established evidence | Consequence for the interface |
| --- | --- | --- |
| `/home/valkove2` | 256 GiB total, 171.19 GiB used, 84.81 GiB available; parent `/home` reports about 50 TB from the same NFS export | Show live home-directory usage and remaining space, with directory scope and source evidence |
| `/scratch/cluster_scratch/valkove2` | FRCE documents a 5 TB default; NFS reports the whole 250 TiB export; UID quota RPC is unavailable | Show the documented default separately from live shared free space; personal remaining space stays unknown |
| `/mnt/RBL-MRRD-CryoEM/static` | Writable directory owned by this user; its parent root is not writable; both report the same approximately 22 TB share capacity | Surface the useful writable path, while labeling capacity as shared |
| `/mnt/rnabl-work/Valkov` | Writable lab directory; same approximately 60 TB reported capacity as its parent share | Add an explicit lab location with shared capacity |
| `/mnt/projects/RNABL-GRID-SPE/active/Valkov` | Writable lab directory; same 80 TiB reported capacity as its parent share | Add an explicit lab location with shared capacity |
| `/scratch/local` | Transfer host uses XFS `noquota`; login host uses group quota accounting with no finite limits for the user's ten current groups | Describe each host's local volume and quota mechanism independently |
| BeeGFS Pools 1 and 2 | Personal UID, service UID, and lab GID byte/chunk limits report unlimited | Preserve ownership usage and shared capacity as separate values |

FRCE's storage page uses “256GB” and “5TB”. The observed home value is exactly 274,877,906,944 bytes, or 256 GiB. Preserve “5 TB” as a quoted policy value until its exact byte semantics or a live record is established. [FRCE storage guide](https://ncifrederick.cancer.gov/staff/FRCE/Documentation/SystemInformation/StorageFRCE).

`/mnt/EMPIAR`, `/scratch/RIDE_scratch`, and `/mnt/csbms_scratch` also report writable root permissions on at least one inspected host. Keep them as discovered candidates unless the user wants them in the main dashboard; permission alone does not establish a personal allocation. No recursive directory inventory is needed for the next iteration.

## Data and presentation decisions

Keep these concepts separate in the normalized snapshot:

| Concept | Meaning and proposed handling |
| --- | --- |
| Reported capacity | Existing `total_bytes`, `used_bytes`, `available_bytes`, and `reserved_bytes`; retain exact decimal strings |
| Capacity scope | Add an explicit optional description of the observed scope: home directory, shared export, host-local volume, or pool |
| Live ownership quota | Preserve `quota` for actual UID/GID quota records, including finite/unlimited/unavailable states, grace periods, and source dates |
| Documented policy | Store separately from measurements, with source URL, review date, scope, and original units; never give it a live observation timestamp |
| Evidence and freshness | Identify the command/path behind a reading and track quota success/failure separately from a successful filesystem capacity probe |

Prefer additive fields for this small iteration. Existing snapshots lack the new scope/policy fields and must still render conservatively. `service.py` currently accepts schema version 1 when the configuration hash matches, even if the source build changed. If the contract becomes incompatible, explicitly migrate or invalidate the old cache and test that decision.

For home, establish directory scope using the configured account/path, the observed backend and mount identity, and a bounded comparison against the enclosing mount. Store the evidence. A matching round-number capacity or a hostname prefix alone is insufficient to classify arbitrary shares. The UI can say “Home directory allowance (server reported)” without inventing a UID hard-quota record or inode cap. If the relevant identity/evidence changes, return to an unclassified capacity state or retain an explicitly dated prior observation.

For scratch, “5 TB documented default” and “Personal remaining: unavailable” can coexist with a separate shared-free value. Do not subtract export usage from the policy limit. A future usage estimate from a directory scan would be a different measurement from authoritative quota accounting and is outside the automatic refresh path.

For group shares, label both used and free capacity as shared. A common backend/export can contain directories with different capacity limits: `same_filesystem_as` must not be interpreted as proof that their quota scopes are identical. Continue avoiding an aggregate “total available to you” across mounts, pools, and aliases.

For Cryo-EM, a configured row for `static` should use `~/cryoem/static` as its alias. `~/cryoem` resolves to the parent share and should remain identified as that parent. Display permissions for the exact row path.

BeeGFS's query without `--storagepoolid` prints separate per-pool tables. It is not an independent global aggregate-limit record. Preserve this uncertainty if discussing a complete personal writable allowance. User, service-account, and group usage overlap. [BeeGFS 7.4.7 quota documentation](https://doc.beegfs.io/7.4.7/advanced_topics/quota.html).

## Implementation map

| File | Relevant responsibility |
| --- | --- |
| `config.json` | Explicit locations, accounts, hosts, aliases, cadence; add only verified location and policy metadata |
| `frce_dashboard/filesystems.py` | `remote_probe`, targeted quota parsing, filesystem normalization, and backend identity |
| `frce_dashboard/collector.py` | Configuration validation, bounded SSH batches, atomic JSON writes |
| `frce_dashboard/sources.py` | Command routing, per-source observations, restart seeding, partial failure handling |
| `frce_dashboard/service.py` | Refresh coalescing, snapshot/cache contract, section timestamps, build/configuration identity |
| `web/storage.js` | `filesystemQuota`, `renderStorage`, Pool 1 ownership/capacity and health presentation |
| `web/ui.js` | Exact-byte formatting, capacity bars, status labels, DOM helpers |
| `web/dashboard.js` | Refresh and rendering lifecycle; preserves focus, disclosure state and scroll |
| `tests/test_filesystems.py`, `tests/test_sources.py`, `tests/test_server.py` | Parser, cache/freshness and service regressions |
| `tests/ui.test.mjs`, `tests/browser.mjs` | Display semantics and real-browser fixtures |

Implement Tasks 9–14 in [the checklist](../tasks/todo.md). Each task should leave the launcher and existing dashboard usable. Start with home, then the documented scratch policy, then verified group locations. Local quota interpretation and quota-specific freshness follow. Finish with browser and live-source comparisons.

## Verification workflow

Run focused checks during each slice; run the complete suite once the iteration is assembled:

```sh
python3 -m unittest discover -s tests -v
python3 -m compileall -q frce_dashboard
node --test tests/ui.test.mjs
```

For browser verification, start/reuse the local service and pass the URL returned by the launcher:

```sh
dashboard_url=$(./'Open FRCE Dashboard.command' --no-open)
FRCE_TEST_URL="$dashboard_url" node tests/browser.mjs
```

The browser suite needs Node 22+ and Chrome/Chromium. It creates an isolated browser profile and writes results/screenshots under `docs/verification/`. The first iteration's recorded baseline was 60 Python tests and 5 JavaScript tests; those counts are historical, not substitutes for running the current suite.

Cover these failures in particular:

- Home's UID quota command fails while its directory-capacity probe succeeds; the useful directory reading remains visible with the correct source label.
- A quota query fails after returning a valid finite record; cached values retain their old observation date and the latest failed attempt is visible.
- A documented limit is present but personal usage is missing; no percentage or remaining allowance is invented.
- Two paths on the same export report different capacity scopes; their values remain distinct.
- A writable child has a non-writable parent; the row accurately describes the child.
- Old caches lack the new fields; initial rendering and a subsequent refresh work.
- A host is unavailable; other sections still update within their existing deadlines.

Compare updated values with same-window read-only commands on FRCE. Record bytes before formatting and distinguish directory, UID, GID, pool, export, and host-local scopes in the comparison. Capture the expanded storage table at 320, 768, 1024, and 1440 px in both themes. Check keyboard controls, disclosure/focus/scroll preservation, stale data, hidden tabs, and source diagnostics.

## Constraints and completion

Retain the current lightweight delivery: Python standard library, plain HTML/CSS/JavaScript, a loopback-only server, fixed read-only remote commands, and the existing SSH aliases. Preserve bounded commands, two concurrent SSH batches, source-specific cadences, the minimum refresh interval, and idle shutdown. Metadata probes should not turn into background scans of user data.

Use configuration and recorded observations for scope; keep date-stamped capacity samples out of production constants. Render remote text through DOM text APIs. Keep raw evidence and runtime caches private; normalized test fixtures should contain only what a regression needs.

The next iteration is complete when home has a useful live allowance display; scratch distinguishes policy from unavailable live personal usage; the three verified lab paths have accurate shared-capacity/access labels; local quota states and quota-specific freshness are truthful; and the updated tests, screenshots, spec, README, and verification record agree. An unavailable scratch quota API is a documented source limitation and need not prevent these improvements.

The remaining external question is whether FRCE offers a supported personal scratch quota/usage report or a read-only storage API accessible to this account. The current shell tools and inspected NFS endpoints do not supply it. Record a verified source and its scope before adding an adapter. Do not contact administrators or configure new credentials as part of this handoff unless the user asks.
