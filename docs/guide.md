# FRCE dashboard guide

Start with the [installation and settings instructions](../README.md).
For help with a specific task, jump to [lab efficiency](#lab-efficiency),
[resource planning](#resource-planner), [compute history](#compute-history),
[storage history](#storage-history) or [troubleshooting](#configuration-and-troubleshooting).

Double-click **[Open FRCE Dashboard.command](../Open%20FRCE%20Dashboard.command)** to start the local service and open the dashboard in your browser. Use the launcher again after a long break.

The dashboard opens with **Usage by account**. A personal profile shows
your own readings. If you choose an FRCE group, the first row summarizes
the lab. Select a name to filter the job list, CPU and GPU history, and
BeeGFS storage chart together. Use **Whole lab** to reset.
The table and the two history charts have independent time ranges.
On narrow screens, switch among **Live jobs**, **Hours** and **Storage**.
The bars in the hours columns compare each account with the highest
value in that column. Expand **Coverage & check times** for source details.
Use **Cluster** at the top of the page for the full FRCE queue.
Cluster availability always covers its own selected partitions.

Blue fills show allocated compute or used storage. The gray remainder
can include blocked, reserved or unmeasured capacity. Use the **Free**
counts and available space figures to see what you can use.

## Set up your own dashboard

Use a separate macOS login for each person. The service is local to the
machine and relies on the user's existing FRCE access. It does not provide
multi-user authentication. Keep personal caches, SSH files and private
rosters on the owner's computer.

1. Connect to FRCE and check that both `ssh frce` and `ssh frce-xfer`
   work without a password prompt and use the same FRCE login.
2. Open **Open FRCE Dashboard.command**. The dashboard verifies the same
   identity on both hosts and lists the groups they have in common.
   **My account only** works without a group, lab folder, or service account.
3. To include lab members, choose a group and give it a display name. To
   enable folder views, enter a directory under `/mnt/beegfs/` that you can
   read. A shared CryoSPARC account requires both a group and a folder.
4. Confirm home and scratch, then add any network shares you want to
   monitor under `/mnt/`. Choose your opening view and select **Open dashboard**.
   Discovery does not search for network shares or guess a project path.

Open **Settings** with the gear beside Refresh. Use **Profile & lab →
Detect account** after changing your SSH login. An account selected in
the lab table only filters the displayed readings. Selecting it never
changes SSH credentials, home directory, or personal quotas.

| Settings page | Controls |
| --- | --- |
| Dashboard | Show, hide or reorder sections below the overview. Restore the default order at any time. |
| Appearance | Preview system, light or dark mode, spacing and four accent colors. Cancel restores your saved appearance. |
| Defaults | Start on your account or the whole lab, choose a GPU model, history ranges and partitions, and set auto-refresh. |
| Profile & lab | Verify the login, set the lab name, group, service account and BeeGFS path, and manage former members for storage. |
| Storage | Check personal paths and add or remove additional network shares. |
| Monitoring | Change source intervals and low-space thresholds. Manage the optional Mac scratch schedule or open planner alerts and background sampling. |

**Save changes** reloads the dashboard. The daily scratch control applies
separately and can start a due measurement. Finish an active folder scan
before switching to a different lab or account. Changes to display or
refresh frequency preserve existing storage and availability history.

Settings are stored outside the checkout in a private file under
`~/Library/Application Support/FRCE Dashboard/` on macOS, keyed to the
configuration file. The active profile and saved preferences are local to
that installation. Different account and lab scopes use separate caches.
The dashboard only uses the SSH aliases from the trusted configuration.
It never collects SSH passwords or private keys.

## FRCE hardware and quotas

**CPU & GPU availability** shows memory per GPU from the
[FRCE hardware guide](https://ncifrederick.cancer.gov/staff/FRCE/Documentation/SystemInformation/FRCEHardwareCapabilities).
Expand **FRCE hardware** to compare the published inventory with all GPU
nodes visible to Slurm. The comparison includes occupied and maintenance
nodes, even when the availability table is filtered. A difference in counts
alone cannot establish why a device is absent. Job fit uses Slurm's
configured host memory and allocations.

**GPU partition · Slurm QoS** and **Job fit** read the QoS assigned to the
partition. Expand **Slurm limits & partition access** for the per-user
limits behind each ceiling. For a model-specific request, the smaller of
the combined and model caps applies. For example, a combined cap of 22
and an L40S cap of 26 give a ceiling of 22, assuming no GPUs are already in
use. The dashboard does not subtract current allocations from this figure.
Other account and job rules may apply. Missing or stale policies leave the
current limit unverified. Published GPU limits never fill in missing data.

**Storage across FRCE** places the
[FRCE storage guide](https://ncifrederick.cancer.gov/staff/FRCE/Documentation/SystemInformation/StorageFRCE)
beside measured directory, export and disk capacities. Home
capacity is reported in GiB separately from the guide's GB units.
BeeGFS limits come from user and group records for each pool.

The hardware and storage references were reviewed on December 16, 2026.
The dashboard bundles them locally in `web/availability.js` and
`web/storage.js`. It updates the comparisons on refresh without fetching
the website or running additional cluster commands.

### Daily personal scratch estimate

In **Storage across FRCE → Shared scratch**, the capacity column covers
the entire export. The personal estimate uses the allocated blocks owned by
your UID under `/scratch/cluster_scratch/<account>`. The dashboard subtracts
that number from FRCE's published 5 TB default, using decimal TB for this
estimate. A quota returned by the server takes priority.

Expand **Paths, mounts and permissions → Shared scratch**
for the total readable size across owners, coverage gaps, timestamp and
Slurm job. The scan stays on the same filesystem, counts hard links once
and skips symlink targets. Files owned elsewhere, unreadable contents and
account-specific policies can change the true balance. A partial scan
shows a lower bound on observed usage and an upper bound on space left
under the assumed default. Results older than 30 hours are marked stale.

Daily measurement is off by default. Enable it in **Settings → Monitoring**
to run a per-user Mac LaunchAgent independently of the browser.
It checks locally at login and 15 minutes past each hour. The first check
at or after 7:15 a.m. Eastern each day requests a single CPU and 512 MiB
on a Slurm `short` compute node for up to five minutes. The Mac must be
logged in and able to reach FRCE. If a connection or job fails, the last
reading remains visible and the task can retry the next hour. A successful
reading, including one with coverage gaps, ends that day's work.
Opening or refreshing the page never submits this job.

To install the schedule after setup or remove it, run the corresponding
command from the repository. Removal retains the last measurement.

```sh
python3 -m frce_dashboard.scratch_daily --install
python3 -m frce_dashboard.scratch_daily --uninstall
```

The agent lives at `~/Library/LaunchAgents/local.frce-dashboard.scratch.plist`.
Its command refers to this checkout and the Python interpreter used for
installation. Remove it before moving the checkout. The daily task writes
only a summary to the local cache. It does not store a directory listing.

## Lab efficiency

Choose **Efficiency** in the top navigation. The default is GPU jobs for
the whole lab over seven Eastern calendar dates, including today. Select
30 or 90 days, or filter to single-GPU, multi-GPU, CPU-only or all jobs.
Select an account name to focus the totals, recommendations and trend.
The comparison table stays lab-wide. Short vertical marks on the CPU and
RAM bars show the weighted lab values for the same workload and dates.
The shared CryoSPARC row requires lab directory evidence. Former members
remain storage-only.

Hover, tap or use the arrow keys on **Daily trend** to inspect one date.
Gaps mean there was no comparable reading. A partial range shows how much
history is available. Each attempt counts on its Eastern end date. A
successful job contributes its full run. The planner's separate seven-day
view uses the preceding 168 hours, and compute history splits allocations
over the dates when they ran. Counts and hours can therefore differ.

- **CPU time used** compares total measured CPU time with corresponding
  allocated core-hours. **Peak RAM** compares summed eligible batch peaks
  to their matching allocations. See the [measurement rules](verification.md#compute-and-jobs).
- **CPU-hours to review** models a per-job allocation of 125% of mean
  cores used, rounded up to at least one core and capped at the grant.
  It assumes unchanged runtime. Bursts, throughput and memory needs can
  make the modeled reduction impractical.
- **GPU-hours** are allocations. Slurm counter coverage cannot establish
  average activity. **Fewer fit** counts checked GPU jobs where CPU or RAM
  would limit identical requests on the same hardware. It cannot measure
  actual idle GPUs or queue delays.
- **Requests to review** groups comparable requests across equivalent
  nodes. A higher RAM peak in the available history is shown separately
  from the selected dates. Check failed jobs and bursts before changing a
  resource request. The panel never modifies submissions.
- **Failure and timeout rates** divide the respective counts by successful
  plus failed attempts. Timeouts are a subset of failures. Running,
  cancelled and requeued attempts are excluded.

## Resource planner

Choose **Resource planner** at the top of the page. The eight views keep
their own filters while you move between them or the dashboard refreshes.

- **Job fit** checks how many nodes have enough candidate GPUs of a single
  model, CPUs and scheduler RAM together. Edit a GPU preset or enter
  your own request. The four presets are examples. Review the partition and
  personal policy limits before submitting. A match cannot guarantee a
  start time, GPU memory, software compatibility or service-account access.
- **Queue waits** shows current lab requests and their reasons for waiting.
  Choose **Compare waits** on any pending job to select its partition,
  requested GPU type and count across the whole lab. Use the account
  filter to narrow the results. **Reset** restores the whole queue.
  The history compares median and 90th-percentile waits for jobs that
  started in the last seven days. Choose **Eligibility** for the delay
  after Slurm recorded eligibility, or **Submission** to include earlier
  holds and dependencies. Counts show how many starts had valid dates.
  The longest waits still in progress are absent from these statistics.
- **Efficiency** compares GPU requests with the capacity of the nodes
  that ran them. Choose successful jobs from the last seven days or
  running jobs. **All allocations** retains the seven-day CPU and GPU
  breakdown with measured CPU time, batch memory peaks, GPU-hours and
  telemetry coverage. Filter by account, partition, requested hardware
  or GPU count. See [how to interpret the results](#reviewing-gpu-requests).
- **GPU patterns** shows average candidate GPUs in the GPU partition by
  weekday and hour over the last 28 Eastern calendar days. Select a model
  and use the arrow keys or tap a cell for sample counts. Each 15-minute
  interval contributes its last complete reading. Stripes indicate gaps.
  Peak comparisons require readings on at least two distinct dates for the
  same weekday and hour. Observations start when this version runs.
- **Storage runway** estimates how long shared BeeGFS pools and network
  shares would take to reach the configured critical threshold, initially
  95% used. The calculation divides the space remaining to that threshold
  by net growth per day over the last seven Eastern calendar days. It uses
  the actual time between readings, requires three measured dates spanning
  at least 48 hours and excludes stale or incomplete data. These figures
  include all users. A lab account's quota and growth are separate.
- **Job failures** counts failed attempts by cause and current account
  in the 24 hours or seven days ending at each hourly accounting check.
  Only CryoSPARC jobs with lab folder evidence qualify. Attempts are
  deduplicated by Slurm database index. Steps, cancellations and requeues
  are excluded. A missing or incomplete report is flagged separately.
- **Alerts** lets you watch for a GPU request that fits one node, a
  shared BeeGFS pool reaching a chosen percentage used, or new lab job
  failures. Check the rules you want and choose **Save rules**. All start
  off. Set optional quiet hours in Eastern time, including overnight.
  **Turn all off** stops every rule immediately.
- **Reports** shows whole-lab totals for the selected Eastern calendar
  month, regardless of the account filter elsewhere on the dashboard.
  **Download CSV** includes exact allocation seconds, decimal hours,
  failures by cause, storage changes in bytes and coverage for each
  account and source. **Print summary** opens a report-only print view
  that you can save as PDF. Both exports include account labels and
  exclude live job details and paths.

### Reviewing GPU requests

The Efficiency panel compares CPU, RAM and GPU shares on single-node
jobs. The account rows count jobs. The request details group identical
resource requests and grants across nodes with the same capacity.
Running requests keep their individual job IDs and assigned nodes.

- **All CPUs or RAM** counts requests for all of either resource with
  fewer than all GPUs.
- **Fewer copies fit** checks how many identical requests would fit on an
  empty node. For example, four one-GPU jobs requesting 128 GiB each
  need 512 GiB. Only three fit on a four-GPU node with 503 GiB. Other
  workloads with lower memory needs could still use the fourth GPU.
- **Large CPU or RAM share** flags a CPU or memory share greater than
  1.5 times the GPU share by default. This adjustable threshold is a
  review aid. It is independent of how many copies fit.

Review the measured CPU time, highest comparable batch memory peak and
sample count for a pattern. The displayed per-job CPU and RAM budgets
are rounded down to accommodate as many copies as the GPUs allow.
Preserve workload headroom and benchmark representative jobs before
changing requests. The dashboard never edits jobs. It cannot establish
GPU idleness or prove that another job was delayed.

See [GPU request checks](verification.md#compute-and-jobs) and the
[CPU and RAM definitions](verification.md#compute-and-jobs).

### Local alerts

Checks run while this dashboard is visible and use the ordinary source
refreshes. Alerts appear above the lab table and in **Alerts**. The
browser saves rules, recent observation state and up to 20 alerts for
this dashboard address and configuration. Switching browsers, changing
ports or clearing site data can reset these settings. If browser storage
is unavailable, settings last only in this tab. Nothing is sent by email
or to an external notification service.

GPU and pool matches can alert immediately. They must clear on a fresh
reading before they can alert again. **Clear all** clears the inbox
without resetting the rules. Stale, incomplete or offline readings pause
the affected rule. Alerts held during quiet hours appear only if the
condition still qualifies. The first complete failure check establishes
a baseline. Later hourly checks compare failure counts by completion
second over the previous 24 hours. Longer gaps can miss attempts.

### Monthly reports

The current month runs through today. The three preceding calendar
months can include a partial first month because compute history spans
three rolling months. An account-day is a returned daily value for one
current account. A zero means no matching time or failures were recorded.
An empty value means no reading was available. Failed attempts count on
their Eastern end date. The previous cache format needs a successful
accounting refresh to supply daily failure totals.

Storage uses the first and last observations available within each month.
The two lab pool rows use the same set of reported identities at both
ends and show how many of the latest requested accounts reported.
Former members appear only under storage. Shared filesystem figures
include other users. Avoid adding these rows to lab account totals.
See [alert and report checks](verification.md#alerts-and-reports).

### Sampling and storage estimates

Runway history starts fresh when a network share changes identity or
capacity or a pool changes target membership or node placement. BeeGFS
reports rounded sizes. The planner tolerates changes of at most 1 GiB
and 0.01% per target relative to its first measurement. It suppresses
forecasts for net changes within 0.2 GiB per target. Older usage-only
measurements lack the inventory evidence needed to establish comparable
capacity. Network estimates exclude reserved blocks.

**Sample while the page is closed** is optional and starts off. Enabling
it keeps this local service running while the Mac is awake. After the
page goes idle it checks only Slurm nodes and BeeGFS pools, targets and
mirror groups every 15 minutes. The samples update history without
advancing the timestamps of live panels. This setting never requests
job records, quotas, folder scans or network share listings. It resets
when the service restarts. The separate folder update setting is unchanged.

## Who is included

**My account only** uses the verified login for jobs, compute history, and
personal storage. Cluster-wide availability and queue panels still show
the resources and jobs visible to your login.

With an FRCE group selected, the dashboard reads its member list when
checking jobs, accounting, or quotas. The owner and any configured service
account each appear once. Personal jobs cover all partitions. Service jobs
need a path inside the configured BeeGFS folder.

Use **Profile & lab → Former members** to add a former login and its
verified numeric UID. These entries contribute to storage only. You can
review them in **Storage history → Former members**. The dashboard omits
ambiguous identities.

## Cluster usage by user

This live view opens on **All partitions**. Choose one partition or
**norm + gpu** to focus on the default compute partitions. These
controls work independently of lab selection and the availability panel.

- The first three figures summarize GPUs and logical CPUs allocated to
  running jobs and the running job count. The smaller figures show pending
  demand. Slurm may combine pending array tasks in one queue record.
- The user table combines each username's jobs across the selected
  partitions. Sort by CPU or GPU count, look up a login, or filter by GPU
  model. The filters affect only the table. Select a username to highlight
  its allocations across the bars. Select it again to release the highlight.
- **Node capacity** shows CPU and GPU allocations and the available and
  blocked resources on the underlying nodes. Hover over an allocation or
  focus a username to highlight its share. The dashboard separates generic GPU counts from the
  breakdown by model so a job requesting four GPUs contributes four devices.
- Expand **All partitions** for node states, memory, CPU and GPU capacity
  and queue counts side by side. Nodes can serve multiple partitions.
  A selected partition's nodes can be busy with jobs from other queues.
  The combined totals count each node and job once. The memory estimate
  subtracts OS-reported free memory from Slurm's configured capacity.

The cluster view covers all visible users, including all service account
work. Only the lab view requires CryoSPARC jobs to have a lab folder.

## Jobs and compute availability

**My jobs** covers the configured personal account across all partitions.
**Lab CryoSPARC** shows jobs from the configured service account with
a Slurm output, error log or working directory inside your BeeGFS folder.
Service jobs without a lab path are omitted and counted separately. Other
members with jobs appear below these lists. Each queue check and the node
inventory retain their own observation times.

- Use **Active** or **Pending** to filter the lists. The account totals
  always show allocated resources. Pending rows show the request and the
  reason Slurm gives for waiting. Slurm can group pending array tasks.
- Running rows show the job name, ID, partition, time since the recorded
  start, CPUs, GPU model, node and assigned GPU indices. Device numbers are
  local to a node. A missing or inconsistent assignment stays unverified.
- Copy the full folder path with the button beside it. Personal jobs show
  the Slurm working directory. CryoSPARC often launches from its master
  directory, so the dashboard prefers the job's output folder, then its
  error log folder, then its working directory. Expand the folder label
  for a different launch directory. These paths come from Slurm. The
  dashboard does not inspect running processes or scan the filesystem to
  find them.

**CPU & GPU availability** starts with the `norm` and `gpu` partitions.
The overview counts each node once even when partition rows overlap.
For each GPU model, **Max on one node** shows the largest number of free
devices on a single node and one node with that capacity. The model selector
filters the GPU rows and **Node inventory**. Expand the inventory to see
free GPUs, CPUs and scheduler memory together, sorted by free GPUs and then
CPUs. Partition and model choices leave the job lists unchanged.
See the [Slurm and browser checks](verification.md#compute-and-jobs).

## Compute history

The charts initially show the lab across all partitions. Select your own
name to see personal allocations alone. **3 months** shows weekly totals
from the same date three calendar months ago through the latest check.
Weeks begin on Monday and boundary weeks can be partial. **30 days** and
**7 days** show daily totals. All date boundaries use Eastern time.

Move the pointer over either chart, tap a bar or focus the chart and use
the arrow keys to inspect the same period on both charts. Choose **By model**
to split GPU hours into color-coded segments. The setting stays active
in the current browser tab until you change it. **Daily breakdown**
lists all dates and model hours for the selected range.

The dashboard sums allocated devices or logical CPUs multiplied by the
time Slurm recorded for each job allocation. Four GPUs and 12 CPUs assigned
for two hours contribute eight GPU-hours and 24 CPU-hours. These figures
measure time assigned to jobs. They do not measure how busy the hardware
was. The [Slurm accounting query](https://slurm.schedmd.com/sacct.html)
excludes job steps. Failed and cancelled jobs contribute time they held
resources. Requeued attempts count separately. Pending time contributes
nothing. Jobs crossing midnight contribute to each date they ran.

The chart uses the job records available to the configured account.
Zero means no allocation time was recorded for that date. The panel
identifies the first recorded use if it falls after the range starts.
The [verification guide](verification.md#compute-and-jobs) covers
coverage and the comparison with Slurm summary reports.

## Storage history

Select a location to see used space and its change from the first to the
last reading in the selected window. The default **7 days** view shows the
last reading each day. **30 days** and **3 months** extend the daily view.
**24 hours** shows the current hour and the preceding 23 hours. Times are
Eastern. The current hour and current day are partial.

- For BeeGFS Pool 1 and Pool 2, choose **Lab accounts**, an individual,
  CryoSPARC or **Lab group · GID**. The group can overlap individual
  accounts and is measured separately. The lab subtotal compares only
  readings with the same set of reported usernames and UIDs in that pool.
  Individual histories can start earlier. If only Pool 2 has a current
  reading for a selected member, the chart opens there.
- **BeeGFS · all pools** covers all users. **FRCE home** shows capacity
  usage reported at your home directory. Shared scratch and any additional
  network shares show whole-filesystem usage, including other users.

Point, tap or use the arrow keys to inspect a time. Dots show measured
values, vertical bars show the sampled low and high, and dashed lines
connect observations across gaps. A missing period has no assigned value.
The breakdown lists measured periods only. Its change column compares
the last reading with the last reading of the preceding measured period.
The overall change includes any movement within the first period.

History grows from successful quota and filesystem checks while this page
is visible with auto-refresh enabled. Manual refreshes also contribute.
No directory walk or extra background job is needed. The range selector
does not retrieve older data from the cluster. See the
[storage history checks](verification.md#storage-and-folders) for reproducible
checks with synthetic readings.

## Quick Pool 1 estimate

For a personal profile, **My account** shows your Pool 1 usage. Add a
BeeGFS folder in **Profile & lab** to enable the folder map and inventory.

**Lab accounts** shows the Pool 1 space owned by the lab accounts BeeGFS
reported, including CryoSPARC when available. It checks the configured owner's
account, the service account and the lab group's listed members together.
Former accounts are checked separately by UID. The count beside the
subtotal shows coverage. An omitted account has
unknown usage. If the member check fails, an independent current reading for
the owner and service account can supply a narrower subtotal.

This is an ownership estimate across the pool. It can include files outside
the lab folder and miss files owned by others. The lab group quota overlaps
individual accounts and stays separate. Only accounts with the same username
and UID on both dates contribute to the net change. A dash means there is no
comparable reading. The comparison favors a week-old reading, then a shorter
span of at least one hour. The date shown is the actual baseline.

**Saved folder sizes** reads the last published Pool 1 snapshot. Choose a
level relative to the configured BeeGFS folder. Level 1 lists its direct
subfolders. Levels 2 and 3 show the next two tiers. Each size includes
the recorded files at every depth
below that folder. Levels overlap, so view them separately. Direct files
above the selected level are included in the mapped total. A partial
snapshot may omit many folders and files.

The default level is 3. The table ranks the largest positive changes between
comparable snapshots taken seven to eight days apart. Gaps affecting a
folder, an unfinished inventory or a missing baseline produce a dash in
**7-day net**. Until comparable measurements exist, folders are sorted
by space in recently modified files. **Recent** counts an edited file's full
allocation for the dates shown. Choose **Largest folders** to see the size
ranking or select a folder to open its saved map.

**Sampled directory changes** checks live timestamps across all pools. It
checks up to 512 immediate entries in your configured folder,
then samples up to 64 entries per selected recent branch. The sample has
a two-second time budget and never opens a level-three directory. Creating,
deleting or renaming entries may update these timestamps. Changes deeper
in the tree or in unsampled branches can be missed. The sample is independent
of the saved Pool 1 sizes.

## All-pools folder map

If you have a saved `scan_usage.py` report, you can explore the entire
folder tree without running another scan. Choose the same BeeGFS root in
**Profile & lab** that you used for the report. From the dashboard folder
on your Mac, run the command below with your numeric Slurm job ID.

```sh
python3 -m frce_dashboard import-scan --job-id JOB_ID
```

The importer reads `summary.md`, `errors.tsv`, `folders_direct.tsv` and
`all_dirs.tsv.gz` from `/scratch/cluster_scratch/$USER/beegfs_scan/results_JOB_ID/`
over your configured compute connection. It expects the 1 GiB report format.
It verifies the root and totals before replacing the private index in the
dashboard cache on your Mac. A failed import keeps the previous snapshot.

Open **Folders** in the top navigation. Choose **Space** or **File count**.
Click a slice or row to zoom in, the center to go up, or a folder in the
path to jump back. The chart shows up to three rings at a time. You can
continue through every level that the scan reached.

- **Subfolders** compares immediate children, including their contents.
- **All levels** lists every folder in the selection. Parents include their
  descendants, so adding the rows would count data more than once.
- **Direct files** ranks each folder by its own files. A blank date means
  the report did not give a separate modification date for those files.

Search by folder name or select **Over 1 GiB** to narrow the list. The
sunburst keeps the whole selection in view. **Scan details** shows any
coverage gaps. Hard links are counted once per link. The report combines
all storage pools and cannot identify an individual file’s pool.

The date in the header is the scan time on FRCE. Refreshing the dashboard
does not start a scan. Import a newer job to replace the map.

## Pool 1 sunburst

The **Pool 1 explorer** opens **By account** for a personal profile with
no folder. Each slice shows one
account's share. Refresh updates the readings without starting a folder scan.
**By folder** shows saved sizes under the folder you configured. The difference
between the two totals cannot be assigned to a particular folder. Quotas
include files elsewhere, and the map may have gaps or include other owners.
The panel keeps both totals visible when you zoom in. Under **By account**,
the ownership summary divides mapped bytes among reported accounts, other
owners and files whose owner has yet to be checked. It compares the actual
numeric file owner with the reported account IDs. The account used to read
the path does not establish file ownership.

## Detailed folder inventory

The **By folder** sunburst and table cover all owners. Your configured
folder is level zero. Selecting a folder keeps the same level-three limit
in both views. For example, `group/project/run` opens a summary of the
job's saved allocation, file count and recent activity. Use **Up** or the
breadcrumbs to return. Paths can be copied directly.

By default, the dashboard reads saved folder data. **Refresh** and
**Auto-refresh** control the fast status checks. Use the separate
**Background updates** checkbox under **By folder** to keep building the
folder map. This choice persists across tabs and local service restarts.

### Seeing the largest folders first

With **Background updates** off, choose **By folder → Scan recent**. It looks
at running jobs, folder changes and the largest Pool 1 allocations in files
modified over the past seven days. These clues guide the search. Only
files whose placement is confirmed on Pool 1 count toward the estimate.

**Recent folders** shows up to five clickable paths with the most space
verified during this scan. The sizes include older files found there.
The sunburst also includes prior readings from folders the scan skipped.
Select **Recent activity** in the table to rank folders by the space
used by files modified in the past week. Net growth requires
comparable readings a week apart.

Choose **Scan 3 levels** for wider coverage. In **Current usage**, both
manual scans refresh the live preview about every three seconds.
On a first scan the inner ring shows top-level folders. The next two rings
add detail as the scan runs. Select a folder to see its available detail
right away. If you have a saved map, you can use all its rings from the
start.

The scan takes turns across branches. Each checked file counts toward its
parent folders, so even a folder with no direct files can show up early.
Percentages refer to the space mapped so far. Rankings can change when a
large file turns up. **Pending** means a size is still unknown. A **scan
gap** means a check failed. The preview shows how much space comes from
older readings and when they were taken.

Only saved checkpoints feed history, reports and the account comparison.
If you switch to a history view, choose **Show live preview** to return.
Stopping either scan discards the live preview and keeps the last checkpoint.

### Background and manual scans

- Each background batch uses up to **10 minutes** for collection. Local
  publication and connection cleanup can take additional time. A visible
  dashboard can request the next batch after a one-minute break. The wait is
  15 minutes after a failure and one day after finishing a cycle. A hidden
  page does not start another batch. **Stop background updates** turns off
  continuation and leaves completed directory work on disk.
- The worker resumes the existing queue. It mixes recent directory activity,
  busy CryoSPARC projects, the largest backlogs and large allocations whose
  owner is unknown. Eight of each 32 selections go to the oldest waiting
  folders, when available. Queue size measures outstanding work in folders,
  not bytes. Later background cycles reuse verified placements for unchanged
  files. A change in Pool 1 membership requires fresh placement checks.
- A background check can visit deeper directories. It rolls their recorded
  bytes into level three. The page continues to read the last published map
  while new observations are processed. A batch aims to save an initial map
  after one minute, then at four-minute intervals and at the end. A single
  slow folder can delay a checkpoint. The dashboard shows coverage gaps
  and keeps net changes unknown where the observations cannot be compared.

Turn off background updates to use the manual controls.

- **Scan recent** runs once with a 30-second search budget. Connection
  cleanup and final checks can take a little longer. It checks up to
  192 folders per access account, including selected subfolders down to
  level 5. The outer ring includes these deeper readings. Folders with
  over 2,048 entries keep any saved size and appear under **Coverage gaps**.
  A project can be active even if its own timestamp has stayed the same.
  Use a broader scan if a folder you expect is missing.
- **Scan 3 levels** checks direct files through level 3 using your account
  and the shared account if configured. The first pass has a 45-second
  budget. If it runs out of time, the dashboard saves a checkpoint and can
  continue once for up to 215 seconds if the remaining work fits in a
  request. Pool checks and local processing can take extra time. The scan
  leaves the deep scan queue alone and never enters level 4.
- The map separates verified bytes from older local measurements. Files
  below level 3 and files in unchecked folders can contribute their last
  indexed sizes. These estimates can miss additions or retain deleted files.
  A partial map alone cannot establish net weekly growth.
- **Start deep scan** requests one batch with a two-hour limit. A new cycle
  performs full verification if the initial index is missing or the last full
  pass is at least seven days old. Other updates can reuse unchanged placements.
- **Pause deep scan** stops collection and saves the queue. The folder views
  keep the most recent usable published snapshot. The saved queue can be
  further along than that snapshot.
- **Resume deep scan** continues the queue on request. A timeout also leaves
  unfinished work paused until you request another batch.
- **Full verification** explicitly checks placement again.

Only one scan runs at a time across tabs and service versions. Partial maps
appear at checkpoints. Unchecked or unreadable areas are listed in Coverage
gaps. Completed directory work persists across local service restarts.

Outside the live preview, progress refreshes every 15 seconds while the
page is visible. During a background
update the file counter includes checks in the current folder, even while
the folder count is unchanged. The deep scan shows
processed folders out of the discovered total, the current path, file
metadata checks, reused placements, and placement checks. The total grows as
nested folders are discovered. Older scans still report top-level folder
groups. Folders differ in size and may contain gaps, so the percentage does not
estimate remaining time.

An already-started inventory can finish after its tab is hidden or closed. New
inventories require a visible page. The Mac must remain awake and connected to
FRCE. No permanent remote agent or scheduled login job is installed.

The map estimates allocated regular-file bytes verified against Pool 1 targets.
It counts hard links once under a canonical observed path, excludes directory
symlink targets, and reports ambiguous/mirrored/mixed-pool placements as gaps.
It is not a reconciliation of shared target capacity or ownership quotas.
Collection spans an interval during which files may change.

Incremental readings are labeled **Incremental / cached estimate**. Metadata checks
do not establish every possible pool migration; full verification reconciles
placement. The panel shows cached record counts, the last full pass, and actual
observation dates by scope for both current and baseline readings. Failed areas
may retain older sizes with explicit gaps. Incremental updates still perform metadata
work, so their duration depends on the directory and file counts and changes.

Seven-day changes require a compatible observation from seven to eight days
earlier; both actual dates are displayed. **Building history** means the
baseline is missing, not zero growth. Deletions, renames and tier migrations can
affect folder deltas. Comparisons involving cached readings are labeled
estimated; usable verified baselines are preferred. **Recent activity** instead shows the current allocation
of recently modified files; it does not establish new bytes or net growth.

## Requirements and launch

- Python 3.11 or newer locally; no packages or frontend build are required.
- Network/VPN access to FRCE and working noninteractive `frce` / `frce-xfer` SSH aliases for your own account.
- Existing trusted SSH host keys. The dashboard does not enroll keys, prompt for passwords, or change SSH configuration.
- Remote Python and the existing Slurm, BeeGFS, `findmnt` and quota commands. The probes run through SSH; no software is installed on the cluster.

From a terminal:

```sh
cd /path/to/frce-dash
./'Open FRCE Dashboard.command'
```

The normal URL is `http://127.0.0.1:8765`. The launcher checks up to 20 local ports for a matching application, configuration and build. It prints the URL it opens. Discovery checks do not keep older services awake.

For a foreground service that stops with Ctrl-C:

```sh
python3 -m frce_dashboard serve --port 8765 --open
```

To collect one normalized JSON snapshot:

```sh
python3 -m frce_dashboard collect --output "$HOME/frce-status.json"
```

## Reading the numbers

| Reading | Meaning |
| --- | --- |
| CPU/GPU usage | Slurm **allocations** in logical CPUs and GPUs. Hardware utilization is not measured. |
| Free / available | Unallocated resources without known node, CPU or scheduler-memory blockers. Access, partition state, reservations, job shape and policy can still prevent a job from starting. |
| Blocked | Unallocated resources excluded because of a known constraint such as maintenance or exhausted scheduler memory. |
| Maintenance | CPU-only and GPU-capable nodes are separate. Running allocations on maintained/draining nodes remain counted; their unused resources are unavailable. |
| Pool 1 shared free | Approximate capacity summed from the discovered SSD targets. Mirroring or incomplete health/coverage changes the label to raw or unverified capacity. |
| Your Pool 1 usage | UID-owned quota usage across the pool. “No finite quota reported” does not reserve shared capacity for you. |
| Lab / CryoSPARC usage | Separate GID/UID ownership scopes, which overlap and are never summed. BeeGFS “chunks” are not a count of end-user files. |
| Filesystem capacity | The filesystem/export's reported space, separate from your own quota and usage. NFS capacity may itself reflect server-side limits. |
| BeeGFS health | Fresh, complete observations of management, storage targets, metadata targets and the client path. This is not an integrity or performance test. |

Storage checks cover your home, shared scratch, and the locations you
add in Settings. Access can vary by subdirectory. See [storage and quota
sources](research.md#storage-and-quotas) for how those readings are interpreted.

## Refresh, cache and shutdown

| Source | Visible-page refresh cadence |
| --- | --- |
| Cluster usage by user, lab job queues and node availability | 60 seconds |
| Personal and lab CPU and GPU history | 1 hour |
| Seven-day queue waits and up to 90 days of allocation efficiency | 1 hour |
| BeeGFS targets and health | 120 seconds |
| Filesystem locations | 120 seconds |
| BeeGFS ownership quotas and directory changes | 300 seconds |
| Saved folder sizes from local history | 15 seconds |
| Current usage during a manual three-level scan | 3 seconds |
| Partition/access/QoS metadata | 600 seconds |

Opening the page or pressing Refresh requests the status sources, with a 15-second minimum between repeat queries. Tabs share collection work. Unchecking Auto-refresh pauses remote requests while retaining a local status heartbeat. Hidden tabs stop polling and refresh requests; returning to an active tab checks due sources if Auto-refresh is enabled.

Failed checks retain prior valid values and their original dates, including after a service restart. Partial results and unknown values stay visible. Otherwise successful data becomes stale after two cadence intervals. Each collection group has a 28-second budget with bounded process cleanup; only two SSH batches run concurrently.

With planner sampling off, closing all dashboard tabs stops new page requests.
An already-started folder scan may finish within its budget. The local
service normally exits after 15 minutes without page activity once the
inventory is no longer running. Optional planner sampling suspends that
idle timeout. The separate personal scratch schedule continues until removed.

The service saves readings in `~/Library/Caches/FRCE Dashboard/` on
macOS. New profiles use a `profiles/<scope>/` subfolder. The cache can
include account names, job names, folder paths, and storage measurements.
Keep it private. Existing installations may keep their original cache
location to preserve history.

The private Pool 1 database keeps 30 days of successful account readings,
pruned on each new sample. It records the observation time, username, UID
and byte count. Each dashboard configuration has its own history.

The storage chart database retains 100 calendar days of daily summaries
and 48 hours of hourly summaries relative to the newest measurement.
It keeps the first, last, minimum and maximum byte counts and sample count
for each interval. Timestamps prevent duplicate readings. The first time
the dashboard identifies each Pool 1 account, it imports matching local
observations for that configuration by username and numeric ID.
The same database keeps comparable capacity readings and the latest
pool target inventory for the planner. The separate availability database
keeps 28 days of aggregate GPU counts by model and time interval.

Folder observations live in a separate `folders-<scope>/history.sqlite` beneath
that cache directory. Directory history is pruned to 30 days when scans are
saved. The adjacent private `index.sqlite` retains the latest directory and file
metadata, owner IDs where observed, placement verification dates, and
unfinished work across scans. A compact cache in `history.sqlite` retains
the last successful shallow listings. `background.json` stores the opt-in.
Temporary history records support deduplication during publication and are
removed after it finishes. Progress and cancellation files are also private.

The private snapshot includes current lab job names, assigned devices and folder paths.
The cluster-wide check groups records on FRCE and returns only usernames,
partitions, resource totals, GPU model counts and queue counts.
It excludes raw queue responses, command lines, SSH keys and session tokens.
Compute history stores daily sums, GPU model totals and recent failure counts per account.
The planner makes a bounded seven-day accounting query including job steps.
It also requests missing earlier dates in one additional bounded query when
needed. A timeout reduces the next request size. A private
`latest-efficiency-<configuration ID>.json` cache keeps the normalized
planning report and daily totals separate from frequent live updates.
Closed dates outside the recent window are reused for matching account
identities. The planner retains wait-time frequencies, sample counts and efficiency
totals grouped by current account, partition and requested hardware.
For comparable GPU jobs it also groups CPU, GPU and memory requests and
grants, elapsed time and peak memory by node. These historical groups
exclude job IDs, directories and job names.
Raw accounting rows are discarded. Reopening the page reuses the saved series.
Manual refreshes and retries can request history once every five minutes.
Logs contain local startup and error information. An optional
`--cache /path/to/file.json` selects a separate snapshot file for testing.

## Configuration and troubleshooting

Use the Settings gear for personal changes. [config.json](../config.json) contains shared SSH aliases, BeeGFS client configuration, pool labels, partitions, refresh intervals, and thresholds. Saved personal settings take precedence over the template. A complete private configuration supplied with `--config` can skip the wizard. Use a separate `--cache` directory when testing an independent installation.

If a source fails, open **Collection details & freshness** for the command diagnostic, observation date and latest attempt. Check the VPN and your normal `ssh frce` / `ssh frce-xfer` access. If the local service is offline, rerun the launcher. Unknown or refused quota queries require a supported quota source; the dashboard does not infer a personal limit from shared free space.

Capacity warnings default to below 15% free, and critical below 5%, for pools and individual target space/inodes. These are dashboard thresholds, not asserted FRCE policy.

## Verification and development

```sh
python3 -m unittest discover -s tests -v
python3 -m compileall -q frce_dashboard
node --test tests/*.test.mjs
node tests/browser.mjs
```

See the [verification guide](verification.md) for browser requirements and
test data handling. The [source notes](research.md), [dashboard specification](../SPEC.md),
[folder inventory](../SPEC-pool1-folder-growth.md), and [incremental updates](../SPEC-incremental-folder-scans.md)
describe the implementation.
