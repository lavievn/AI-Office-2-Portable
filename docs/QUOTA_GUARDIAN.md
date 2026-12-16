# AI Office 2.0 — Quota Guardian (Canonical Spec & Operations Guide)

> **Task:** `039772d5-3537-405d-8024-ee5608ac4e3f` · **Scope:** AI Office 2.0 infrastructure (all projects/agents/providers — zero IdleGame hardcoding).

## 1. Kiến trúc Độc lập với LLM (`src/quotaGuardian.ts`)

Quota Guardian chạy trực tiếp trong tiến trình Node/TypeScript của AI Office 2.0 (`src/office.ts`), **hoàn toàn độc lập với Claude/Codex/Gemini**:
- **0 lời gọi LLM để kiểm tra quota.**
- **Trạng thái bền vững qua restart:** lưu nguyên tử (`tmp` + `rename`) tại `data/quota-guardian.json`.
- **Tách/Gộp Quota Pool theo tài khoản thực tế:**
  - `claude-default`: `claude-desktop` + `claude-cli` (**dùng chung** 1 tài khoản Claude → cấm failover vòng quanh giữa Desktop và CLI khi cạn).
  - `codex:<agentId>` (`codex:codex-0`, `codex:codex-1`, `codex:codex-2`): **tài khoản riêng** theo từng `CODEX_HOME` (`<CODEX_HOME>/<agentId>`) → mỗi Codex agent có quota độc lập và có thể failover chéo sang nhau. *(Chỉ dùng `codex-default` nếu agent không có `CODEX_HOME` riêng.)*
  - `antigravity:<agentId>`: **tài khoản riêng** cho từng Neon — `antigravity:neon` (Neon 0 cục bộ, gói **Ultra**) và `antigravity:neon-cloud`, `antigravity:neon-2`, `antigravity:neon-3`, `antigravity:neon-4` (mỗi agent 1 tài khoản **Pro** riêng).
  - `local-lmstudio`: `assistant`, `local-coder` (phần cứng cục bộ — `UNLIMITED`).
  - `relay:<host>`: từng relay trả phí tách riêng theo `baseUrl`.

---

## 2. Khả năng đọc Quota thực tế theo Provider (Đã xác minh hợp lệ)

| Provider / Pool | Nguồn dữ liệu hợp lệ (Zero-LLM) | Đọc được % thực tế? | Hành vi khi thiếu dữ liệu |
| :--- | :--- | :---: | :--- |
| **Codex (`codex-default`)** | Chính thức qua `codex app-server` JSON-RPC `account/rateLimits/read` (live, 0 LLM calls) + fallback rollout cục bộ `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` (`primary` 5h & `secondary` 7d weekly + `resetsAt`) | **CÓ (`verified-telemetry` live)** | Nếu CLI/rollout lỗi hoặc quá hạn `staleAfterMs` → `UNKNOWN` / `STALE` + reactive fallback |
| **Claude (`claude-default`)** | Quan sát xác thực (`POST /api/quota-guardian/observe`, ví dụ 11% 5h nghỉ tới 15:30) + reactive rate-limit (`429`/CLI reset text) + HTTP headers khi chạy `anthropic-agent`. **Claude CLI không cung cấp lệnh đọc % quota phi-LLM.** | **Chưa có API tự đọc phi-LLM** *(hỗ trợ `observed` + `reactive`)* | Hiện rõ `UNKNOWN` / `STALE`, không bao giờ coi là `100%` |
| **Antigravity / Neon (`antigravity-default`)** | Chính thức qua `agy usage --json` (`0` tokens, `0` turns — trả trực tiếp `5h` & `weekly` `remaining_fraction` + `reset_time`) | **CÓ (`verified-telemetry` live)** | Nếu CLI không khả dụng hoặc quá hạn `staleAfterMs` → `UNKNOWN` / `STALE` + reactive fallback |
| **Local LM Studio (`local-lmstudio`)** | Phần cứng cục bộ | **`UNLIMITED`** | Luôn khả dụng khi LM Studio chạy |
| **Custom API Relay (`relay:<host>`)** | Reactive HTTP `402`/`429` & rate-limit headers | **Reactive** | Cooldown theo `POOL_EXHAUSTED_COOLDOWN_MIN` / `RELAY_RETRY_MIN` |

