# FRCE dashboard research

Date: 9 December 2026. These are planning observations, not a running dashboard. Live readings below were collected between approximately 13:48 and 13:55 America/New_York and will change.

## What was inspected

- `frce:/mnt/beegfs/valkov/cluster_status_v2.py`, including its collectors and render functions.
- `frce:/mnt/beegfs/valkov/docs/beegfs-pool-migration-valkove2-and-cryosparc.md`, validated by its author on 8 December 2026.
- The relevant infrastructure and account-limit sections of `/mnt/beegfs/valkov/infra.md` and `/mnt/beegfs/valkov/FRCE_GPU_JOBS.md`.
- Existing local SSH aliases, FRCE mount metadata, and the user's top-level home-directory symlinks.
- Read-only Slurm, BeeGFS, filesystem, and quota queries. No jobs, data, permissions, pool settings, or cluster configuration were changed. No recursive data scans or benchmarks were run.

## Dashboard design evidence

Two full-size reference screens were inspected: the Node Exporter Full overview and the Slurm dashboard. The former uses an overview row above grouped detail; the latter separates node states, jobs, and scheduler diagnostics. Their historical charts assume a time-series source. FRCE V1 will begin with current readings and will not fabricate history. [Node Exporter Full](https://grafana.com/grafana/dashboards/1860-node-exporter-full/), [Slurm dashboard](https://grafana.com/grafana/dashboards/4323-slurm-dashboard/).

| Reference | Useful observation | Decision for this dashboard |
| --- | --- | --- |
| Node Exporter overview | Headline readings precede collapsible diagnostic sections. | Keep the daily answers visible; put node and target inventories in expandable details. Use compact bars and numbers to fit the additional storage facts. |
| Slurm dashboard | Node availability and workload counts are distinct views. | Separate maintenance/state from allocated CPU/GPU resources. Keep personal allocations alongside cluster totals. |
| Grafana design guidance | Group related information, compare consistent units, and provide a clear route from overview to detail. | Organize one page into compute, Pool 1, storage locations, and BeeGFS health. Each overview links to the relevant detail. |
| W3C color guidance | State must remain understandable without recognizing a color. | Pair colors with text, counts, and patterns. Use a visible label for missing/stale data. |

The last two decisions follow [Grafana dashboard best practices](https://grafana.com/docs/grafana/latest/visualizations/dashboards/build-dashboards/best-practices/) and [W3C Use of Color](https://www.w3.org/WAI/WCAG22/Understanding/use-of-color.html).

The proposed visual direction is a compact operations page: system typography, aligned numeric columns, restrained blue/teal for ordinary allocation/capacity, amber for maintenance or constraints, red for failures, and explicit gray unknown states. System light/dark preference can be supported through CSS. Current values take priority over decorative gauges or charts.

## Verified connections and software

| Item | Observation |
| --- | --- |
| `frce` | `fsitgl-head01p.ncifcrf.gov`, login as `valkove2`; noninteractive SSH works |
| `frce-xfer` | `fsitgl-xfer03p.ncifcrf.gov`, login as `valkove2`; noninteractive SSH works |
| Slurm | 24.11.1; `scontrol --json show nodes` and `scontrol --json show partitions` work |
| BeeGFS | 7.4.7; CLI and client configuration accessible on the transfer host |
| Personal account | `valkove2`, UID 200278034 when inspected |
| Lab group | `ncif-cryoem-valkov-grp`, GID 100171 when inspected |
| CryoSPARC owner | `ncifvalkocryosparc`, UID 100180 when inspected; its quota can be queried from the ordinary user session |

Resolve names to IDs during collection; these IDs are evidence, not constants to bake into the UI.

## Compute findings

`scontrol --json show nodes` returned 165 unique nodes. Nodes belong to overlapping partitions, so adding partition node counts would overstate cluster capacity. The eight visible partitions were `short`, `norm`, `csbdevel`, `unlimited`, `largemem`, `gpu`, `dragen`, and `nci-dragen`. Some have account restrictions; visibility does not establish the user's eligibility.

At 13:55:17 EST:

| Partition | Nodes | Configured Slurm CPUs | Allocated CPUs | Maintenance observation |
| --- | ---: | ---: | ---: | --- |
| `norm` | 57 | 3,012 | 519 | 2 nodes with `MIXED,DRAIN` and reason `maint` |
| `gpu` | 53 | 2,712 | 769 | 10 nodes with `MIXED,DRAIN` and reason `maint` |

An earlier snapshot had 14 drained nodes across the cluster. That was not a count of 14 GPU maintenance nodes. Counts changed during inspection.

GPU inventory at the later read was V100 112, P100 52, A100 4, L40S 60, and H200 16: 244 devices. Observed allocations were respectively 38, 14, 4, 39, and 12. The GPU partition also contained reserved and planned nodes; unallocated devices cannot all be presented as immediately usable.

The current `gpu` QoS reported `gres/gpu=22`, `cpu=1200`, and typed GPU caps including A100 2, H200 4, L40S 26, P100 33, and V100 104. The older GPU guide described an overall cap of 40. Query policy live; typed caps cannot be added to bypass the overall cap. Slurm has a hierarchy of partition, job-QoS, and association limits, so this reading alone is not a complete scheduling prediction. [Slurm resource-limit documentation](https://slurm.schedmd.com/resource_limits.html).

### Existing-script issues to address

- `get_partition_summary()` combines down and drained nodes into `nodes_down` and does not collect the maintenance reason. A direct check confirmed that the installed `sinfo` text output renders current `MIXED,DRAIN` nodes as `draining`, so they are counted in that combined bucket; it does not establish a current lost-node bug. JSON preserves the underlying workload flags and maintenance reason for the new UI. Reserved nodes also have no distinct counter in the old summary, while `mixed-` planned nodes are counted as ordinary mixed nodes.
- Its blocked-GPU calculation only checks CPU saturation. Draining, down, reserved, or otherwise unavailable nodes require separate treatment.
- `get_gpu_user_map()` increments one device per running job record rather than summing allocated GPU resources. Multi-GPU jobs and expanded node lists need correct accounting.
- `run()` returns an empty string for timeouts/missing commands and ignores nonzero return codes. Empty data and failed collection must be distinct.
- `FreeMem` is OS-reported free memory, not scheduler-available memory. One inspected reading exceeded configured Slurm memory. Use allocation fields for scheduling context and validate measurements independently.
- The script supplies neither storage collectors nor an HTML/live-refresh service.

Consult the [Slurm node-state definitions](https://slurm.schedmd.com/sinfo.html#SECTION_NODE-STATE-CODES), but pin parser fixtures to the observed 24.11.1 JSON. Attempts to retrieve a version-specific archived man page did not succeed; installed command output is the version-specific evidence.

## BeeGFS findings

| Pool | Description | Targets | Total, approximately | Free, approximately | Observed target state |
| --- | --- | ---: | ---: | ---: | --- |
| 1 | `Default`, documented locally as SSD/performance | 39 | 317.861 TiB | 132.587 TiB | All Online / Good |
| 2 | `capacity` | 126 | 10,457.564 TiB | 3,830.898 TiB | All Online / Good |
| 3 | `balancing` | 0 | — | — | Empty pool |

These pool sums use `--listtargets --storagepools --spaceinfo --state`. Its capacity fields are rounded to 0.1 GiB; aggregate displays must reflect that precision. The `Free %` column is free space, not utilization. Minimum target free percentages were 34% in Pool 1 and 33% in Pool 2. Twenty-two metadata targets reported Online / Good, and the management node answered a reachability query. No storage buddy groups were returned.

Quota CSV readings were:

| Scope | Pool 1 used bytes | Pool 2 used bytes | Reported hard limits |
| --- | ---: | ---: | --- |
| `valkove2` | 475,287,531,008 | 48,034,270,973,056 | Unlimited space and chunks |
| `ncifvalkocryosparc` | 113,493,796,704 | 201,493,524,323,744 | Unlimited space and chunks |
| `ncif-cryoem-valkov-grp` | 1,415,958,951,840 | 247,197,671,891,264 | Unlimited space and chunks |

Pool 1 default limits also reported unlimited. Thus the useful view is personal usage plus shared physical headroom and the reported quota state. Unlimited quota does not reserve the free pool for this user. User, service-account, and group totals are overlapping scopes and must not be added together.

BeeGFS quota tracks ownership and storage chunks, not the size or file count of a chosen directory. Pool membership must come from the pool/target inventory; `df /mnt/beegfs` combines tiers. The installed CSV repeats the header name `hard`, once for bytes and once for chunks; parse these by position with a verified schema. [BeeGFS 7.4.7 quotas](https://doc.beegfs.io/7.4.7/advanced_topics/quota.html), [storage pools](https://doc.beegfs.io/7.4.7/advanced_topics/storage_pools.html).

The optional BeeGFS monitoring service uses InfluxDB and Grafana panels. No existing monitoring endpoint was identified in the supplied material. V1 can report observed target/mount health through CLI reads; throughput history and comprehensive performance diagnosis need a separate telemetry source. [BeeGFS monitoring service](https://doc.beegfs.io/7.4.7/advanced_topics/mon.html).

## Storage locations identified

| Location | Access host | Backing filesystem/export | Relevant observation |
| --- | --- | --- | --- |
| `/home/valkove2` | `frce-xfer` | `fssrgd-qmlo05p.ncifcrf.gov:/shared-home` | Path accessible; `df` reported 256 GiB total and about 84.81 GiB available |
| `/mnt/beegfs/valkov` | `frce-xfer` | `beegfs_nodev` | Both tiers can contain files below this path; separate pool measurements are required |
| `/scratch/cluster_scratch/valkove2` | `frce-xfer` | `fssrgd-fb20p.ncifcrf.gov:/cluster_scratch` | About 50.09 TiB available as reported by `df` |
| `/mnt/RBL-MRRD-CryoEM` | `frce-xfer` | `fssrgd-qmlo05p.ncifcrf.gov:/RBL-MRRD-CryoEM` | About 11.38 TiB available; root readable/searchable but not writable by this account |
| `/scratch/local` | `frce-xfer` | `/dev/mapper/vg1-tmp` | Local to this transfer host; about 882.8 GiB available, not cluster-wide scratch |

`~/data` and `~/scratch` both resolve to the shared scratch location. `~/cryoem` resolves to the cryo-EM export. Display aliases without counting the same capacity twice. NFS `df` describes the server's reported filesystem/export view, which may itself reflect server-side limits; it does not independently establish a personal quota.

`quota -s -u valkove2` returned exit code zero, included multiple NFS “Connection refused” diagnostics, and ended with “none.” Treat those diagnostics as unavailable quota reporting, not proof of an unlimited quota. Use targeted per-filesystem probes in the implementation.

Other SSH aliases exist, including `quietbox` and `leave01d`, but their storage was not inspected. Their inclusion remains a scope choice.

## Read-only probe recipes

Run Slurm commands through `ssh frce` and BeeGFS/filesystem commands through `ssh frce-xfer`. Apply an outer SSH timeout and individual command timeouts in the implementation.

```sh
scontrol --json show nodes
scontrol --json show partitions
squeue --json --user=valkove2
sacctmgr -nP show qos gpu format=Name,MaxTRESPU,MaxJobsPU,Flags
sacctmgr -nP show assoc where user=valkove2 format=Cluster,Account,Partition,QOS,DefaultQOS,GrpTRES,MaxTRES

beegfs-ctl --cfgFile=/etc/beegfs/beegfs-client.conf --sysNoEnterpriseFeatureMsg=true --liststoragepools
beegfs-ctl --cfgFile=/etc/beegfs/beegfs-client.conf --sysNoEnterpriseFeatureMsg=true --listtargets --storagepools --spaceinfo --state
beegfs-ctl --cfgFile=/etc/beegfs/beegfs-client.conf --sysNoEnterpriseFeatureMsg=true --listtargets --nodetype=meta --state --spaceinfo
beegfs-ctl --cfgFile=/etc/beegfs/beegfs-client.conf --sysNoEnterpriseFeatureMsg=true --listnodes --nodetype=management --reachable --reachretries=1 --reachtimeout=500
beegfs-ctl --cfgFile=/etc/beegfs/beegfs-client.conf --sysNoEnterpriseFeatureMsg=true --listmirrorgroups --nodetype=storage
beegfs-ctl --cfgFile=/etc/beegfs/beegfs-client.conf --sysNoEnterpriseFeatureMsg=true --getquota --storagepoolid=1 --uid --list 200278034,100180 --csv
beegfs-ctl --cfgFile=/etc/beegfs/beegfs-client.conf --sysNoEnterpriseFeatureMsg=true --getquota --storagepoolid=1 --gid 100171 --csv
df -B1 --output=source,fstype,size,used,avail,pcent,target /home/valkove2
```

The BeeGFS message-suppression option above is a per-invocation setting and does not edit its client configuration. Unknown diagnostics must still be retained. Pool 2 uses the same quota recipe with `--storagepoolid=2`.
## Implementation checks added during construction

The targeted Linux quota probe uses `quota -vwp --show-mntpoint --hide-device -f <mount>`, which queries the current SSH account on one filesystem. Its numeric block values are in KiB. A nonzero exit can indicate exceeded quota, so a valid complete record is parsed before treating exit 1 as unavailable. Empty output, missing records and RPC diagnostics do not establish an unlimited quota. [Linux quota manual](https://man7.org/linux/man-pages/man1/quota.1.html).

BeeGFS 7.4.7 reports quota “files” as storage chunk files and supports both global and per-pool restrictions. The dashboard labels chunk units and does not treat per-pool headroom as a complete personal writable allowance. [BeeGFS quota documentation](https://doc.beegfs.io/7.4.7/advanced_topics/quota.html).

The installed mirror query returns exit 0 with the exact stderr message `No mirror buddy groups defined.` when no storage buddy groups exist. This specific observation is retained as a note; other stderr diagnostics remain failures. Dashboard SSH calls disable connection sharing for their own invocations to avoid races with an existing ControlMaster socket. No SSH configuration or BeeGFS service configuration is edited.

