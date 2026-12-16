# Slurm jobs and availability

Verified December 16, 2026 on build `a2df29f7f86d4b075766`.

A read-only comparison with a second Slurm queue query matched the six
displayed job IDs, states, working directories and CryoSPARC output folders.
The four running jobs had the same GPU models, node names and device indices
in both readings. Both pending jobs had requests and no assigned devices.
The configured CPU and GPU counts each equalled the sum of the allocated,
free, blocked and unknown counts across distinct selected nodes.

Chrome rendered the cached overview in 179 ms. A separate launch displayed
both cached queues in 209 ms. Browser checks covered widths of 320, 768,
1024 and 1440 pixels, both color schemes, keyboard filtering, launch
directory disclosure, node ordering and independent source failures.
Synthetic fixtures covered missing node data, an older summary with no
job rows, cached service jobs, successful empty queues and literal HTML
in names and paths.

All 216 Python and 23 JavaScript tests passed. The tests cover pending
requests, job arrays, conflicting GPU assignments, multi-node allocations,
per-node capacity, strict lab path boundaries and the private snapshot.
Local test captures and live queue records are excluded from this report.
