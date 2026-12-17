# Checking the dashboard

Run the following commands from the repository root with Python 3.11 or
newer and Node.js 22 or newer.

```sh
python3 -m unittest discover -s tests -q
python3 -m compileall -q frce_dashboard
node --test tests/*.test.mjs
node tests/browser.mjs
```

The tests use fictitious accounts and temporary profiles. The browser
suite needs Chrome or Chromium. Set `FRCE_CHROME_BINARY` if it is installed
in a nonstandard location. Screenshots and reports stay in a temporary
directory outside the repository.

## First launch and privacy

- With the distributed configuration and an empty cache, the page should
  open setup. The server must not open a folder inventory or collect
  dashboard readings before setup completes.
- Verify that mismatched logins and unverified groups cannot be saved.
  A user with no groups should be able to continue with just home and
  scratch. A user with several groups should still start in personal mode.
- Add a group, then a folder and an optional service account. Reopen the
  profile. Verify that another login with the same group starts with no
  inherited shares, service account, project folder or former members.
- Saving settings should leave `config.json` unchanged. Verify that each
  account sees its own cache and that display changes preserve its history.

## Compute and jobs

Use synthetic jobs with known allocations to reconcile the overview, queue
and history. Include pending arrays, job steps, multi-GPU jobs, overlapping
partitions, drained nodes, stale readings, missing days and a daylight
saving transition. Count only allocated time for GPU-hours. The dashboard
cannot infer GPU utilization from an allocation.

For service jobs, test output, error and working paths at the root, inside
a child folder, and under a sibling with a similar name. Only evidence
inside the configured folder should count. Former members contribute to
storage alone. The cluster view remains independent of the selected group.

For efficiency, match CPU time to the same allocation and memory peaks to
a comparable batch step. Check sample coverage with missing counters,
failed attempts and uneven job sizes. For job fit, check the requested
CPU, memory and GPU combination on a single node and verify policy limits.

## Storage and folders

- Compare exact byte counts using fixtures that include zero, a missing
  owner, a changed UID and values larger than JavaScript's safe integers.
  A missing reading should leave a gap. A changed roster should interrupt
  a comparison that requires the same accounts on both dates.
- Check shared free space independently of personal usage. Exercise
  inaccessible paths, duplicate exports, incomplete target counts,
  mirroring, quota diagnostics and an unavailable transfer host.
- Without a folder, verify that only the account view is available and no
  directory probe runs. With a folder, test nested projects under arbitrary
  names, skipped symlinks, hard links, sparse files and mixed placement.
- Compare a synthetic full inventory and an incremental update. Include
  in-place changes, renames, deletions, changed pool membership and access
  failures. Check that a failed update preserves the previous observation.
  A missing weekly baseline should leave growth unknown.
- Pause and resume a scan. Check that completed work survives a restart,
  tabs cannot duplicate a scan, and background updates require opt-in.

### Progressive folder map

Run `PYTHONPATH=. python3 tests/test_level_rotation.py` to compare traversal
orders. The fixture has eight branches, 24 projects per branch and three
runs per project. All files live at level three. One run holds an extra
GiB. Both orders use the same placement checks and batch limits, with the
clock fixed to isolate the effect of ordering.

| Observation | Level order | Rotation, median of 100 seeds |
| --- | ---: | ---: |
| Folders opened by the first batch with bytes | 256 | 64 |
| Folders opened when the final leader stays first | 768 | 64 |
| Final top three branches seen by folder 128 | 0 | 3 |
| Placement batches | 10 | 10 |
| Final bytes | 4,471,128,064 | 4,471,128,064 |

Every run checks each folder once and compares every file against the
fixture. The counts describe this tree. Elapsed time also depends on file
placement, directory size and host load. A single late file can change
the ranking.

The preview tests hold the final listing open and check cancellation,
inaccessible folders, hard links, saved dates and both access accounts.
The Chrome suite checks the three rings, focus and color after reordering,
pending rows, narrow screens and the separation from saved totals.

### Recent folders

The same replay marks a job in the largest project as active. **Scan recent**
checks that project and its three runs in one placement batch. It finds
1,174,405,120 bytes after four listings. The expected size covers those
three runs alone. A different active job can lead to a different project.

`tests/test_recent_scan.py` checks both fresh and saved maps, routes
projects by access account, and exercises old parent dates, oversized
folders, mixed storage pools, cancellation and changed pool membership.
The Chrome test starts and stops a simulated recent scan, opens a result
and checks that the saved subtotal agrees with the sunburst.

## Alerts and reports

Check quiet hours across midnight, alert deduplication across tabs, stale
readings, and simultaneous failures. Compare the selected month's totals
with the daily series for the same Eastern dates. Test CSV quoting and
formula-like labels. The printed summary should describe coverage and
leave missing data blank.

## Sharing a result

Keep real snapshots, logs, reports, screenshots and profile files private.
They may contain names, identifiers, paths or measurements. Reproduce a
problem with made-up values in a test fixture before sharing it.
