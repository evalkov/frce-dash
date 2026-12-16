# Resource planner verification

16 December 2026 · [Roadmap](../../tasks/plan.md#resource-planning-roadmap) · [User guide](../../README.md#resource-planner)

Build `0796b5001d1d9c15c702` passed 299 Python tests, 69 JavaScript tests and the Chrome
suite. The final run showed the cached overview in 187 ms, the saved folder
summary in 198 ms and fresh Pool 1 account usage in 3.15 seconds. Timings
describe one run on the dashboard Mac.

## Live comparisons

- The default job fit list matched a separate count and comparison of the
  node names in the same successfully collected Slurm inventory. The
  comparison required one candidate GPU, eight candidate CPUs and 64 GiB
  of scheduler RAM together on an eligible GPU-partition node.
- The most recent availability record matched the sum of node candidates
  across five GPU models. Two observed intervals in one weekday/hour
  appeared as one cell with two samples. Historical allocation hours
  supplied no synthetic availability data.
- Both failure windows reconciled to the per-account counts in the
  personal and lab accounting responses for nine current accounts.
  The page displayed the number of accounts checked.
- Three BeeGFS pool histories and four network share histories recorded
  observations. The planner withheld forecasts with just one day of data.
  Pool 2 showed a 0.1 GiB target capacity variation between live checks.
  The revised comparison retained successive readings while tests confirmed
  that material capacity changes and changed target identities reset history.
- New planner sampling remained off on the live service. Tests exercised
  scheduling, authorization, partial failures and restart with a controlled
  clock and intercepted resource probes. They confirmed that only the node,
  pool, storage target and mirror queries are eligible. The independent
  folder updater retained its existing setting.

## Reproduction

Run the offline suites from the project root.

```sh
python3 -B -m unittest discover -s tests -q
node --test tests/*.test.mjs
git diff --check
```

The browser suite uses the local dashboard for opening and connectivity
checks. It uses intercepted fixtures for changes to the sampling switch,
failure counts, missing observations, growth, outage and recovery. Run it
from an empty private directory to keep live screenshots out of Git.

```sh
project="$PWD"
url="$(./'Open FRCE Dashboard.command' --no-open)"
scratch="$(mktemp -d)"
(cd "$scratch" && FRCE_TEST_URL="$url" node "$project/tests/browser.mjs")
```

Chrome exercised 320, 768, 1024 and 1440 pixel widths. The planner checks
cover keyboard heatmap navigation, model and preset persistence, an observed
zero beside missing intervals, a synthetic rising pool, stale inventory,
current-member failures and independent sampling settings. Separate visual
checks covered light and dark appearances. Real multi-day forecast accuracy
and unattended overnight coverage require observations after deployment.
