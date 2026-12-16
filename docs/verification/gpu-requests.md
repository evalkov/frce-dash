# Reviewing GPU job requests

16 December 2026 · [Guide](../../README.md#reviewing-gpu-requests) · [Accounting definitions](queue-efficiency.md)

## Method

Use the dashboard’s current lab group, including only CryoSPARC jobs
with lab folder evidence. Running jobs come from the current queue.
Completed jobs use the same successful seven-day window as the Efficiency
panel. The existing hourly query adds the allocation’s node name. It
groups identical CPU, GPU and memory requests and grants by account,
partition, model and host. Raw job and step records are discarded.

[Slurm accounting fields](https://slurm.schedmd.com/sacct.html) distinguish
requests from grants. This comparison uses requested resources. The
CPU time and memory measurements use grants as their denominator. A job
must match a single node, its current partition and a compatible GPU
model. A generic GPU request can match a node with one known GPU type.
The current configured CPU count, GPU count and scheduler memory are
the reference. The original hardware inventory at dispatch is unavailable.

1. Compare each resource request to that resource’s node capacity.
   A full CPU or RAM request with some GPUs left is counted separately.
2. Divide capacity by the requested amount for each resource and round
   each quotient down. The smallest number is the count of identical
   requests that fit together. A count below the GPU-only count indicates
   a CPU or memory constraint. Count each job once even if both constrain it.
3. Compare the CPU and RAM shares with a user-selected multiple of the
   GPU share. The default is strictly above 1.5 times. This review
   threshold is a dashboard choice, independent of the fit calculation.

The measurements cover single-task batch peaks when allocation and
step memory limits match. The highest measured peak is shown alongside
sample coverage. Use the [GPU accounting notes](https://slurm.schedmd.com/gres.html#Accounting)
when interpreting missing utilization data. The availability of GPUs to
other work also depends on other simultaneous allocations, scheduling
policy, reservations, topology and workload needs. The comparison cannot
establish lost GPU-hours.

## Checks

An independent pass over the same seven-day Slurm response matched the
completed GPU count and the number with a valid single-node comparison.
The live data included one multi-node completion. A repeated one-GPU
request exceeded one quarter of the node's memory by less than 2%,
enough to reduce the number of copies that could run together from four
to three. The separate 1.5× highlight correctly stayed off for that case.

Automated tests cover mixed and missing hardware, requested versus
granted quantities, an exact ratio boundary, member identity changes,
missing memory measurements, aggregation across identical nodes, live
filters, partial data, caches and exclusions. The launcher tests cover
reuse beyond ten occupied ports and verify that discovery leaves idle
timers untouched. The [verification commands](resource-planning.md#reproduction)
run the full test suites.

Build `b8ad132b7b4c143955d9` passed 327 Python tests, 118 JavaScript tests
and the isolated Chrome checks at 320, 768, 1024 and 1440 pixels. The
release check measured a 488 ms cached overview and 4.93 seconds to a
fresh Pool 1 reading. Both GPU views were inspected in light and dark
layouts. No live job, request or scheduler setting was edited.
