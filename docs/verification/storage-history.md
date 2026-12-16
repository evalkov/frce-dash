# Storage history verification

On December 16, 2026, the live dashboard ran build `49f0d74a52459509459b`.
The latest daily and hourly byte counts were checked against the current
quota and filesystem responses for all 12 series.

| Scope | Source | Interpretation |
| --- | --- | --- |
| Pools 1 and 2, three owners per pool | Separate BeeGFS UID and GID quota queries | Personal, CryoSPARC and group ownership may overlap |
| Home | Filesystem counters at the account's home path | Server report specific to that path |
| BeeGFS mount | Filesystem counters at the lab path | All users across the filesystem |
| Shared scratch, Cryo-EM, RNABL work and RNABL GRID-SPE | Filesystem counters on each share | Whole-share usage, including other users |

The RNABL probes used the two configured Valkov paths on the transfer host.
Both returned NFS mount identities matching the corresponding exports from
the [December 10 assessment](../quota-assessment-2026-12-10.md). Their
capacity readings matched the prior export sizes. The history feature
does not invoke a folder inventory.

## Initial coverage on this Mac

The local history was seeded from successful December 10 observations
in the private assessment. We verified the original quota names and
numeric IDs against current readings, used the exact home path, and checked
the network mounts and lab subdirectories. All observations retained their
original timestamps. The raw evidence and the local databases remain
outside the repository.

Adding the RNABL locations changed the configuration identifier. The
old and new configurations were compared to verify that these locations
were the only difference. The existing Pool 1 database was copied using
SQLite backup under the new configuration identifier, preserving the old
database. Matching personal and service records added samples from
December 15 and 16. The duplicate December 10 reading counted once.
Replaying 216 recent observations into hourly history left the daily
summaries unchanged.

On the initial seven-day view, Pool 1 personal and service data covered
three dates. The other series covered two dates. The dashboard records
new samples during successful checks. A fresh installation begins with
its own available history.

## Checks

- 248 Python and 33 JavaScript tests passed, including concurrent updates,
  cache recovery, exact byte deltas, retention, repeated timestamps and
  the repeated Eastern hour when daylight saving time ends.
- The Chrome suite passed at 1440, 1024, 768 and 320 pixels. The checks
  covered all four ranges, selecting owners and shares, keyboard
  inspection, missing readings and cached source failures.
- In a separate Chrome session the cached chart appeared in 172 ms.
  The full browser run displayed the cached overview in 210 ms and a
  fresh Pool 1 reading in 4.66 seconds. These timings describe this run.
