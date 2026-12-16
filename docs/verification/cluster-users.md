# Cluster usage by user

Checked on 16 December 2026 with the live FRCE scheduler, the existing
`cluster_status_v2.py` and a local Chrome session. Real usernames, job
details and screenshots are omitted.

## Live cross-checks

- Ran the script's partition and queue summaries alongside the dashboard
  collector in one read-only SSH batch. For `norm` and `gpu`, the node
  counts, configured CPU totals, allocated CPUs, allocated GPUs, GPUs
  blocked by CPU saturation and running and pending record counts agreed.
- The script adds one to its user breakdown for each running job whose
  node name matches a GPU host. This can count CPU-only jobs and miss
  devices on multi-GPU jobs. The dashboard uses the allocated GPU count
  and models from Slurm's `tres_alloc_str`. In the comparison, the sum
  across users agreed with the GPU allocation reported by the nodes.
- Compared queued requests against an independent `squeue` listing of
  pending GPU resources. The site's output includes a `gres/` prefix that
  the script's GPU request pattern misses. The dashboard reads
  `tres_req_str` and separates pending resources from allocations.
- Compared all visible job partitions with the set of nodes that
  belong to at least one partition. The combined CPU and GPU allocations
  matched the per-user totals. Nodes shared by partitions contributed
  once. Hosts without a partition assignment stayed outside capacity.
- The cluster summary travels in the existing compute SSH batch. It
  aggregates on FRCE before returning the result. Each pair of username
  and partition has a count of running and pending records, running CPUs
  and GPUs, counts by GPU model and pending CPU and GPU requests. No job
  names, IDs, command lines, logs, node assignments or folders are in
  this response. Lab jobs have their own separate, narrower collectors.

## Interpretation

The scheduler account determines what is visible. Running jobs reflect
assigned resources, so a completely idle process can still hold a GPU.
Pending arrays can appear as a single record. Records with other states
are counted separately. Pending jobs that request multiple partitions
appear in each matching partition row and once in a combined selection.

The queue and node inventory have independent observation times. A job
can start or end between the checks. Jobs in other queues can occupy
shared nodes. Gray allocated space represents a difference that cannot
be attributed to visible users. If the sum for users exceeds the node
allocation, the affected bar shows only the node reading. The table
keeps the queue counts. The dashboard checks node state and scheduler
memory as well as CPU saturation when reporting blocked devices.

Memory use follows the terminal script's estimate of configured memory
minus OS-reported free memory. A missing sample or an impossible combined
result leaves the estimate unavailable. Node eligibility still uses
scheduler-reserved memory.

## Regression coverage

The Python tests check remote aggregation, size and time limits, malformed
responses, empty queues, independent refreshes, cached readings on restart
and exclusion of raw job details. JavaScript tests check multi-partition
counts, GPU attribution, a changing queue, user filtering, unknown values
and node deduplication. Chrome tests use synthetic accounts to check
selection, sort, search, model filtering, independent lab scope, failed
refresh, recovery and narrow screens. The browser suite uses a private
temporary directory because captures of the live view contain usernames.
