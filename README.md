# Petrichor

Petrichor is a practical, local-first multi-agent AI workspace with real workspace-jailed tool execution, multi-project management, task queue & dependencies, automatic Code Reviewer handoff, MCP client support, Git/GitHub CLI integration, and a real-time Web Control Dashboard (plus optional 3D office view at `/3d`).

## Quick Start

### Windows 10 / 11
1. Install **Node.js >= 22.13 LTS**.
2. Start **LM Studio** Local Server (`http://127.0.0.1:1234/v1`) or **Ollama** (`http://127.0.0.1:11434/v1`) — or configure cloud API keys in `.env`.
3. Double-click **`start-windows.bat`**.
4. Open **`http://localhost:4800`** (Control Dashboard) or **`http://localhost:4800/3d`** (3D Office).

### Linux / macOS
```bash
./start.sh
```

## Verification
```bash
npm run typecheck
npm run test:functional
```

Architecture and governance notes live in [`docs/`](docs/). Machine-specific paths are configured in `.env`, never in code:

| Variable | Default | Purpose |
| --- | --- | --- |
| `CODEX_HOMES_DIR` | `~/.petrichor/codex-homes` | One `CODEX_HOME` per Codex agent (`<dir>/<agentId>`) |
| `PETRICHOR_CODEX_TEMP` | unset | Optional Windows TEMP/TMP for Codex runs |
| `PETRICHOR_QUOTA_REPORT_DIR` | `data/quota-reports` | Output of `scripts/telemetry/quota_report.py` |
| `LIVE_VIEWER_EXPECTED_REMOTE` | unset | Must equal `LIVE_VIEWER_GIT_REMOTE` for the viewer sync daemon |

The `skills/` folder bundles the `astra-*` agent guides (MIT, see `skills/LICENSE`); only agents listed in `ASTRA_SKILL_AGENTS` (`src/adapters/common.ts`) receive them.

## Static read-only 3D live viewer

The viewer reuses `public/3d.html`, the original scene/characters/animations, HUD and
progress board. `npm run viewer:build` writes `viewer-dist/` with relative URLs and
an explicit `READ_ONLY_VIEWER` flag. The normal office is unchanged. No backend
is needed by visitors; snapshots poll every 15 seconds. Dispatch, agent/layout
editing, permissions, uploads and dashboard navigation are hidden. API requests
and all WebSockets are blocked in viewer mode, including direct upload calls.
Camera/drone/graphics controls affect only the visitor's local presentation.

Owner setup (two steps):

1. On the office machine run `npm ci` and `npm run viewer:build`, then set the
   following in your untracked `.env` and restart the office with `npm start`:
   `LIVE_VIEWER_SYNC_ENABLED=true`, `LIVE_VIEWER_GIT_REMOTE=https://github.com/OWNER/VIEWER-REPO.git`,
   `LIVE_VIEWER_GIT_BRANCH=gh-pages`, `LIVE_VIEWER_INTERVAL_SEC=15`, and optionally
   `LIVE_VIEWER_PASSPHRASE=your-private-passphrase`. Use existing Git credentials
   with push permission; never embed credentials in the remote URL. The default
   `LIVE_VIEWER_SYNC_ENABLED=false` performs no publishing or filesystem work.
2. In the destination repository, open **Settings → Pages → Deploy from a branch**,
   choose **gh-pages / (root)** and save. Open the Pages URL from the company
   browser. If encryption is enabled, enter the passphrase once per browser tab;
   it stays in `sessionStorage`. Use HTTPS for Web Crypto. GitHub Pages content is
   public unless your GitHub plan/configuration explicitly provides access control.

The publisher stages only the generated entry, scene JavaScript, models, vendor
assets, presentation layout and one snapshot. IDs are opaque hashes; dynamic text
is bounded and rejects paths, addresses, credential patterns and known environment
secrets. Terminal output, prompts, configuration, logs and raw events are never
exported. Up to 40 agents and 10 tasks total are included. AES-256-GCM uses a fresh
96-bit nonce, 128-bit salt and PBKDF2-SHA256 (210000 iterations). Corruption and
wrong passphrases fail authentication. A failed poll retains the previous scene
and labels the failed update; failed decryption clears the cached passphrase.

**Publishing policy limitation:** first publication is an orphan commit. Later
updates use normal fast-forward commits, honoring the task's explicit prohibition
on force-push. A single-commit replacement of an existing remote branch requires
rewriting that branch; this is intentionally pending owner authorization. No force
push, branch deletion, port, firewall, Tailscale or backend exposure is performed.
The configured target must be a GitHub remote and the branch must be `gh-pages`.
Concurrent remote updates reject the push and are retried next interval. Staging
uses owned temporary directories under `.viewer-publish/` and always cleans up.
Changing encryption mode replaces the complete tree, removing the previous snapshot.
Rebuild and restart after changing layout/assets; layout is baked from
`office.config.json` (unknown agents use the first work zone).

Validation: `npm run viewer:build && npm run test:viewer && npm run typecheck`.
For browser smoke testing run `npm run test:viewer:smoke` (installed Microsoft Edge
on Windows; a Playwright Chromium installation on other platforms). The test routes
static files in-process under `/repo/`, opens no listening port, and checks actual
WebGL rendering, hidden write controls, blocked writes/WebSockets, polling updates,
encrypted reloads and one passphrase prompt. It writes `viewer-dist/smoke.png`;
this test screenshot is not on the publisher's asset allowlist.
