# Dashboard data sources

Start with the [setup guide](../README.md) for SSH access. The dashboard
uses the same FRCE permissions as the signed-in user. Each reading has its
own collection time. A failed refresh leaves the previous time visible.

## Login and scope

The compute and transfer hosts must agree on the login and numeric UID.
The transfer host supplies the home directory. The dashboard derives
shared scratch from the login and offers groups present on both hosts.
Group membership alone does not establish a project folder, service
account, or list of network shares. Configure these in Settings.

## Compute

- Slurm node, partition and job records supply current allocations and
  candidate resources. Count a node once across overlapping partitions.
  A pending request has no assigned devices. Reservations, maintenance
  and scheduler limits can keep idle resources unavailable.
- The [FRCE hardware guide](https://ncifrederick.cancer.gov/staff/FRCE/Documentation/SystemInformation/FRCEHardwareCapabilities)
  provides model reference values. Live policy and node state take
  precedence over hardware estimates.
- [Slurm accounting](https://slurm.schedmd.com/sacct.html) provides
  historical CPU and GPU allocations. Split elapsed allocations across
  Eastern calendar days. Four GPUs allocated for half an hour count as
  two GPU-hours. GPU utilization statistics are unavailable.
- CPU time and memory peaks require comparable accounting records.
  Missing measurements reduce coverage. A missing record cannot
  establish zero resource use.
- The optional shared service account contributes jobs only if the output,
  error or working directory is inside the configured folder. Cluster-wide
  counts are independent of lab filters.

## Storage and quotas

The [FRCE storage guide](https://ncifrederick.cancer.gov/staff/FRCE/Documentation/SystemInformation/StorageFRCE)
describes standard policies. A measured quota for the current account and
filesystem takes precedence over a published default.

| Reading | What it covers |
| --- | --- |
| Home | Capacity reported at the verified home directory |
| Shared scratch and network shares | Space reported by each filesystem or export, including other users |
| BeeGFS pool | Capacity of the targets in that pool, with reporting coverage and mirror status |
| User or group quota | Bytes and chunks charged to one UID or GID across that pool |
| Folder inventory | Files below the chosen root whose Pool 1 placement can be established |

Use the reported filesystem identity to recognize aliases. Keep shared
free space separate from personal quota headroom. Missing limits,
unlimited quotas, inaccessible paths and empty filesystems have different
meanings. A directory's permissions can differ from its children's.

Ownership totals can overlap, and files owned by an account can be outside
the configured folder. A folder can also contain files owned by other
people. The difference between the two readings cannot identify a path.

Read the [folder inventory specification](../SPEC-pool1-folder-growth.md)
for placement and deduplication rules and the [verification guide](verification.md)
for checks using synthetic data.
