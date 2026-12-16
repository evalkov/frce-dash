# Queue waits and allocation efficiency

16 December 2026 · [Roadmap](../../tasks/plan.md#resource-planning-roadmap) · [User guide](../../README.md#resource-planner)

## Reading the views

The lab queue uses the current Slurm account group plus the configured owner
and CryoSPARC account. A service job needs evidence of a lab directory from
its working folder or output path. Former members remain storage-only.

- Submission age and eligible age use the observation time of each job
  source. A held or dependency-blocked job has no confirmed current
  eligibility age. A predicted start on a pending job cannot count as an
  actual start. A grouped array entry counts as one live queue record.
- The hourly report uses a rolling seven-day window. Queue waits use the
  recorded start as the inclusion date. The two timing modes require
  submission ≤ eligibility ≤ start. The delay is start minus either
  eligibility or submission. The median averages the two middle values
  for even samples. The 90th percentile uses the nearest rank.
- **Compare waits** selects the same partition, requested GPU model and
  GPU count across current lab accounts. CPU count, RAM, wall time,
  priority, reservations and software constraints can still differ.
  Unfinished waits do not contribute, so waits during congestion can
  look shorter than the eventual result. A small sample is identified
  when fewer than ten starts in the selection are timed.
- Efficiency uses the end date of completed attempts. Failed, cancelled
  and running jobs remain outside these ratios. Each measurement has
  its own denominator and coverage. A job can contribute to one metric
  even if another is unavailable. Allocation time in the three-month
  history has broader coverage and can include failed or ongoing jobs.
- CPU efficiency divides summed whole-job CPU time by the matching sum
  of allocated CPUs times elapsed seconds. The calculation keeps
  fractional seconds and withholds zero or implausible CPU readings.
  Child steps never add to an allocation's CPU time.
- The memory comparison divides summed batch peak resident sizes by
  summed matching memory allocations in KiB. It requires a single-node
  allocation, one single-task batch step and matching memory limits.
  The external step is ignored. A step's peak cannot measure simultaneous
  memory across multiple tasks. These peaks are a sizing aid.
  The [Slurm accounting field definitions](https://slurm.schedmd.com/sacct.html)
  explain the scope of each time and memory field.
- The GPU card displays allocated GPU-hours and the number of GPU jobs
  reporting numeric GPU counters. The observed FRCE accounting records
  supplied no utilization counters. A missing reading leaves utilization
  unknown. Even when present, [Slurm GPU accounting counters](https://slurm.schedmd.com/gres.html#Accounting)
  may represent high-water marks across tasks, which cannot establish a
  time-averaged percentage for a job.

## Verification

Build `d370132ff31d7ef0180f` passed 316 Python tests, 82 JavaScript tests
and the Chrome suite at 320, 768, 1024 and 1440 pixels. The final browser
run rendered the cached overview in 303 ms and fresh Pool 1 usage in
4.76 seconds. These timings describe a single launch.

A live comparison reconstructed eligible waits from 1,905 starts. The
sorted values matched the stored frequency tables. An independent
calculation from the same read matched CPU seconds and their allocation
denominator for 1,806 completions, the batch peak numerator and memory
denominator for 1,717 comparable jobs, and allocated GPU time for 445 GPU
jobs. The live report itself changes between samples.

Browser checks covered link navigation from a pending job, the two timing
modes, resource filters, small samples, current roster boundaries, stale
and absent results, measurement coverage and display of missing GPU
telemetry. Light and dark views were checked separately. Use the
[existing verification commands](resource-planning.md#reproduction)
to run the suites. Keep screenshots of live jobs local.

## Collection boundaries

The existing live queue provides pending detail. A separate bounded,
read-only `sacct` query requests one week of job and step records hourly.
Records join on database attempt and raw job identifier. Only frequency
tables and aggregate resource counters survive the planning query. The
new section keeps its own last successful check, cache and retry cooldown.
Optional background GPU and pool sampling does not trigger accounting
or folder scans.
