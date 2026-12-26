# Browser and accessibility coverage

`desktop-chromium` runs the complete E2E suite. `mobile-chrome`, `firefox`, and
`webkit` run only `browser-matrix.e2e.spec.ts`, keeping worker/cooldown and other
long-running scenarios on Desktop Chromium.

CI splits the suite across three jobs. Each job starts its own API, worker,
SQLite database, Redis container and Vite cache. To reproduce one shard, run
`bun run test:e2e --shard=2/3 --output=test-results/shard-2`. Give concurrent
runs different output directories so Playwright keeps each run's traces.
On Arch and CachyOS, the runner shards WebKit separately in its container.

The axe checks cover stable login, empty onboarding, populated reader,
preferences, and feed-management states. They fail on serious or critical
violations and attach the complete axe result to the Playwright test result.

Reviewed axe exceptions: none. No axe rules or page regions are disabled. If a
future exception is unavoidable, scope it to the specific rule and state,
document the reason here, and retain coverage for the rest of the page.

Automated axe and cross-browser checks complement, but do not replace, manual
keyboard, screen-reader, zoom/reflow, and mobile-device QA.