---

## 3. Ngưỡng, Hysteresis & Phục hồi có xác minh

- **Ngưỡng cấu hình mặc định (`DEFAULT_QUOTA_GUARDIAN_CONFIG`):**
  - `> 30%`: `NORMAL`
  - `> 20% – 30%`: `CAUTION`
  - `> 10% – 20%`: `CONSERVE`
  - **`<= 10%`** (trên **bất kỳ** cửa sổ nào: `5h`, `weekly`, `model`): **`HOLD`** — chặn dispatch mới, lưu checkpoint bàn giao, chuyển sang pool độc lập đủ năng lực hoặc giữ `WAIT_QUOTA`.
  - `0%` / `429` / `402`: **`HARD_LIMIT`** — khóa cứng toàn pool, **không cho phép manual override vượt qua**.
- **Hysteresis chống dao động:** Một pool đang `HOLD` chỉ tự mở lại khi xác minh `remainingPct > 20%` (`resumeThresholdPct`).
- **Không mở mù theo đồng hồ:** Khi quá `resetAt` hoặc `proactiveHoldUntil`, pool chuyển sang **`AWAITING_VERIFICATION`** (vẫn chặn dispatch) cho đến khi có quan sát/telemetry sau mốc reset xác nhận quota đã phục hồi.
- **Bảo toàn an toàn:**
  - Không kill task đang ghi file/build (`markCriticalSection`).
  - Khóa lease theo worktree (`acquireWorktreeLease`) chống 2 agent ghi đè nhau.
  - Không tự chuyển quyền **Unity Owner** sang agent không được ủy quyền (`taskRequiresUnityOwner`).

---

## 4. REST API, MCP & Daily Telemetry Integration

- **REST API (`http://127.0.0.1:4800/api/quota-guardian*`, xác thực `x-office-token`):**
  - `GET /api/quota-guardian` — Snapshot dashboard đầy đủ per-pool (`state`, `confidence`, `source`, `observedAt`, `resetAt`, `windows`, `holdReason`, `checkpoints`, `leases`, `recentAudit`).
  - `POST /api/quota-guardian/poll` — Chạy 1 lượt poll phi-LLM ngay lập tức.
  - `POST /api/quota-guardian/observe` — Ghi nhận quan sát quota thực tế (hoặc xác nhận `verifiedRecovery: true` sau reset).
  - `POST /api/quota-guardian/override` / `DELETE /api/quota-guardian/override/:poolId` — Ghi đè tạm thời có audit log (tự từ chối nếu pool đang `HARD_LIMIT`).
  - `POST /api/quota-guardian/config` — Chỉnh `dryRun`, ngưỡng, `pollIntervalMs`, `staleAfterMs`.
- **MCP (`office_status`):** Tự động đính kèm `quotaGuardian` summary (`totalPools`, `heldCount`, `unknownOrStaleCount`, `dryRun`).
- **Daily Quota Report (`scripts/telemetry/quota_report.py`):** Tự động đọc read-only `data/quota-guardian.json` và xuất mục `## Quota Guardian Pools` vào báo cáo hàng ngày tại `data/quota-reports\`.

---

## 5. Rollout an toàn & Ca kiểm thử thực tế Claude 15:30

1. Hỗ trợ bật `dryRun: true` để kiểm chứng quyết định trước khi enforce live.
2. **Ca kiểm thử thực tế (11/12/2026):** Pool `claude-default` (`claude-desktop` + `claude-cli`) được ghi nhận `5h = 11%`, `proactiveHoldUntil = 2026-12-11T15:30:00+07:00` → AI Office giữ nguyên trạng thái `HOLD` (tuyệt đối không đánh thức Claude trước 15:30), và sau 15:30 chuyển `AWAITING_VERIFICATION` cho tới khi xác minh quota đã phục hồi.
