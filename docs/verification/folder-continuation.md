# Automatic folder continuation

Approved and verified 15 December 2026. Build `0d73ccaf3668eb20bfaa` was tested
at `http://127.0.0.1:8766` while the existing production scan kept running.

An unfinished indexed scan now exposes `scan.resume_at` after a timed-out batch.
The next batch becomes eligible one minute after the previous batch finishes.
The backend enforces this delay and its existing exclusive scan lock; the
visible page requests continuation with the ordinary authenticated scan API.
Both automatic controls must remain enabled. Visibility and checkbox state
are checked again after obtaining the session token, before sending the request.

Completed scans return to daily scheduling. Cancellation stops continuation,
including cancellation received as the batch reaches its deadline. Failed or
interrupted scans and completed observations with coverage gaps do not enter
the continuation loop. The next daily update or a manual request can retry.
The initial index and full verification still retain their durable work queues.

Verification:

- 108 Python tests passed; compileall passed.
- Eight JavaScript unit tests passed.
- Chrome checks passed at 320/768/1024/1440 pixels with no unexpected console
  errors. New scenarios cover the pause label, resume button, delay, automatic
  resume requests, both pause controls, cancellation, hidden tabs, and continuation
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
