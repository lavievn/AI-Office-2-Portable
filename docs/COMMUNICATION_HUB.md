# Agent Communication Hub

The Hub is an office-wide, deterministic read model of actual task and orchestration events, with a durable notification inbox and explicit Owner task creation. It is available at `/communication`, linked from the main dashboard. No provider or project is hardcoded in the feature.

## Safe baseline and coordination

- Official source: `<AI-Office-2-Root>`, HEAD `031d48b61eb9c4e0e225ff30c7f9a17831e55f28` at capture.
- Feature checkout: `D:\AI-office-2-worktrees\communication-hub`, branch `feat/agent-communication-hub`.
- Snapshot `1212585c7323e8bc517415b47d1a69bde80bf130` contains all 119 tracked and nonignored source files captured, including 18 modified tracked files and untracked Event-driven Orchestration, Quota Guardian, continuous Workflow Controller, adapters, tests and docs. `.verify/`, nested `.worktrees/`, and Git-ignored runtime data/secrets were excluded.
- Capture used a temporary Git index; two SHA-256 passes and source status comparison matched. The original branch, index and working files were preserved. Raw file hashes are in [COMMUNICATION_HUB_SNAPSHOT.json](COMMUNICATION_HUB_SNAPSHOT.json); Git normalizes line endings in its own tree.
- Every controller file at capture matched `db154c6` after line-ending normalization. Reference `72ef1d0` was cherry-picked as `81de358`.
- Coordinator notification/registration `c0feeaae-f63d-4470-b304-96c72bfbd8b9` confirmed scope ownership and reported newer reference `f7a59980966027f33de33f6de87bfa108bdf5224`. It was cherry-picked as `e44061a` before the Hub checkpoint. Reference checkout remained untouched.
- **Inherited deployment blocker:** independent review `b7786fb2` of `f7a5998` is CHANGES_REQUESTED: a late, unbound coordinator APPROVE can be rebound to a new same-SHA assignment. Workflow `bc7d3837` was reported WAITING_FOR_OWNER. Passing upstream tests does not resolve this finding. The separate coordinator defect needs an upstream fix and independent review before deployment.
- Shared integration surface: `src/server.ts`, `src/mcpBridge.ts`, `src/orchestration/store.ts`, dashboard navigation and task deep links. `src/db.ts` keeps typed Hub messages out of legacy feeds and automatic log pruning. `src/orchestration/engine.ts` checks the revision, SHA and approval gate of Hub evidence decisions at consumption. `src/office.ts`, `src/quotaGuardian.ts`, the scheduler and existing workflow policy remain upstream code. The store change only coalesces read-model invalidations onto the existing `office.changed`/WebSocket path.

No production database was opened by tests, migrated or edited directly. No production server was launched, restarted, deployed or replaced. AI Office registration/review uses its existing authorized task APIs.

## Architecture audit and decisions

| Existing component | Hub integration |
|---|---|
| Dashboard | Separate light page, navigation link and `?task=<UUID>` deep link to the existing task view; no Three.js or cafe chatter imports |
| Legacy SQLite `events` | Read existing task/system/status/error/result events; only deliberate `[Peer Progress]` tool entries are projected; arbitrary tool traces and raw model messages are excluded |
| Persistent Event Queue | Read `orch_events` by stable source ID; no enqueue/engine/tick on observation |
| Workflow Controller | Read `orch_workflows`, `orch_reviews`, and `orch_wakes`; show current revision, SHA, responsible agent, review responses/quorum, waiting reason and next action |
| Task lifecycle/inbox | Existing task events and external execution views; registered/idle does not imply fresh heartbeat or execution |
| Review routing | Existing structured review events and audit, with recorded revision/SHA; notifications cannot submit an approval or change workflow state |
| Agent messages | New typed messages in the **existing `events` table** under `data.hub`; no second event/message bus |
| MCP bridge | Feed/inbox/send tools respect existing MCP authentication, read-only switch and scoped sender capabilities |
| Quota Guardian | Read pool state; notification never calls a model, clears cooldown or bypasses a hold; explicit Owner task uses normal `Office.assignTask` |
| Realtime | Existing authenticated `/ws` invalidations, coalesced fetch, vector cursor catch-up and exponential reconnect; no history polling |
| Authentication | Read uses existing office-wide authenticated operator scope. Write requires existing Owner token or an additional sender-bound agent capability |

