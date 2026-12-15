# Automatic folder continuation

Approved and verified 15 December 2026. Build `b538f777330d84e63bc5` was tested
at `http://127.0.0.1:8767` while the existing production scan kept running.

An unfinished indexed scan now exposes `scan.resume_at` after a timed-out batch.
The next batch becomes eligible one minute after the previous batch finishes.
The backend enforces this delay and its existing exclusive scan lock; the
visible page requests continuation with the ordinary authenticated scan API.
Both automatic controls must remain enabled. Visibility and checkbox state
are checked again after obtaining the session token, before sending the request.

Completed scans return to daily scheduling. Cancellation stops continuation,
including cancellation received as the batch reaches its deadline, during
partial-result publication, or after the batch has paused. A matching persisted
cancel marker also prevents continuation across service restarts. Failed or
interrupted scans and completed observations with coverage gaps do not enter
the continuation loop. The next daily update or a manual request can retry.
The initial index and full verification still retain their durable work queues.

Verification:

- 110 Python tests passed; compileall passed.
- Eight JavaScript unit tests passed.
- Chrome checks passed at 320/768/1024/1440 pixels with no unexpected console
  errors. New scenarios cover the pause label, resume button, delay, automatic
  resume requests, both pause controls, cancellation of paused work, hidden tabs, and continuation
  when the tab becomes visible again. [Results](browser-results.json).
- The backend regression failed before implementation, then passed: a saved
  child directory continues after one minute across monitor recreation, without
  rescanning its completed parent. Completion restores the daily gate.
- An in-memory mutation allowing cancelled work to continue made the cancellation
  regression fail as expected. Source files were unchanged by the mutation.
- The [paused-state screenshot](folders-paused-fixture.png) was inspected.
  It uses clearly labeled browser fixtures rather than live folder sizes.

The production batch was not cancelled or restarted to deploy the change. At
the post-test check it had processed 79,516 discovered directories with a fresh
heartbeat. A live two-hour cutoff was not forced; timed-out-state compatibility
is covered by the monitor regression and browser fixtures.

Independent review approved `8635d820fe5fb7613bdd5fc9953b4dd924a78ac9` after
the cancellation findings were fixed, with 30 focused Python and eight
JavaScript tests passing on that clean ref. The final dashboard was reopened
on port 8767 with all five status sources healthy and the unchanged running
batch at 84,651 processed directories.
