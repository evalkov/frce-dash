# Local alerts and monthly lab reports

16 December 2026 · [Roadmap](../../tasks/plan.md#resource-planning-roadmap) · [User guide](../../README.md#resource-planner)

## Scope

The planner reads the existing status snapshot. Rules and exports do
not submit jobs, traverse folders or start a separate polling loop.
The hourly accounting parser records daily counts by failure cause and
combines the past 24 hours of failures by completion second. It retains
no Slurm attempt IDs. A previously cached rolling count cannot supply a
missing day.

In the browser, a GPU or shared-pool match stays active until a newer
complete reading clears it. Each failure check compares counts per
account and end second. This handles simultaneous completions, late data
and the case where one failure ages out as another arrives. The first
observation of a new account sets its baseline. The browser saves opaque
account keys for this comparison. These are local identifiers and should
be treated as private.

Rules apply while the page is visible. Quiet hours use the Eastern
wall clock, including overnight intervals. Delivery after quiet hours
requires current qualifying evidence. A hidden tab may miss a GPU or
storage condition that cleared before it returned.

## Report checks

- The four calendar selections matched the lab chart in CPU and GPU
  seconds over the same Eastern dates. The oldest month had 15 days
  inside the accounting window. The current month covered 144 of 144
  expected account-days at the time of verification.
- Each monthly failure total matched the sum of its daily cause counts.
  Tests included duplicate attempts, job steps, midnight boundaries,
  repeated daylight saving hours and zero-duration failures.
- Measured lab storage changes matched the chart for both pools. The
  two series covered only two dates and one date respectively in the
  current month. Both were flagged as partial. Missing months retained
  blank values. A single date with two observations can show a change
  within that date.
- The downloaded CSV parsed into 40 data rows. Total seconds, attempts
  and coverage matched the sum of the current compute accounts. Former
  members appeared only in storage. The printed summary fit one US
  Letter page with the current roster. Neither output exposed job paths.
  Account labels are private, so exported data and screenshots stay local.

## Release checks

The [verification commands](resource-planning.md#reproduction) cover
Python parsing, JavaScript models and browser interaction. A separate
isolated Chrome profile verified the real CSV download, print layout,
saved settings, deduplication across a reload and two tabs, and disabling
rules in one tab while the other was hidden. Light and dark layouts
were inspected separately. User rules and optional sampling remained off.

Build `52cdf71d7b8a403de262` passed 319 Python tests, 105 JavaScript
tests and the Chrome suite at widths of 320, 768, 1024 and 1440 pixels.
The cached overview rendered in 282 ms and the fresh Pool 1 estimate
in 4.75 seconds in the final run. These are measurements from one launch.