Legacy local mode uses an office-wide operator credential. Secure session mode adds project ACLs, as described below. The Hub preserves that boundary: an authenticated office operator can read all projects. Agent inbox/send capabilities additionally restrict project IDs. Do not describe the shared operator credential as project-isolated authentication.

## Durable schema, provenance and safety

Messages retain message/event IDs, timestamp, sender/type, explicit recipients, type, project/task/workflow/correlation, revision/SHA when supplied, content, severity, delivery state, source reference and safe artifact links. Historical fields are left unspecified if absent; current workflow revision is never invented for an old event.

Existing event history is read in place through separate bounded indexed reads of `events`, `orch_events`, `orch_audit`. Message IDs are `<source>:<id>`. Source-specific high watermarks support incremental recovery even when timestamps arrive out of order. History uses a `(timestamp, source, id)` cursor and a fixed snapshot watermark. Reads are capped at 100 returned messages and 5,000 scanned candidate records per request; history can continue from the returned cursor. The UI renders at most 100 event rows and replaces pages rather than accumulating the entire history.

New notifications use `events.kind=system`, `events.data.hub` with a sender-qualified idempotency key and content fingerprint. An additive unique expression index prevents duplicate insertion. A changed request using the same key is rejected. Startup also adds timestamp indexes; no table/column deletion, history rewrite or backfill occurs. These indexes have only been exercised in isolated fixture databases. The coordinator should back up the production SQLite database before the first approved deployment. Rollback the feature code; retaining the unused indexes/legacy `data.hub` rows is safe and preserves history.

System projections are labeled separately from directly authored messages. An event's emitting agent is not assumed to be a recipient; direction is shown only when source data records it. A task with no recorded requester remains Unspecified. External worker peer progress is a system projection of a deliberate adapter log, not a claimed direct conversation.

Model output, arbitrary tool traces, raw prompts and arbitrary JSON payloads are not rendered. Error/result events link to the existing authorized task view. Text is redacted for configured environment secrets, capability values and common credential formats before storage/projection; the UI uses DOM `textContent`, never message HTML. Artifact URLs must be HTTPS, without embedded credentials, credential parameters or MCP token paths. The UI does not execute commands from messages. Authentication secrets are never returned in context/feed, saved to local storage, or included in screenshots.

## API and MCP

The HTTP routes below use the `/api` prefix. In secure mode the Hub requires a human HTTPS session or scoped agent credential. The legacy Office-token branch applies to local compatibility mode only.

- `GET /communication/feed`: `after` or `before`, `limit`, `project`, `workflow`, `task`, `sender`, `recipient`, `eventType`, `channel`, `search`, `since`, `until`. Returns `messages`, incremental `cursor`, `older`, `hasMore`, `scanLimited`.
- `GET /communication/context`: sanitized agents/projects, execution views, quota, presence, workflow progress. Configured coordinator routing is labeled as such; exclusive coordinator/Unity ownership is explicitly **not evidenced** by these sources. The Hub does not infer authority from registration or policy configuration.
- `GET /communication/inbox`: derives recipient identity from authentication; project scope enforced for agent capabilities.
- `POST /communication/messages`: `key`, `projectId`, `recipientIds`, `eventType`, `content`, optional `taskId`, `workflowId`, `correlationId`, `revision`, `sha`, `artifactLinks`, `action`. Types: INFO, PROGRESS, QUESTION, REQUEST, REVIEW_REQUEST, REVIEW_RESULT, BLOCKER, HANDOVER, DECISION_REQUIRED.

Default action is `notify`. Offline/quota-held recipients still receive a durable stored message without wake/ACK/model call. REQUEST and REVIEW_REQUEST are notifications, not automatic execution. Agent messages never dispatch work or decide workflows. This is intentionally conservative until a coordinator defines an explicit execution policy using the existing controller.

An authenticated Owner with recent confirmation or an Operator granted `task:create` can choose `action=execute`, with exactly one recipient and `confirmExecution=true`. This calls the normal task assignment path with an idempotent dispatch receipt, then links the created task to the message. Retries cannot create duplicate tasks. It does not grant Owner acceptance to a notification or bypass quota.

