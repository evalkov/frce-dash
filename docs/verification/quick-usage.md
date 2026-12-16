# Quick Pool 1 estimate

## Visible dashboard background updates

Checked on December 16, 2026 with build `ac68ae9ea9cc197a447d`. With a live
background batch underway, Chrome displayed the saved folder summary in
194 ms and fresh account readings in 1.60 seconds. The worker resumed the
existing queue and published two partial maps during collection. The bytes
matched to reported owners, bytes held by other owners and bytes awaiting
an owner check added up to the saved map exactly. The dashboard left the
difference from the account subtotal unassigned.

Chrome checks at widths from 320 to 1440 pixels used intercepted requests
to exercise the opt-in, visible and hidden tabs, resuming when due, and
stopping during a pending request. The service tests used a simulated
clock to verify the pause between batches and the daily interval after a
completed cycle. A slow local placement query confirmed that the probe
reported file checks before finishing the directory. All 206 Python tests
and 19 JavaScript tests passed.

## Account and folder sunbursts

Checked on December 16, 2026 with build `191f31a4da4d30d13f09`. Chrome
showed the saved folder summary in 217 ms and a fresh account reading in
3.14 seconds. The **By account** center matched the reported subtotal.
The **By folder** center matched the saved map, including after switching
views. The subtotal and the folder map use different scopes. The displayed
difference is calculated from their integer byte counts before rounding.

The browser checks covered a direct link, keyboard and pointer controls,
returning to a project, incomplete reports, unavailable quotas and offline
data at widths from 320 to 1440 pixels. The simulated scan request used an
intercepted API response. The separate live link check issued no scan request.
The unit suites passed with 168 Python tests and 16 JavaScript tests.

## Three-level scan and sunburst

Checked on December 16, 2026 with build `d3c44b252aa4c5f77480`. A manual
read-only check used the lab and CryoSPARC accounts. The first pass returned
after about 46 seconds. A bounded continuation checked additional level-three
folders. Both streams reached their time limits. Access and BeeGFS errors
also left gaps. The result was marked partial and weekly net changes were
left unknown. The saved deep queue remained paused with identical counters.

Replaying the observations locally reproduced the published tree. The map
and ranked table agreed down to the byte. Fresh and cached allocations
summed to the root total. The level-three API returned a folder summary and
no children. A fourth-level request returned HTTP 400.

All 168 Python tests and 12 JavaScript tests passed. Chrome displayed the
saved table in 189 ms and fresh account readings in 3.10 seconds. The
browser test exercised keyboard and pointer navigation through level three,
returning to the parent, and manual scan requests with intercepted responses.
Opening the page issued no scan request.

## Three-level view and manual scans

Checked on December 16, 2026 with build `f49b761b85de5fd89f8b`. Opening
the page in Chrome showed the saved level-three table in 208 ms and live
account readings in 3.12 s. In the live quota batch the bounded sample of
recent directory changes took 486 ms. Across ten local API calls per level,
median times were 1.37 ms, 1.35 ms and 3.76 ms for levels 1, 2 and 3.

The saved measurements at each level, plus files stored above that level,
reconciled to the same partial root total. No comparable weekly folder
snapshot existed. Tests separately verify growth, missing coverage, deleted
folders and the seven-to-eight-day comparison window.

All 146 Python tests, eight JavaScript tests and isolated browser checks
passed. A manual pause left the real work queue intact. Opening the page,
changing levels, refreshing, reloading and switching tabs triggered no deep
scan. The browser used simulated responses for the explicit start, resume,
timeout and pause controls. A separate service test verifies that requests
from an older dashboard's automatic timer cannot resume the scan.

## Initial release

Checked on December 15, 2026 with build `191d82e3071e20b7feb8`. The goal was
to show a useful reading within a minute even during a long inventory. The
initial inventory was still incomplete after more than 24 hours of elapsed
time over several batches. It had already required over 23 million placement
checks. A size cutoff would still require identifying the files in each folder.

| Check | Observed time |
| --- | ---: |
| Existing quota check before adding the two probes, one reading | 1.62 s |
| Combined quota and shallow project batch, isolated probe | 1.41 s |
| Live data from an empty cache alongside the other collectors | 2.24 s |
| Chrome with an empty cache and the detailed folder request held open | 3.07 s |
| Chrome on the running dashboard, cached overview | 0.26 s |
| Chrome on the running dashboard, updated account panel | 4.67 s |
| Local project lookup across ten reads, median / maximum | 0.46 ms / 46.90 ms |

These are individual observations on this Mac. Network and storage conditions
vary. The combined check uses the existing SSH batch. The project ranking
reads indexed directory rows in local history. A busy database gives up the
read after 250 ms and the page retries on the next visible poll.

The cold browser check used a temporary empty cache, live status collectors,
an empty folder history and a held folder response. Chrome displayed the
account subtotal and recent directory names while the folder request was
still pending. No inventory was started by that check. The live browser run
used the existing inventory. Both checks reported five of nine accounts.

The December 10 owner and service readings were imported once from a local
assessment after checking the command result, account names and numeric IDs.
The original timestamp was retained. Neither the raw assessment nor the
private history is included in the repository. A fresh installation builds
its own history.

## Regression checks

Run the [verification commands](../../README.md#verification-and-development)
against the local service. The 135 Python tests and eight JavaScript tests
passed. The browser suite checks the one-minute budget, partial accounts,
unavailable baselines, signed project changes, safe rendering of folder names,
drill-down, offline labels, hidden tabs and responsive layouts from 320 to
1440 pixels. The Python tests cover omitted accounts, duplicate identities,
changes in membership, stale checks, locked history, missing coverage and
unfinished scans.
