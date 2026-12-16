# Read-only live viewer

Build with `npm ci` and `npm run viewer:build`. The public export includes only static assets and a sanitized snapshot (150 KB maximum). Agent messages are capped at 10, tasks at 15 combined and feed at 30. Tool/permission payloads, attachments, backend configuration and credentials are excluded. Span redaction preserves repository and branch names.

`npm run viewer:sync-daemon` reads only loopback port 4800. Set `VIEWER_ENV_FILE` to the existing backend environment file when running from a separate worktree. Credentials stay in memory. The daemon uses the configured OFFICE_TOKEN or authenticates the local 3D page with the configured Basic Auth credentials to obtain the process token. It never restarts the backend or changes networking.

The daemon checks for backend-owned sync via `/health.viewerSyncActive`, polls every 15 seconds, skips unchanged state (including changes only to elapsed duration), and pushes only live-status JSON with a fast-forward commit. A PID lock beside the backend environment file prevents duplicate daemons; stale locks are reclaimed only if the PID no longer exists. SIGINT/SIGTERM clean up the lock; Windows Stop-Process may leave a stale lock that the next start reclaims. The new backend reports ownership when LIVE_VIEWER_SYNC_ENABLED=true, so the temporary daemon exits after the next health check.

Input/output estimates default to $3/$5 per million tokens, configurable via ESTIMATED_INPUT_COST_PER_1M and ESTIMATED_OUTPUT_COST_PER_1M. Total-only usage uses the mean ($4 by default). Positive priced costs are retained; unpriced/mixed usage uses a clearly labelled estimate. These figures are informational rather than billing data. The public cost view shows the current snapshot period only (today).

Validation: `npm run viewer:build`, `npm run test:viewer`, `npm run typecheck`, `npm run test:viewer:smoke`, and `git diff --check`. The smoke uses installed Edge with headless WebGL and a routed static origin, without opening a listening port.