The UI supports one or multiple individual recipients. Select the current configured coordinator as a named recipient from the agent pool; there is no implicit global coordinator or automatic broadcast execution. Project context is explicit in the composer, also on mobile. Task/workflow filters can attach context. Secure mode uses an HttpOnly cookie with an in-memory CSRF value. Legacy mode accepts an Owner decision credential in a password field. Owner tokens are never embedded into the page.

MCP tools:

- `office_communication_feed`: read-only projection.
- `office_communication_inbox`: sender capability identifies the recipient and project scope.
- `office_communication_send`: capability binds sender; forced notify, never task execution; disabled by MCP read-only mode.

In local compatibility mode, agent writes/inbox remain disabled unless the operator explicitly provisions `HUB_AGENT_CAPABILITIES` as a JSON map of existing agent ID to `{ "token": "<separately provisioned secret, at least 24 characters>", "projects": ["<allowed project ID>"] }`. HTTP uses `x-hub-agent-token`; MCP uses `sender_token`. The shared office/MCP credential cannot assert a sender. No credentials were generated, rotated or provisioned during development. Provision these secrets outside model prompts/tool traces and source control; adapters can use the HTTP capability header for programmatic calls.

## Release state and checkpoints

This checkout is for review. No production migration, launch, credential rotation, network change or public activation was performed. The existing AI Office task API was used for registration and review. The inactive access gate must remain closed pending explicit coordinator integration, Owner authorization and upstream resolution.

| Change | Checkpoint |
| --- | --- |
| Event-backed communication and review fixes | d71d853, 35f5811, 7736429 |
| A. File service, storage ledger and API | 52f7874 |
| B. Native players, lazy previews and image comparison | 5ef99bc |
| C. Revision-bound feedback and controller adapter | 582cf79 |
| D. Scoped sessions, agent credentials, backup utility, protected projections | 85404f1, b5ae4b4 |
| E. Responsive controls, admin, revalidation, recovery and regression tests | 74f1c67 |
| Recovery of interrupted reuploads and MFA acknowledgment | f4cc71a |

Scope update `8408f2c4` was acknowledged. See [review 1 response](communication-hub/REVIEW_1_RESPONSE.md) for the first review. Review `0f853ef1` requested changes to b5ae4b4. The changes in 74f1c67 place the raw GitHub webhook behind both guards, disable token-rendering routes in secure mode, enforce task artifact permissions, validate source stability before publication, support orphan cleanup and page through all startup recovery intents. Review `85d580a6` confirmed four closures and requested two further fixes. A deleted row could hide an unreferenced reupload. Admin navigation could discard one-use recovery codes after MFA confirmation. At f4cc71a, discovery and cleanup share a live-or-protected reference check, and the UI retains codes until acknowledgment. Independent review `21adc12a` passed both changes by diff inspection. Automated checks and browser measurements are implementer evidence. The verdict covers these changes only and does not grant release approval.

## Media and evidence

Use the session page for native viewing. Browser media elements cannot send custom legacy Office-token headers. Sign in, select a project and optionally follow a workflow. Attach evidence in the composer, choose recipients and use the default notification action. For workflow evidence the client submits the current revision and full SHA. Without a current SHA the evidence is unsuitable for acceptance. Use the two image selection boxes to compare across revisions, switch overlay/side-by-side and zoom or pan both images. A double-click on the opened image records normalized coordinates. Video supports timeline feedback, playback speed, loop, native fullscreen and HTTP ranges. No automatic audio or video playback. Markdown is built from text nodes. PDF.js runs locally, renders pages to a canvas and disables annotations, XFA and evaluation. Original downloads use the authenticated content endpoint.

All paths in the table are relative to `/api/communication`.

