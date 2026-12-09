# Verification record

Verified on 9 December 2026 on the user's Mac, using its existing SSH access. Readings in the artifacts are timestamped samples; the live dashboard continues to update.

## Automated checks

[Recorded test results](verification/test-results.json) identify the verified code ref and application build.

- **60 Python tests:** Slurm/GRES/TRES arithmetic, maintenance and resource exclusion, missing/inconsistent counters, allocated multi-GPU jobs, ACL/QoS context, BeeGFS tables and quota CSV, target coverage, mirroring, finite/unlimited/unknown limits, large integers, filesystem scope and permissions, timeouts, cached component restoration, source date preservation, HTTP origin/token restrictions, concurrent refresh coalescing, launcher reuse and idle shutdown.
- **5 JavaScript tests:** exact-byte formatting, unknown resource aggregation, quota messages, freshness-sensitive health, and raw versus usable capacity labels.
- Python compilation and JavaScript syntax checks pass.
- An isolated mutation changed maintenance classification from OR to AND. The maintenance test failed as intended; production files were never mutated. See [mutation evidence](verification/mutation-check.txt).

## Live comparison

[The recorded comparison](verification/live-comparison.json) independently recomputed selected Slurm totals from raw JSON/TRES, summed Pool 1 target capacities with decimal arithmetic, compared personal UID quota CSV bytes, and compared all five statfs byte counters. All matched the normalized dashboard values in the same collection window.

The 20:43 UTC comparison observed 110 unique selected nodes, 5,724 configured logical CPUs and 244 GPUs. Pool 1 had 39 reporting/expected targets. All five source groups succeeded in approximately 0.5–2.6 seconds, including time spent waiting for the shared SSH concurrency limit. These are verification readings, not hardcoded dashboard values.

Available source versions were Slurm 24.11.1 and BeeGFS 7.4.7. The current personal and lab Pool 1 byte quotas reported `unlimited`; NFS personal quota reporting was unavailable and transfer-local quota reporting was unsupported. The UI preserves those distinct meanings.

## Browser verification

The Chrome DevTools connector was not installed in this session. Verification used Chrome's local DevTools Protocol directly, through Node's built-in WebSocket, in a separate temporary profile. No daily-browser cookies, tabs or credentials were used.

[Machine-readable results](verification/browser-results.json) record the measured run. Checks include:

- 1440, 1024, 768 and 320 px widths with no page-level horizontal overflow; wide diagnostic tables scroll within named regions.
- Light/dark appearance, readable numeric alignment, accessible names for interactive controls, and WCAG AA contrast for the text/status palette.
- Native keyboard operation for the GPU selector, Refresh and Auto-refresh; disclosure/filter state, focus and scroll survive data updates.
- Cached overview rendering below the one-second target; the final measured run rendered in 179 ms.
- Unavailable policy, offline targets, management failure, missing pool inventory, raw capacity, finite/exceeded quotas, missing data, local-service failure and recovery.
- HTML-like remote reasons remain literal text and execute no code.
- Relative observation ages continue advancing while remote refresh is paused.
- Hidden tabs issue no polling or refresh requests across a full refresh timer interval; returning to a visible tab checks due sources.
- No browser console errors during normal use. Only deliberately injected connection failures produce the expected network error messages in the offline fixture.

Representative screenshots:

- [Desktop overview](verification/dashboard-desktop.png)
- [Full dashboard](verification/dashboard-full.png)
- [Narrow viewport](verification/dashboard-mobile.png)
- [Dark appearance](verification/dashboard-dark.png)
- [Partial failure fixture](verification/dashboard-failure.png)
- [No-data fixture](verification/dashboard-no-data.png)

Failure screenshots are clearly labeled “Browser test fixture” in the page header and are not live cluster incidents.

## Review and corrections

A second model reviewed committed refs `dfce265` and `152f1b4` in isolated checkouts using the code-review skill. Confirmed findings were addressed: inconsistent typed GPU allocations, unknown CPU memory/effective capacity, missing policy qualifications, raw-capacity labels, missing inventory denominators, queued collection deadlines, bounded local-service identity probes, and restart cache behavior. A final regression test ensures retained policy values cannot acquire newer command-success dates when a partial refresh cannot replace the displayed policy snapshot.

Chrome's macOS native select required CDP type-ahead for its keyboard test; arrow-event simulation was independently reproduced as ineffective on a plain native select. This was a test-driver issue. The actual selector's input/change behavior passed.

## Practical limits

This dashboard measures allocation and observed capacity/state. It does not measure hardware CPU/GPU activity, guarantee a job start, reserve shared free space, establish every account/group/global policy, or perform filesystem integrity/performance tests. NFS quota records remain unavailable through the tested commands. Permission results describe the displayed paths, not every descendant.

No jobs, files, quotas, permissions or services were changed on FRCE. No directory-size walks, dataset inventories, synthetic writes, per-compute-node telemetry sessions or cluster-side installations were used.
