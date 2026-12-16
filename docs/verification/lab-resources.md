# Lab compute and storage checks

Verified on 16 December 2026 with read-only FRCE queries and a local
browser. This document omits real account identifiers, folder paths,
screenshots and usage amounts.

## Live reconciliation

- Compared the configured group's roster on the compute and transfer
  hosts. The owner and service account each appeared once. Former logins
  were matched to existing lab directory ownership and Slurm associations
  before inclusion in the private local roster.
- Checked that live queues covered each current account once, including
  empty queues. The lab totals for running and pending jobs, allocated
  CPUs and allocated GPUs matched the sums across those queues.
- Combined the personal report with the other accounts for all 92 Eastern
  dates from September 16 through December 16. The displayed hours agreed
  with the sum of daily allocation seconds divided by 3,600. Daily GPU
  model seconds summed to GPU seconds for every account. Service jobs
  without a lab working directory or output or error path were excluded.
- Checked two former accounts with no remaining directory service entry.
  A bounded Slurm query for their verified accounts completed with no
  matching rows. The dashboard displayed **No records**. Both had Pool 2
  quota readings, and selecting either opened Pool 2. Neither had a
  reported Pool 1 reading.
- Checked every reported quota row against the roster by name and UID.
  Each pool's byte subtotal matched the latest daily and hourly lab
  measurements. Each individual reading matched its own time series.
  Pool 1 also agreed with the account view used by the sunburst.
- Checked the table, history charts and account filters in Chrome, including
  keyboard selection, dark mode and 1440, 1024, 768 and 320 pixel viewports.
  Refresh and account selection require no additional folder scan.

## Regression checks

Run the offline suites from the project root.

```sh
python3 -B -m unittest discover -s tests -q
node --test tests/*.test.mjs
```

The Python tests cover query boundaries, identity checks, independent
queue failures, history cooldown across restarts, filtering before
caching, and daily and hourly storage. Changing the private roster
invalidates service reuse and the last status snapshot. The database of
ownership readings remains available by identity. A failed legacy import
leaves new live measurements intact and retries on a later check.

The JavaScript tests cover totals, date boundaries, empty reports versus
unavailable reports, byte counts beyond integer precision in JavaScript
numbers, and conflicting UIDs. The browser suite in `tests/browser.mjs`
uses a local service and synthetic fixtures for range controls, account
selection, automatic pool choice and restoring the full lab view. Run
it from a private temporary directory with `FRCE_TEST_URL` pointing at the
local service. The browser captures may contain sensitive live data.

## Coverage limits

FRCE provides the current group and the accessible Slurm window. The
dashboard has no complete timeline of lab appointments. It uses account
membership and, for service or former jobs, verified lab paths. Only
reported BeeGFS UIDs contribute to pool totals. Lab storage changes
compare samples with the same set of reported identities in each pool.
A blank interval has no measurement. Earlier snapshots can extend an
individual's history beyond the first comparable lab total. Network
share readings describe filesystem usage and cannot identify individual
contributions.
