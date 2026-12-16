# Personal compute history verification

On December 16, 2026, we checked build `c5b5c9e06bb6ef4290d3` against live
Slurm data. The chart covered September 16 through the time of the check
on December 16. The first positive allocation in the returned data was
September 25. A day with zero recorded hours cannot establish whether
earlier records were retained.

## Validation against job records

The dashboard splits [Slurm job allocations](https://slurm.schedmd.com/sacct.html)
at midnight in America/New_York. To check those splits independently,
we ran separate `sacct -X -D -T` queries with each window bounded by
Eastern midnights expressed in UTC. We multiplied `ElapsedRaw` by
`AllocCPUS` and by the generic `gres/gpu` count. We compared those sums
with the dashboard's daily totals before rounding to hours. We omitted
the current day because active jobs accrue time between checks.

| Completed dates in 2026 | CPU-seconds difference | GPU-seconds difference |
| --- | ---: | ---: |
| September 16–30 | 0 | 0 |
| October 1–31 | 0 | 0 |
| November 1–30 | 0 | 0 |
| December 1–15 | 0 | 0 |

No records needed estimation or were flagged as skipped in this check.
The live collection took 1.68 seconds.

## Cross-check against summary reports

[Slurm summary reports](https://slurm.schedmd.com/sreport.html) for
`cluster UserUtilizationByAccount` matched the job records for the full
calendar months of September, October and November. Two shorter windows
differed.

- For September 16–30, the report returned only the September 30 usage.
  Job records also showed usage on earlier dates.
- For December 1–15, reported GPU time matched. The summary contained
  1,766,991 more CPU-seconds (490.83 CPU-hours). The difference fell
  within December 8–15.

The cause remains unresolved. The charts consistently use the job
records, which also provide the GPU model breakdown.

## Automated checks

All 235 Python tests and 27 JavaScript tests passed. The Chrome suite
passed at viewport widths of 1440, 1024, 768 and 320 pixels. Checks
covered range changes, synchronized inspection of both charts, keyboard
navigation, the daily table, zero usage, unavailable history and recovery
from a stale snapshot. Live screenshots and raw accounting rows are
excluded from this record.
