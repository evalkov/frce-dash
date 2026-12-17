# FRCE dashboard guide

Start with the [installation and settings instructions](../README.md).
For help with a specific task, jump to [utilization history](#utilization-history),
[resource planning](#resource-planner),
[storage history](#storage-history) or [troubleshooting](#configuration-and-troubleshooting).

Double-click **[Open FRCE Dashboard.command](../Open%20FRCE%20Dashboard.command)** to start the local service and open the dashboard in your browser. Use the launcher again after a long break, or [open from a bookmark](#open-from-a-bookmark).

The top bar stays in view as you scroll. Its account selector follows you
through **Jobs** and **Utilization**. The bell opens alerts, and **Export**
opens the monthly report.

Choose **Accounts** to open **Usage by account**. Switch between **Lab**
(**My account** on a personal profile) and **Cluster**. Each view keeps its
filters when you switch. In **Settings → Dashboard**, you can move the
panel or hide either view.

- In **Lab**, select a name to filter jobs, **Utilization history**, and the
  BeeGFS storage chart together. Choose **Whole lab** to reset. The bars
  above the table show the selected accounts’ share of allocated GPUs,
  allocated CPUs and running jobs across all partitions. Each share uses
  a single cluster reading and excludes pending requests.
- The table, utilization panel and storage chart have independent date
  ranges. The hours bars compare each account with the highest value in
  that column. On a phone, switch among **Live jobs**, **Hours** and
  **Storage**. Expand **Coverage & check times** for source details.
- In **Cluster**, search the live queue or choose **Lab accounts** from
  **All users** to find your group. The totals still cover everyone in
  the selected partitions.

Blue fills show allocated compute or used storage. The gray remainder
can include blocked, reserved or unmeasured capacity. Use the **Free**
counts and available space figures to see what you can use.

## Open from a bookmark

After setup, go to **Settings → Monitoring → Enable bookmark** and save
`http://127.0.0.1:8765/` in your browser. This changes only the current Mac
login. You can close Settings without saving other edits.

macOS reserves that address for you while you’re signed in. Opening a bookmark
starts the local server when needed. Hidden tabs can reconnect after it exits.
You still need the NIH network or VPN for fresh FRCE readings. The bookmark
leaves [background sampling](#resource-planner) and daily scratch checks alone.

The option is available on the standard Mac installation using port 8765.
Keep the dashboard folder in place. To move it, first choose **Disable bookmark**.
That removes the login item right away. Close all dashboard tabs and allow the
usual 15 minutes for the active service to release the port, or sign out.
Open the launcher from the new location and enable the bookmark again.

The per-user login item lives at
`~/Library/LaunchAgents/local.frce-dashboard.bookmark.plist`. On the first
idle shutdown the running dashboard hands its local address to macOS.
On later logins macOS loads the item automatically. If access fails, reopen
**Open FRCE Dashboard.command** and check the dashboard folder and macOS
Login Items.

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

Open **Settings** with the gear in the top bar. Use **Profile & lab →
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
| Monitoring | Enable bookmark access, set refresh intervals and adjust low-space thresholds. Manage the optional Mac scratch schedule or open alerts and background sampling. |

**Save changes** reloads the dashboard. The daily scratch control applies
separately and can start a due measurement. A Pool 1 job stays with the
profile that submitted it. Changes to display or
refresh frequency preserve existing storage and availability history.

Settings are stored outside the checkout in a private file under
`~/Library/Application Support/FRCE Dashboard/` on macOS, keyed to the
configuration file. The active profile and saved preferences are local to
that installation. Different account and lab scopes use separate caches.
The dashboard only uses the SSH aliases from the trusted configuration.
It never collects SSH passwords or private keys.

## FRCE hardware and quotas

**Planner → Availability & fit** shows memory per GPU from the
[FRCE hardware guide](https://ncifrederick.cancer.gov/staff/FRCE/Documentation/SystemInformation/FRCEHardwareCapabilities).
Expand **FRCE hardware** to compare the published inventory with all GPU
nodes visible to Slurm. The comparison includes occupied and maintenance
nodes, even when the availability table is filtered. A difference in counts
alone cannot establish why a device is absent. Job fit uses Slurm's
configured host memory and allocations.

**Single-node fit** reads the Slurm QoS assigned to the selected
partition. Expand **Slurm limits & partition access** for the per-user
limits behind each ceiling. For a model-specific request, the smaller of
the combined and model caps applies. For example, a combined cap of 22
and an L40S cap of 26 give a ceiling of 22, assuming no GPUs are already in
use. The dashboard does not subtract current allocations from this figure.
Other account and job rules may apply. Missing or stale policies leave the
current limit unverified. Published GPU limits never fill in missing data.

**Storage → Locations** places the
[FRCE storage guide](https://ncifrederick.cancer.gov/staff/FRCE/Documentation/SystemInformation/StorageFRCE)
beside measured directory, export and disk capacities. Home
capacity is reported in GiB separately from the guide's GB units.
BeeGFS limits come from user and group records for each pool.

The hardware and storage references were reviewed on December 16, 2026.
The dashboard bundles them locally in `web/availability.js` and
`web/storage.js`. It updates the comparisons on refresh without fetching
the website or running additional cluster commands.

### Daily personal scratch estimate

In **Storage → Locations → Shared scratch**, the **Used** and **Available**
columns cover the entire export. The personal estimate uses the allocated blocks owned by
your UID under `/scratch/cluster_scratch/<account>`. The dashboard subtracts
that number from FRCE's published 5 TB default, using decimal TB for this
estimate. A quota returned by the server takes priority.

Choose **Measurement details** under the estimate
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

## Utilization history

Choose **Utilization** and pick an account and date range. Both charts
use Eastern time. **7 days** and **30 days** show daily values. For
**3 months**, allocations are grouped by week starting on Monday.
The first and last weeks can be partial.

Point, tap, or use the arrow keys on either chart to follow the same
date in both. Selecting a week highlights those days on the efficiency
chart and shows the last day's reading. For a closer look, choose any
day on that line. In **Settings → Dashboard** you can hide either chart
or move the panel as a unit.

Expand **Job failures** to see failed attempts by cause and current account
in the 24 hours or seven days ending at each hourly accounting check.
The failure period is independent of the chart range. Only CryoSPARC
jobs with lab folder evidence qualify. Attempts are deduplicated by
Slurm database index. Steps, cancellations and requeues are excluded.
A missing or incomplete report is flagged separately.

<a id="compute-history"></a>

### Allocated hours

Four GPUs and 12 CPUs assigned for two hours contribute eight GPU-hours
and 24 CPU-hours. GPU utilization statistics are unavailable. Choose
**By GPU model** to color the bars by model, or expand **Daily allocations
by GPU model** for the exact figures.

The [Slurm accounting query](https://slurm.schedmd.com/sacct.html)
counts time on each date a job ran, including time held by failed or
cancelled jobs. Requeued attempts count separately. Job steps and pending
time are excluded. Zero means Slurm recorded no allocation time for the
account on that date. See the [verification guide](verification.md#compute-and-jobs)
for details.

<a id="lab-efficiency"></a>

### Job efficiency

The daily trend starts with **All workloads**. Filter by requested GPU
count or choose **CPU only**. This changes the efficiency metrics, account
comparison, and request review. The allocation bars still cover all jobs.

Each attempt counts on the day it ended. For example, if a job runs
across midnight and succeeds, its full runtime contributes to efficiency
on the second day. The archive covers up to 90 days, so it can be shorter
than three calendar months. Gaps indicate missing or ineligible readings.
The planner uses a rolling 168 hours for its separate seven-day view.

Expand **Compare accounts** to see the whole lab for the same workload
and dates. Select a name to focus both charts. The short marks on the CPU
and RAM bars show weighted lab averages. Shared CryoSPARC jobs require
lab directory evidence. Former members remain storage-only.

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

Choose **Planner** or click the CPU or GPU count in the overview. In
**Availability & fit**, choose a model under **GPUs by model** to check a
GPU job. Choose a partition under **CPUs by partition** to check a CPU-only
job. The two modes remember separate requests.

**Single-node fit** checks whether the requested CPUs, scheduler RAM and
any GPUs of one model are available together on a node in the chosen
partition. Adjust the request to see the matching nodes. Filtering the
availability tables leaves your request alone. A match cannot guarantee
a start time, GPU memory, software compatibility or service-account access.

In **Jobs**, expand a pending single-node job and choose **Check fit** to
preview its request. Edits affect the preview only. **My saved request**
restores your manual settings. The shortcut needs a single partition,
known CPU and memory requests, and either no GPUs or one GPU type.
For another user's job, only hardware is checked. Their Slurm limits
may differ from yours.

In **Settings → Dashboard**, move the planner as one section or hide
**CPU & GPU availability** or **Job fit & tools** independently.
The other planner views keep their own filters.

- **Queue waits** shows current lab requests and their reasons for waiting.
  Choose **Compare waits** on any pending job to select its partition,
  requested GPU type and count across the whole lab. Use the account
  filter to narrow the results. **Reset** restores the whole queue.
  The history compares median and 90th-percentile waits for jobs that
  started in the last seven days. Choose **Eligibility** for the delay
  after Slurm recorded eligibility, or **Submission** to include earlier
  holds and dependencies. Counts show how many starts had valid dates.
  The longest waits still in progress are absent from these statistics.
- **Request sizing** compares GPU requests with the capacity of the nodes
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

### Reviewing GPU requests

**Request sizing** compares CPU, RAM and GPU shares on single-node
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

## Local alerts

Select the **bell** in the top bar to watch for a GPU request that fits one node, a
shared BeeGFS pool reaching a chosen percentage used, or new lab job
failures. Check the rules you want and choose **Save rules**. All start
off. Set optional quiet hours in Eastern time, including overnight.
**Turn all off** stops every rule immediately.

Checks run while this dashboard is visible and use the ordinary source
refreshes. The bell shows how many alerts are in the inbox. The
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

## Monthly reports

Choose **Export** in the top bar to see totals for the selected Eastern calendar
month, regardless of the account filter elsewhere on the dashboard.
**Download CSV** includes exact allocation seconds, decimal hours,
failures by cause, storage changes in bytes and coverage for each
account and source. **Print summary** opens a report-only print view
that you can save as PDF. Both exports include account labels and
exclude live job details and paths.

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

## Sampling and storage estimates

**Storage → Overview → Growth forecast** estimates how long shared BeeGFS pools and network
shares would take to reach the configured critical threshold, initially
95% used. The calculation divides the space remaining to that threshold
by net growth per day over the last seven Eastern calendar days. It uses
the actual time between readings, requires three measured dates spanning
at least 48 hours and excludes stale or incomplete data. These figures
include all users. A lab account's quota and growth are separate.

Forecast history starts fresh when a network share changes identity or
capacity or a pool changes target membership or node placement. BeeGFS
reports rounded sizes. The forecast tolerates changes of at most 1 GiB
and 0.01% per target relative to its first measurement. It suppresses
forecasts for net changes within 0.2 GiB per target. Older usage-only
measurements lack the inventory evidence needed to establish comparable
capacity. Network estimates exclude reserved blocks.

In **Planner → GPU patterns**, **Sample while the page is closed** starts off. Enabling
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
review them in **Storage → By account → Former members**. The dashboard omits
ambiguous identities.

## Cluster usage by user

Open **Accounts → Cluster**. The view starts on **All partitions**.
Choose one partition or
**norm + gpu** to focus on the default compute partitions. These
controls work independently of lab selection and the availability panel.

- The first three figures summarize GPUs and logical CPUs allocated to
  running jobs and the running job count. The smaller figures show pending
  demand. Slurm may combine pending array tasks in one queue record.
- The user table combines each username's jobs across the selected
  partitions. Sort by CPU or GPU count, look up a login, or filter by GPU
  model. The filters affect only the table. Select a username to highlight
  its allocations across the bars. Select it again to release the highlight.
  On a phone, switch among **Allocations**, **Jobs** and **Requests**.
- **Node capacity** shows CPU and GPU allocations and the available and
  blocked resources on the underlying nodes. Hover over an allocation or
  focus a username to highlight its share. The dashboard separates generic GPU counts from the
  breakdown by model so a job requesting four GPUs contributes four devices.
- Expand **All partitions** for node states, memory, CPU and GPU capacity
  and queue counts side by side. Nodes can serve multiple partitions.
  A selected partition's nodes can be busy with jobs from other queues.
  The combined totals count each node and job once. The memory estimate
  subtracts OS-reported free memory from Slurm's configured capacity.

The cluster queue and the share bars include all work under each visible
login. The lab table and job list only include CryoSPARC jobs with a
verified lab folder. Their readings can also come from a different time.

## Jobs and compute availability

**My jobs** covers the configured personal account across all partitions.
**Lab CryoSPARC** shows jobs from the configured service account with
a Slurm output, error log or working directory inside your BeeGFS folder.
Service jobs without a lab path are omitted and counted separately. Other
members with jobs appear below these lists. Each queue check and the node
inventory retain their own observation times.

- Choose an account, then **All jobs**, **Active** or **Pending**. Counts
  follow your selection and disappear if a queue is unavailable. Slurm
  can group several array tasks into one row. Select an account heading
  to collapse its jobs.
- **Elapsed** shows time since a running job started or a pending job was
  submitted, as of the last queue check. Account totals include only
  allocated resources. GPU numbers are local to each node.
- Select a job or press **Enter** on its row to see the partition and
  full folder path. Pending jobs also show the resource request, why the
  job is waiting and when it became eligible, if known. **Check fit**
  previews matching nodes when the request is available. **Compare waits**
  opens similar requests in the planner.
- The copy button copies the full path, even when the row shows only the
  folder name. Personal jobs use the Slurm working directory. For
  CryoSPARC, the dashboard uses the output folder, then the error log
  folder, then the working directory. Expand the row to see a separate
  launch directory. All paths come from Slurm.

**Planner → Availability & fit** starts with the `norm` and `gpu` partitions
unless you change them in **Settings → Defaults**.
The overview counts each node once even when partition rows overlap.
For each GPU model, **Max on one node** shows the largest number of free
devices on a single node and one node with that capacity. The model selector
filters the GPU rows and **Node inventory**. Expand the inventory to see
free GPUs, CPUs and scheduler memory together, sorted by free GPUs and then
CPUs. Partition and model choices leave the job lists unchanged.
See the [Slurm and browser checks](verification.md#compute-and-jobs).

## Storage history

In **Storage → By account**, choose a BeeGFS pool and an owner to see
their usage over time. Select a name in the Pool 1 table to open that
account’s chart. This leaves the account in the top bar unchanged.

In **Storage → Locations**, select a location to copy its path, check its
quota or expand **Mount & permissions**. **Used** and **Available** show
the latest capacity check. The transfer host's local disk has a capacity
reading only.

In both views, **Net change** shows how much used space grew or shrank
between the first and last readings in the selected range.

The panel moves as one section in **Settings → Dashboard**. You can hide
**Locations & access** or **Usage history** independently.

The default **7 days** view, **30 days** and **3 months** show the last
reading each day. If just one day has readings, the chart shows that day
by hour when the hourly records cover it fully. **24 hours** shows the
current hour and the preceding 23 hours. Times are Eastern. The current
hour and current day are partial.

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

## BeeGFS storage

Choose **Storage → Overview** for a quick check. Each ring shows
the percentage free in one shared pool, with the amount of free space
beside it. A raw reading means usable space is uncertain.
Open **Target map** to inspect individual targets with the arrow keys.
Space and inode alerts stay visible when the map is closed.

**All quotas** shows your byte and chunk limits alongside any configured
group and service accounts. Shared capacity and your quota are separate.
Use **Settings → Dashboard** to move the overview or hide individual parts.

## Pool 1 accounts and folders

Open **Storage → By account** for Pool 1 ownership, or **Folders** for
the saved map. Add a BeeGFS folder in **Profile & lab** to enable the map.

**Lab accounts** shows the Pool 1 space owned by the lab accounts BeeGFS
reported, including CryoSPARC when available. It checks the configured owner's
account, the service account and the lab group's listed members together.
Former accounts are checked separately by UID. The count beside the
subtotal shows how many accounts reported. The colored bar splits that
subtotal by owner, largest first. Hover over a segment to find the matching
account. Choose **Show all** to see accounts beyond the first six. Missing
readings are unknown. If the member check fails, a separate reading can
still show the owner and service account.

This is an ownership estimate across the pool. It can include files outside
the lab folder and miss files owned by others. The lab group quota overlaps
individual accounts and stays separate. Only accounts with the same username
and UID on both dates contribute to the net change. A dash means there is no
comparable reading. The comparison favors a week-old reading, then a shorter
span of at least one hour. The date shown is the actual baseline.

Open **How accounts and folders compare** to see how the account subtotal
differs from the saved Pool 1 map. The comparison always uses the entire
configured folder, even when you explore a subfolder. These totals overlap.

## Pool 1 sunburst

1. Add your folder under `/mnt/beegfs/` in **Profile & lab**.
2. Open **Folders → Pool 1**. Choose **Build Pool 1 map** the first time
   or **Update Pool 1** for a newer reading.
3. Confirm **Start Pool 1 scan**. The dashboard shows the Slurm job number
   and files checked. You can close the dashboard and reopen it later.
   While the page is visible, it checks that job about once a minute and
   loads the finished report. Your last map stays available during the scan.

Each request submits one CPU job on `norm` with up to 16 workers and a
24-hour allocation. It checks BeeGFS metadata without reading file contents
or changing your files. Reports go to your FRCE scratch directory. Opening
the page, switching pools and pressing **Refresh** never submit a job.

The sunburst shows allocated space for regular files whose storage targets
all belong to Pool 1. It skips symlinks and files with no allocated space.
Only folders leading to verified files appear in this map. A missing
reading does not establish zero usage.

Open the **amber warning** below the folder path to see what the scan
skipped. Start at the root for the full list, or select a folder to
narrow it down. Permission denials are listed separately from files
whose Pool 1 placement was uncertain. Search by path, copy a single
entry or choose **Download paths** to save every match across all pages.
The list comes from the saved scan. For older maps that only have counts,
re-import the original report using the job ID in **Scan details**.

**All pools** and **Pool 1** use separate snapshots. Switch between them
to compare the selected folder by space or file count. Each button shows
the value for that folder. A dash means the other snapshot lacks a reading.
Switching then opens the nearest recorded parent. Check the dates before
comparing, especially if files were moved or changed during a scan.

At the top level, the center of the sunburst shows the share held by the
largest folders. Select a folder to see its share of its parent. Select
the center to go back up.

### From Terminal

Run the first command from the dashboard folder to submit the job. If you
prefer to import it yourself, use the second command after it finishes.

```sh
python3 -m frce_dashboard scan-pool1
python3 -m frce_dashboard import-scan --pool 1 --job-id JOB_ID
```

Replace `JOB_ID` with the number printed by the first command. The importer
reads `pool1_results_JOB_ID/` under
`/scratch/cluster_scratch/$USER/beegfs_scan/`. It checks the job, folder,
target information and totals before replacing the local Pool 1 map.

If a finished report is waiting for import, the dashboard keeps its job ID.
Retry the import first. If the report is gone from scratch, use
`python3 -m frce_dashboard scan-pool1 --replace-ready JOB_ID` to start over.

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

Open **Folders → All pools**. Choose **Space** or **File count**.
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
coverage gaps. Hard links are counted once per link. This report combines
all storage pools. Use the separate Pool 1 scan for file placement.

The date in the header is the scan time on FRCE. Refreshing the dashboard
does not start a scan. Import a newer job to replace the map.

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
| Cluster queue, account shares, lab job queues and node availability | 60 seconds |
| Personal and lab CPU and GPU history | 1 hour |
| Seven-day queue waits and up to 90 days of allocation efficiency | 1 hour |
| BeeGFS targets and health | 120 seconds |
| Filesystem locations | 120 seconds |
| BeeGFS ownership quotas | 300 seconds |
| Saved folder maps | Local, replaced after import |
| A requested Pool 1 Slurm job | About once a minute until it finishes |
| Partition/access/QoS metadata | 600 seconds |

Opening the page or pressing Refresh requests the status sources, with a 15-second minimum between repeat queries. Tabs share collection work. Unchecking Auto-refresh pauses routine remote checks. Local status and any requested Pool 1 job still update. Hidden tabs stop polling and refresh requests; returning to an active tab checks due sources if Auto-refresh is enabled.

Failed checks retain prior valid values and their original dates, including after a service restart. Partial results and unknown values stay visible. Otherwise successful data becomes stale after two cadence intervals. Each collection group has a 28-second budget with bounded process cleanup; only two SSH batches run concurrently.

With planner sampling off, closing all dashboard tabs stops new page requests.
A submitted Pool 1 job continues on FRCE. The local service normally exits
after 15 minutes without page activity. A bookmark can start it again. Optional planner sampling suspends
that idle timeout. The separate personal scratch schedule continues until
removed.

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

The all-pools and Pool 1 maps use separate private SQLite indexes for each
profile and BeeGFS root. A small local file remembers a pending Pool 1 job
until its report is imported. Older folder scan history stays in the
`folders-<scope>/` directory. Its measurements are kept separate from the
Slurm snapshots.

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