| Request | Contract |
| --- | --- |
| POST artifacts/upload | Raw octets, Content-Type application/octet-stream. Header x-artifact-metadata is URI-encoded JSON containing projectId, name, optional mime, taskId, workflowId, revision, sha and visibility. Never send binary content in the JSON. |
| POST artifacts/register | Same metadata plus an absolute path under an approved project directory. Empty allowlist by default. Restrict source roots and storage to dedicated folders with OS ACLs. |
| POST artifacts/external | Metadata plus externalUrl, optional buildVersion, buildTimestamp (epoch ms), size, checksum, testStatus and releaseNotes. Provider is derived from an allowed HTTPS hostname. Drive is link-only. No fetch, sharing change or publication. |
| GET artifacts | Filter by projectId, workflowId and taskId. For another page send the final record's cursor as before. |
| GET artifacts/:id, /content or /text | Authorization checked on each request. Content supports Range and download=1. Bounded text/log previews redact common credentials. Original bytes are intentionally unchanged. |
| POST messages | Include up to ten attachmentIds. Sending a request stores a notification unless an authorized user explicitly selects task execution. |
| POST feedback | Stable key, action, projectId, workflowId, taskId, revision, full sha, artifactIds, content, optional annotation and recipientId. Require confirm=true for decisions. External approval also requires acceptExternalEvidence=true. |
| GET feedback?workflowId=… | Feedback and linked controller event status. A queued decision does not mean acceptance. |
| POST or GET evidence/current | Mark or read evidence for exactly one revision and SHA. A new revision starts without a selection. |

`COMMENT` and `REJECT` record feedback only. Rejecting evidence keeps the workflow open. `APPROVE` needs WAITING_FOR_OWNER, and the controller checks that gate again. `REQUEST_CHANGES` and `REQUEST_REVIEW` use the existing controller and quota policy. `FOLLOW_UP` and `REQUEST_BUILD` use the existing assignment receipt and a durable pending intent. Failed intents remain retryable with the same key or on restart. Recovery records per-intent outcomes in hub_feedback_recovery. The Hub never sets a separate repository Owner acceptance flag. External checksums are uploader assertions. The server verifies local bytes during review.

Storage defaults are 20 MiB per image or document, 100 MiB per video, 30 MiB per audio file, 2 GiB total and two simultaneous uploads. Owner **Manage** shows usage, evidence protection, project limits, incomplete uploads and audit. The policy API accepts allowedMimes, allowedRoots, externalHosts, byte limits, concurrentUploads and retentionDays. Retention is a manual planning setting. There is no scheduled deletion. Dedicated storage under data/artifacts must be outside public static trees. Preserve files before cleanup. Review evidence cannot be deleted. Cleanup requires Owner reauthentication, a five-minute plan, confirmation and a fresh protection check. Only unreferenced local content is removed. Interrupted operations remain counted until recovered. A confirmed physical deletion requires a backup for restoration.

## Verification

The [continuation evidence for AI Office task 84c043a5](communication-hub/continuation-84c043a5.json) supplements the handoff reports. It identifies the application and fixture commits separately. For the extended Edge run, set `HUB_STRESS_ROUNDS=1200` and `HUB_SMOKE_OUTPUT=.verify/communication-84c043a5` before running the HTTPS fixture below. The fixture uses the Owner confirmation dialog again if its five-minute window has elapsed.

Use a clean isolated checkout with its own locked dependencies and a browser. Do not run the application entrypoint for these tests.

```powershell
npm run typecheck
npm run test:hub
$env:HUB_BROWSER_CHANNEL = 'msedge'
npm run test:communication:smoke
$env:HUB_STRESS_ROUNDS = '90'
npm run test:hub:https
```

The HTTPS harness uses a temporary self-signed certificate from Git OpenSSL on Windows or openssl on PATH. Set HUB_OPENSSL to override the executable path. Its TLS exception is restricted to disposable browser/request contexts. It binds 127.0.0.1 on an ephemeral port. A synthetic Host exercises a temporary in-memory gate. No public TLS, remote device, proxy, ChatGPT connector or production runtime is verified by these tests.

The browser tests use the actual page, HTTP routes, SQLite, shared broadcast function and isolated controller. The application Office and providers are absent. Dispatch counters are fixture measurements. Separate tests open the actual SQLite repository on a new temporary DB, back up live WAL, check original rows and exercise log pruning. See [validation](communication-hub/validation.json), [secure browser results](communication-hub/remote-report.json), [desktop](communication-hub/secure-desktop.png), [mobile](communication-hub/secure-mobile.png), [comparison](communication-hub/compare.png), [video](communication-hub/playback.png) and [storage](communication-hub/storage.png). All images are test fixtures. A short event burst does not establish multi-hour reliability.

Read the [security and release runbook](communication-hub/RELEASE.md) before considering integration.
