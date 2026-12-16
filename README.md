# AI Office 2.0 — Clean Standalone Edition (AI-to-AI Deployment & Owner Onboarding Guide)

> **Phiên bản mã nguồn:** `AI Office 2.0` (`v2.0.0`) · Snapshot sạch từ nhánh vận hành `integration/comm-hub-20261212` (`1b2129a2`, kèm bản vá tự động seed đầy đủ agent trên database trống).  
> **Cam kết dữ liệu sạch (Zero Personal Data):** Kho mã nguồn này đã loại bỏ **100%** `.env`, API keys, tokens, SQLite database cá nhân (`data/office.db`), lịch sử hội thoại, log, file upload, workspace dự án riêng và đường dẫn cục bộ của máy gốc. Sẵn sàng chạy mới hoàn toàn trên mọi máy **Windows / Linux / macOS** có **Node.js >= 22.13**.

---

## Mục lục nhanh
1. [Giao thức Thực thi Tự động cho AI Agent (AI đọc và tự làm)](#1-giao-thức-thực-thi-tự-động-cho-ai-agent-đọc-trước-tiên)
2. [Kịch bản AI Hướng dẫn Chủ nhân Thao tác Đầy đủ (7 Bước Từng Lượt)](#2-kịch-bản-để-ai-hướng-dẫn-chủ-nhân-thao-tác-đầy-đủ)
3. [Cấu hình `.env` theo 4 kịch bản thực tế](#3-cấu-hình-env-theo-4-kịch-bản-thực-tế)
4. [Tổng quan kiến trúc & Kiểm kê toàn bộ mã nguồn](#4-tổng-quan-kiến-trúc--kiểm-kê-toàn-bộ-mã-nguồn)
5. [Tài liệu REST API & Built-in Remote MCP Bridge (36 Tools)](#5-tài-liệu-rest-api--built-in-remote-mcp-bridge-36-tools)
6. [Lệnh kiểm chứng chất lượng & Tài liệu chuyên sâu](#6-lệnh-kiểm-chứng-chất-lượng--tài-liệu-chuyên-sâu)
7. [Bảo mật, Sao lưu, Reset sạch & Xử lý sự cố](#7-bảo-mật-sao-lưu-reset-sạch--xử-lý-sự-cố)

---

## 1. Giao thức Thực thi Tự động cho AI Agent (Đọc trước tiên)

Nếu bạn là một **AI Agent** (Claude Code, Codex, Antigravity, Cursor, Gemini CLI, Windsurf hoặc local agent) vừa clone kho mã nguồn này trên máy của Chủ nhân, **hãy chủ động làm trọn chuỗi bước an toàn dưới đây** mà không bắt Chủ nhân copy/paste các lệnh cơ bản. Chỉ dừng lại hỏi Chủ nhân ở các bước **đăng nhập tài khoản, điền API key, hoặc quyết định quyền truy cập**.

### 1.1. Quy tắc ranh giới an toàn cho AI
| AI được quyền tự làm trực tiếp | AI **BẮT BUỘC** hướng dẫn Chủ nhân tự thao tác |
|---|---|
| Kiểm tra `node -v`, `npm -v`, `git`, `gh`, LM Studio / Ollama cục bộ | Cài đặt phần mềm hệ thống cần quyền Admin (nếu thiếu Node.js / Git / Tailscale) |
| Copy `.env.example` → `.env`, chạy `npm install`, `npm run typecheck`, chạy test | Điền API keys thật (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `API_POOL_*`), đặt `DASHBOARD_PASSWORD` |
| Khởi chạy `npm start`, kiểm tra `GET /health`, xác minh `data/` đã sinh DB + token | Đăng nhập tài khoản tương tác (`codex login`, `claude login`, `gh auth login`, Tailscale login) |
| Đăng ký Project mới khi Chủ nhân cung cấp đường dẫn thư mục thật | Bật truy cập từ xa công khai (`enable-mcp-funnel.bat` / Tailscale Funnel) |
| Chạy kiểm thử trên cổng tách biệt (`PORT=4899`) | Nghiệm thu kết quả sản phẩm cuối cùng (**không bao giờ** tự gán `OWNER_ACCEPTED`) |

> **Cảnh báo bảo mật tuyệt đối:** Không bao giờ in toàn bộ giá trị bí mật trong `.env`, `data/.office-token`, `data/.owner-token`, `data/.mcp-token` vào log công khai, GitHub Issue/PR hay git commit.

### 1.2. Quy trình 6 bước tự động khởi chạy (AI thực thi)

#### Bước 1 — Kiểm tra môi trường máy đích
```bash
node -v   # Bắt buộc >= v22.13.0 (sử dụng built-in node:sqlite)
npm -v
git --version
```
*(Nếu `node -v` nhỏ hơn `22.13.0` hoặc chưa cài, chuyển sang **Mục 2 — Bước 1** để hướng dẫn Chủ nhân cài Node.js 22 LTS trước.)*

Kiểm tra nhanh các công cụ tùy chọn sẵn có trên máy (chỉ đọc, không báo lỗi nếu thiếu):
```bash
# Kiểm tra các provider có sẵn trên máy
which codex 2>/dev/null || where codex 2>nul
which claude 2>/dev/null || where claude 2>nul
which gh 2>/dev/null || where gh 2>nul
which tailscale 2>/dev/null || where tailscale 2>nul
curl -s --max-time 2 http://127.0.0.1:1234/v1/models >/dev/null && echo "LM Studio OK" || echo "LM Studio OFF"
curl -s --max-time 2 http://127.0.0.1:11434/api/tags >/dev/null && echo "Ollama OK" || echo "Ollama OFF"
```

#### Bước 2 — Khởi tạo `.env` và cài dependencies
```bash
# Windows PowerShell
if (!(Test-Path .env)) { Copy-Item .env.example .env }
npm install

# Linux / macOS bash
[ -f .env ] || cp .env.example .env
npm install
```

#### Bước 3 — Kiểm chứng mã nguồn trước khi mở chạy chính
```bash
npm run typecheck
npm run test:governance
```
*(Cả 2 lệnh phải thoát mã `0`. Nếu cần kiểm tra nhanh cổng mà không đụng cổng `4800`, chạy thử với `PORT=4899`.)*

#### Bước 4 — Khởi động AI Office 2.0
- **Windows (khuyến nghị cho Chủ nhân chạy 1 chạm):** chạy `start-windows.bat` (tự kiểm tra Node.js, tự tạo `.env`, tự chạy `npm install`, tự kiểm tra LM Studio/Codex/GitHub CLI/Tailscale, khởi động server và mở trình duyệt).
- **Linux / macOS:** chạy `./start.sh`.
- **Chế độ Headless (AI chạy nền từ terminal):**
  ```bash
  npm start
  ```

#### Bước 5 — Xác minh server sống & kiểm tra các tệp tự sinh
```bash
curl -s http://127.0.0.1:4800/health
```
Kết quả hợp lệ trả về HTTP `200` dạng `{"ok":true,...}`.  
Ở lần khởi chạy đầu tiên trên thư mục `data/` sạch, AI Office **tự động tạo**:
- `data/office.db` — SQLite database mới hoàn toàn, tự seed **5 phòng ban**, **1 workspace mẫu (`workspaces/demo`)**, và **10 agent khởi đầu** (cộng thêm `neon` nếu `ANTIGRAVITY_PEER_ENABLED=1` và `pool-1..N` nếu cấu hình `API_POOL_*`).
- `data/.office-token` — Token gọi REST API (gửi qua header `X-Office-Token`).
- `data/.owner-token` — Token quyền quản trị Owner cho Communication Hub.
- `data/.mcp-token` — Token bí mật cho Built-in Remote MCP Bridge (`/mcp/<token>`).

#### Bước 6 — Xác minh API nội bộ (dùng `X-Office-Token`)
```bash
# Linux / macOS
TOKEN=$(cat data/.office-token)
curl -s -H "X-Office-Token: $TOKEN" http://127.0.0.1:4800/api/providers

# Windows PowerShell
$token = (Get-Content data\.office-token -Raw).Trim()
Invoke-RestMethod -Headers @{'X-Office-Token'=$token} http://127.0.0.1:4800/api/providers
```
Sau khi `/health` và `/api/providers` đều trả về `200 OK`, AI chuyển ngay sang **Mục 2** để hướng dẫn Chủ nhân hoàn tất cấu hình cá nhân và sử dụng thực tế!

---

## 2. Kịch bản để AI Hướng dẫn Chủ nhân Thao tác Đầy đủ

> **Nguyên tắc giao tiếp dành cho AI khi hướng dẫn Chủ nhân:**  
> Đi **từng bước một** (không dồn 10 thao tác trong 1 tin nhắn). Xác nhận Chủ nhân xong bước nào mới qua bước kế tiếp. Sau mỗi bước Chủ nhân làm (như điền `.env`, đăng nhập CLI, tạo project), **AI chủ động kiểm tra lại bằng lệnh/API** để xác nhận thành công.

---

### Bước 1 — Cài đặt phần mềm tiên quyết (chỉ làm những gì máy chưa có)
- **Mục tiêu:** Đảm bảo máy có nền tảng chạy được AI Office 2.0.
- **AI hỏi / hướng dẫn Chủ nhân:**
  1. **Bắt buộc:** Cài **Node.js 22.13+ LTS** từ https://nodejs.org (chọn bản LTS mới nhất, cài mặc định, sau đó mở lại terminal).
  2. **Khuyến nghị:** Cài **Git** (https://git-scm.com) và **GitHub CLI (`gh`)** (https://cli.github.com) nếu muốn agent tự commit, tạo Draft PR, đọc/comment GitHub Issues.
  3. **Tùy chọn miễn phí ($0):** Cài **LM Studio** (https://lmstudio.ai) hoặc **Ollama** (https://ollama.com) nếu muốn dùng model local trên GPU/RAM cá nhân.
  4. **Tùy chọn truy cập từ xa:** Cài **Tailscale** (https://tailscale.com) nếu muốn xem Dashboard từ điện thoại hoặc nối Claude/ChatGPT Web qua MCP Bridge.
- **Cách AI xác minh:** Chạy `node -v`, `git --version`, `gh auth status` và báo Chủ nhân trạng thái từng mục.

---

### Bước 2 — Chọn chế độ AI & Điền `.env` an toàn
- **Mục tiêu:** Quyết định nhà cung cấp AI sẽ chạy trong văn phòng mà không lãng phí chi phí.
- **AI hỏi Chủ nhân 1 câu ngắn:**
  > *"Bạn muốn khởi đầu AI Office theo hướng nào? (A) Chạy Local miễn phí với LM Studio/Ollama, (B) Dùng API Key / API Pool (OpenAI/Anthropic/Gemini), (C) Dùng gói thuê bao Codex CLI / Claude Code CLI, hay (D) Kết hợp nhiều nguồn?"*
- **Chủ nhân thao tác:**
  - Mở file `.env` ngay trong thư mục gốc của repo bằng Notepad / VS Code và điền đúng các dòng tương ứng trong **[Mục 3](#3-cấu-hình-env-theo-4-kịch-bản-thực-tế)** (không cần gửi key lên chat).
  - Nếu chọn **Codex CLI** hoặc **Claude Code CLI**, Chủ nhân chạy `codex login` / `claude login` một lần trên terminal để xác thực OAuth.
  - Nếu chọn **GitHub Autopilot / PR**, Chủ nhân chạy `gh auth login`.
- **Cách AI xác minh:**
  - Khởi động lại server (`npm start`) nếu `.env` vừa thay đổi.
  - Chạy `npm run test-pools` (nếu có API Pool) và kiểm tra `GET /api/providers` — báo cho Chủ nhân rõ provider nào đã `available: true`.

---

### Bước 3 — Mở và làm quen 4 giao diện chính trên trình duyệt
- **Mục tiêu:** Chủ nhân nhìn thấy và điều khiển được văn phòng AI trực quan.
- **AI gửi Chủ nhân đúng 4 địa chỉ sau** (mặc định trên máy cục bộ `127.0.0.1:4800`):

| Giao diện | URL mặc định | Chủ nhân dùng để làm gì |
|---|---|---|
| **1. Control Dashboard** | `http://127.0.0.1:4800/` | Quản lý Projects, đội ngũ Agents, danh sách Tasks, Quota Guardian (hạn mức & giờ reset), API Pools, Autopilot, MCP |
| **2. Communication Hub** | `http://127.0.0.1:4800/communication` | Nhắn tin trực tiếp với nhiều agent (hỗ trợ tiếng Việt / tiếng Anh), xem ảnh/video/log nghiệm thu (Artifacts), duyệt hoặc yêu cầu sửa |
| **3. 3D Office View** | `http://127.0.0.1:4800/3d` | Không gian văn phòng 3D theo dõi trạng thái làm việc / nghỉ / hội thoại của từng agent theo thời gian thực |
| **4. Hub Login** *(khi bật Auth)* | `http://127.0.0.1:4800/hub-login.html` | Đăng nhập bảo mật cho Communication Hub (dùng token trong `data/.owner-token` hoặc mật khẩu đã đặt) |

---

### Bước 4 — Gắn dự án thật đầu tiên & điều chỉnh nhân sự Agent
- **Mục tiêu:** Cho AI Office biết thư mục mã nguồn thật của Chủ nhân thay vì thư mục mẫu `workspaces/demo`.
- **Chủ nhân thao tác (chọn 1 trong 2 cách):**
  - **Cách 1 (Trên Web Dashboard):** Vào tab **Projects** → bấm **Add Project** → nhập:
    - *Tên dự án* (ví dụ: `MyApp`)
    - *Workspace Path*: đường dẫn tuyệt đối tới thư mục mã nguồn trên máy (ví dụ `D:\Projects\MyApp` hoặc `/home/user/projects/myapp`)
    - *Repo URL* *(tùy chọn)*: `https://github.com/<user>/<repo>` (nếu muốn gắn GitHub Issues/PR)
  - **Cách 2 (Nhờ AI làm hộ):** Chủ nhân chỉ cần gửi đường dẫn thư mục dự án, AI gọi `POST /api/projects` và `set_active_project` giúp ngay.
- **Chỉnh đội ngũ Agent theo phần cứng & gói đang có:**
  - Vào tab **Agents** → bấm vào từng agent (`dev`, `reviewer`, `pm`, `researcher`, `local-coder`...) để đổi `Provider`, `Model`, `Base URL` hoặc `Permission Mode`:
    - `plan`: chỉ đọc (an toàn tuyệt đối cho **Reviewer** / kiểm toán).
    - `default`: hỏi xác nhận Chủ nhân trước thao tác ghi/lệnh nguy hiểm.
    - `acceptEdits`: tự sửa file nhưng hỏi trước lệnh shell nhạy cảm.
    - `bypassPermissions`: chạy tự chủ hoàn toàn (chỉ nên bật cho `dev` trên nhánh/worktree cô lập).

---

### Bước 5 — Chạy bài kiểm tra giao việc thực tế đầu tiên (Smoke Test)
- **Mục tiêu:** Kiểm chứng toàn bộ luồng giao việc → chạy tool → báo cáo kết quả → ghi nhận quota/chi phí.
- **AI hướng dẫn Chủ nhân thử 1 task an toàn (chỉ đọc):**
  1. Trên Dashboard → tab **Tasks** → **New Task**:
     - Chọn Project vừa gắn.
     - Chọn Agent (ví dụ `researcher`, `reviewer` hoặc `auto` để thử **Smart Complexity Router**).
     - Nhập prompt mẫu: *"Đọc cấu trúc thư mục dự án và tóm tắt ngắn gọn kiến trúc chính, không chỉnh sửa bất kỳ file nào."*
  2. Quan sát:
     - Log công cụ chạy trực tiếp trên thẻ Task và trong **3D Office**.
     - Thanh tiến trình hạn mức trên **Quota Guardian** và bảng chi phí ước tính tại tab **Usage**.
     - Trạng thái hoàn thành (`done`) và danh sách file đã đọc/tạo.

---

### Bước 6 — Kết nối AI bên ngoài qua Built-in Remote MCP Bridge (tùy chọn nâng cao)
- **Mục tiêu:** Cho phép **Antigravity, Claude Desktop, Cursor, Codex, hoặc ChatGPT** điều khiển trực tiếp AI Office (nhận việc, báo tiến độ, đọc/sửa file trong project, nhắn tin Communication Hub).
- **Kết nối cục bộ (cùng máy tính):**
  1. Lấy đường dẫn MCP Endpoint:
     ```text
     http://127.0.0.1:4800/mcp/<nội_dung_file_data/.mcp-token>
     ```
  2. Thêm vào cấu hình MCP client của Chủ nhân (ví dụ `mcp_config.json` của Antigravity / Claude Desktop / Cursor):
     ```json
     {
       "mcpServers": {
         "ai-office-2": {
           "url": "http://127.0.0.1:4800/mcp/<DÁN_TOKEN_TỪ_data/.mcp-token>"
         }
       }
     }
     ```
- **Kết nối từ xa qua Internet an toàn (Tailscale Serve / Funnel):**
  1. **Bắt buộc đặt mật khẩu trước trong `.env`:**
     ```env
     HOST=127.0.0.1
     ALLOW_TAILSCALE=1
     DASHBOARD_USER=admin
     DASHBOARD_PASSWORD=<đặt-mật-khẩu-mạnh>
     MCP_BRIDGE_ENABLED=1
     ```
  2. Khởi động lại server.
  3. Để xem Dashboard nội bộ trong mạng riêng Tailscale (Tailnet): `start-windows.bat` tự chạy `tailscale serve --bg --https=8444 4800`.
  4. Để phơi bày **duy nhất đường dẫn `/mcp`** ra HTTPS công khai cho ChatGPT/Claude Web & Mobile: chạy `enable-mcp-funnel.bat` (Windows) hoặc `npm run mcp-funnel`. Script chỉ mở đúng `/mcp`, giữ kín hoàn toàn Dashboard.

---

### Bước 7 — Vận hành hằng ngày & Checklist bàn giao cho Chủ nhân
- **Bật/tắt văn phòng:** Mở bằng `start-windows.bat` (Windows) hoặc `./start.sh` / `npm start`; tắt sạch bằng `Ctrl+C` (server có graceful shutdown giữ nguyên DB SQLite).
- **Theo dõi hạn mức (Quota Guardian):** Mở Dashboard → mục **Quota Guardian** để xem % hạn mức 5h / tuần và giờ reset. Khi 1 pool chạm ngưỡng giữ (`HOLD`), hệ thống tự chuyển việc sang agent/pool khác hoặc tạm giữ đến giờ reset.
- **Phối hợp nhiều AI bằng External Worker:** Nếu Chủ nhân có thêm tài khoản AI chạy ở máy khác hoặc trong WSL2, đăng ký agent với `provider: "external-worker"` rồi cho worker đó chạy vòng lặp `office_worker_wait` → `office_worker_claim` → `office_worker_progress` → `office_worker_complete`.
- **Sao lưu định kỳ:** Chỉ cần sao lưu thư mục `data/` (đặc biệt là `data/office.db` và `data/quota-guardian.json`) và file `.env` ở nơi bảo mật cá nhân (không push lên Git).

---

## 3. Cấu hình `.env` theo 4 kịch bản thực tế

Tất cả khóa bí mật nằm gọn trong `.env` (được `.gitignore` chặn tuyệt đối). Xem danh sách đầy đủ toàn bộ biến trong `.env.example`.

### Kịch bản A — Chạy 100% Local miễn phí ($0, LM Studio hoặc Ollama)
```env
PORT=4800
HOST=127.0.0.1
LM_STUDIO_URL=http://127.0.0.1:1234/v1
LM_STUDIO_ON_DEMAND=1
LM_STUDIO_IDLE_UNLOAD_SEC=120
SMART_ROUTER_PREFER_LOCAL=1
TOKEN_SAVER_MODE=1
```
*(Nếu dùng Ollama thay cho LM Studio, đặt `LM_STUDIO_URL=http://127.0.0.1:11434/v1` và `LM_STUDIO_ON_DEMAND=0`.)*

### Kịch bản B — Dùng Cloud API & Multi-Key API Pools (tự xoay vòng & failover)
```env
# API Key trực tiếp (chỉ điền hãng bạn có)
OPENAI_API_KEY=sk-...
ANTHROPIC_API_KEY=sk-ant-...
GEMINI_API_KEY=AIza...

# Hoặc cấu hình 1..N Pool tự sinh agent pool-1, pool-2...
API_POOL_1_NAME=Primary Pool
API_POOL_1_URL=https://api.openai.com/v1
API_POOL_1_KEY=sk-key1,sk-key2
API_POOL_1_MODELS=gpt-4.1-mini,gpt-5.4
API_POOL_1_PROVIDER=openai-agent
API_POOL_1_MAX_DAILY_USD=2.00

# Trần bảo vệ chi phí cho từng task
MAX_TASK_TOKENS=200000
MAX_TASK_COST_USD=0.50
```
Kiểm tra pool trước khi chạy thật: `npm run test-pools`.

### Kịch bản C — Dùng gói thuê bao Codex CLI & Claude Code CLI
```env
# Codex CLI (cần chạy `codex login` trước)
# Nếu chạy nhiều tài khoản Codex tách biệt, đặt thư mục chứa codex-0, codex-1...
# CODEX_HOMES_DIR=D:\CodexHomes
CODEX_WINDOWS_SANDBOX=unelevated

# Claude Code CLI (cần chạy `claude login` trước)
# Xem thêm docs/QUOTA_GUARDIAN_CLAUDE_SOURCE.md nếu muốn bật telemetry quota
```

### Kịch bản D — Kết nối External Peer Workers (Antigravity / Claude Desktop / WSL2)
```env
ANTIGRAVITY_PEER_ENABLED=1
MCP_BRIDGE_ENABLED=1
ALLOW_TAILSCALE=1
DASHBOARD_USER=admin
DASHBOARD_PASSWORD=<mat-khau-manh>
```

---

## 4. Tổng quan kiến trúc & Kiểm kê toàn bộ mã nguồn

**AI Office 2.0** là hệ thống điều phối đa tác tử AI ưu tiên chạy cục bộ (**Local-First Multi-Agent Orchestrator**), xây dựng bằng **TypeScript + Node.js >= 22.13 + Express 5 + WebSocket + built-in `node:sqlite`**:

1. **Đa nhà cung cấp đồng nhất:** Local LLM (LM Studio tự nạp/xả VRAM on-demand, Ollama, llama.cpp), Codex CLI (`@openai/codex-sdk`), Claude Code CLI (`@anthropic-ai/claude-agent-sdk`), Cloud API (OpenAI / Anthropic / Gemini), **Multi-Key API Pools** và **External Peer Workers** (`external-worker`).
2. **Quản trị ngang hàng phi tập trung (Decentralized Peer-to-Peer Governance):** Vai trò động theo từng task (`Initiator`, `Implementer`, `Reviewer`, `Coordinator`, `Integrator`, `Verifier`, `Recovery Agent`), khóa worktree/integration bằng lease có fencing token, giới hạn độ sâu ủy quyền (`MAX_DELEGATION_DEPTH`), checkpoint và tự động bàn giao/failover.
3. **Quota Guardian & Smart Complexity Router:** Polling hạn mức bất đồng bộ có giới hạn đồng thời (không làm treo Dashboard), tự động cooldown/failover/recovery theo cửa sổ reset, hỗ trợ chế độ `UNMANAGED` theo từng pool và định tuyến thông minh `agentId="auto"`.
4. **Communication Hub & Artifact Store:** Hội thoại đa agent (EN/VI), đính kèm media/log/artifact có kiểm tra hash và chính sách dọn dẹp.
5. **Token Economy (`TOKEN_SAVER_MODE`):** Nén tool output cũ trong vòng lặp dài, chặn đọc lặp và giới hạn token + USD theo từng task.
6. **Built-in Remote MCP Bridge (36 tools):** Biến AI Office thành MCP server ngay tại `/mcp/<token>`.
7. **Continuous Development & GitHub Autopilot:** Quét GitHub Issues gắn nhãn `ready-for-office`, điều phối thực thi, báo cáo kết quả và thông báo đẩy (ntfy.sh / Discord / Telegram).
8. **Static Read-Only 3D Live Viewer (tùy chọn):** Đóng gói bản xem chỉ-đọc lọc bí mật và mã hóa AES-256-GCM (`LIVE_VIEWER_SYNC_ENABLED=false` mặc định).

### 4.1. Cấu trúc thư mục gốc
| Đường dẫn | Vai trò |
|---|---|
| `src/` | Toàn bộ mã nguồn backend TypeScript (53 modules) |
| `public/` | Giao diện Web Dashboard, Communication Hub, Hub Login, 3D Office (37 files) |
| `scripts/` | Bộ kiểm thử tự động, benchmark, tạo team, bật MCP funnel, telemetry (37 files) |
| `docs/` | Tài liệu thiết kế Governance, Orchestration, Quota Guardian, Hub, Live Viewer |
| `data/` | Thư mục runtime sạch (chỉ có `.gitkeep`; tự sinh `office.db` & `.*-token` khi chạy) |
| `workspaces/demo/` | Thư mục dự án mẫu mặc định cho lần khởi chạy đầu tiên |
| `office.config.json` | Cấu hình khởi tạo mặc định: 5 phòng ban, 1 project mẫu, 10 agent khởi đầu |
| `pricing.json` | Bảng đơn giá ước tính theo model cho Token Economy & Usage |
| `.env.example` | Mẫu biến môi trường đầy đủ, 0 bí mật thật |
| `package.json` / `package-lock.json` | Khai báo dependencies & 33 npm scripts |
| `start-windows.bat` / `start.sh` | Bộ khởi chạy nhanh cho Windows / Linux / macOS |
| `enable-mcp-funnel.bat` | Bật HTTPS công khai **chỉ riêng `/mcp`** qua Tailscale Funnel trên Windows |

### 4.2. Kiểm kê Backend (`src/` — 53 modules)
- **Lõi máy chủ, CSDL & Tools:** `server.ts`, `office.ts`, `db.ts`, `types.ts`, `tools.ts`, `attachments.ts`, `log.ts`
- **Adapters & Tối ưu tài nguyên:** `providers.ts`, `adapters/common.ts`, `adapters/codex.ts`, `adapters/claudeCode.ts`, `adapters/toolAgent.ts`, `adapters/chat.ts`, `adapters/externalWorker.ts`, `adapters/muse.ts`, `apiPools.ts`, `lmsManager.ts`, `localCoderCommandTracker.ts`, `modelRouter.ts`, `tokenSaver.ts`, `pricing.ts`
- **Quản trị phi tập trung (`src/orchestration/`):** `types.ts`, `store.ts`, `engine.ts`, `officeBridge.ts`, `reconciler.ts`, `github.ts`, `parse.ts`, `clock.ts`
- **Quota Guardian, Autopilot & Continuous Dev:** `quotaGuardian.ts`, `quotaCheck.ts`, `externalClaims.ts`, `autopilot.ts`, `continuousDevelopment.ts`, `continuousPolicy.ts`, `crossDevelopment.ts`, `crossDevelopmentOrchestrator.ts`, `observer.ts`
- **Communication Hub, Artifacts, Security & MCP:** `communicationHub.ts`, `communicationRoutes.ts`, `communicationSocket.ts`, `hubArtifacts.ts`, `hubArtifactRoutes.ts`, `hubFeedback.ts`, `hubRuntime.ts`, `hubSecurity.ts`, `hubSecurityRoutes.ts`, `mcp.ts`, `mcpBridge.ts`, `hubScopedMcp.ts`
- **Static Read-Only 3D Live Viewer:** `liveViewer.ts`, `liveViewerSync.ts`, `viewerLocal.ts`

### 4.3. Đội ngũ Agent mặc định (`office.config.json`)
| Agent ID | Phòng ban | Provider mặc định | Quyền (`permissionMode`) | Vai trò |
|---|---|---|---|---|
| `pm` | `management` | `local-openai` | `acceptEdits` | Điều phối yêu cầu, chia nhỏ công việc & tổng hợp |
| `dev` | `engineering` | `codex` | `bypassPermissions` | Lập trình viên chính (đọc/sửa code, chạy lệnh, git/PR) |
| `reviewer` | `engineering` | `local-openai` | `plan` (chỉ đọc) | Kiểm duyệt mã nguồn độc lập, không sửa file |
| `local-coder` | `engineering` | `local-openai` (`127.0.0.1:1234/v1`) | `bypassPermissions` | Code & test cục bộ; fallback sang `dev-api` |
| `local-reviewer` | `engineering` | `local-openai` (`127.0.0.1:1234/v1`) | `plan` (chỉ đọc) | Soi diff cục bộ chỉ đọc |
| `researcher` | `research` | `local-openai` | `acceptEdits` | Nghiên cứu tài liệu, tổng hợp dẫn chứng |
| `creative` | `creative` | `local-openai` | `acceptEdits` | Soạn nội dung, UX copy, brief sáng tạo |
| `assistant` | `creative` | `local-openai` | `default` | Trợ lý đa năng |
| `neon-cloud` | `engineering` | `external-worker` | `bypassPermissions` | External peer worker nhận việc qua API/MCP |
| `neon-cloud-2` | `engineering` | `external-worker` | `bypassPermissions` | External peer worker dự phòng |

*(Bật `ANTIGRAVITY_PEER_ENABLED=1` để tự seed thêm agent `neon`; cấu hình `API_POOL_1..N_*` trong `.env` để tự sinh thêm `pool-1..N`.)*

---

## 5. Tài liệu REST API & Built-in Remote MCP Bridge (36 Tools)

### 5.1. Xác thực REST API
Mọi yêu cầu tới `/api/*` (ngoại trừ `GET /health`) cần gửi kèm header:
```http
X-Office-Token: <nội dung file data/.office-token>
```

### 5.2. Các REST Endpoints cốt lõi
| Nhóm | Method & Endpoint | Mục đích |
|---|---|---|
| **Hệ thống** | `GET /health`, `GET /api/state`, `GET /api/providers`, `GET /api/usage` | Kiểm tra sống, trạng thái tổng thể, provider khả dụng, thống kê chi phí |
| **Projects** | `GET/POST /api/projects`, `PATCH/DELETE /api/projects/:id`, `GET /api/projects/:id/files` | Quản lý và duyệt file dự án |
| **Agents** | `GET/POST /api/agents`, `PATCH/DELETE /api/agents/:id`, `POST /api/agents/:id/stop\|reset\|clear-cooldown` | Quản lý agent, dừng tác vụ, gỡ cooldown |
| **Tasks** | `GET/POST /api/tasks`, `GET /api/tasks/:id`, `POST /api/tasks/:id/pause\|resume\|cancel\|retry\|accept` | Giao việc, theo dõi, tạm dừng, hủy, chạy lại hoặc nghiệm thu |
| **External Worker** | `GET /api/external-worker/inbox?agentId=<id>` | Kiểm tra danh sách task chờ nhận |
| | `POST /api/external-worker/claim` | Body: `{"agentId":"...","taskId":"..."}` |
| | `POST /api/external-worker/tasks/:id/progress` | Body: `{"agentId":"...","message":"..."}` *(tên trường là `message`)* |
| | `POST /api/external-worker/tasks/:id/complete` | Body: `{"agentId":"...","status":"done"\|"failed","result":"...","outputFiles":["..."]}` |
| **Communication Hub** | `GET /api/communication/feed`, `GET /api/communication/inbox`, `POST /api/communication/messages`, `GET /api/communication/context` | Đọc luồng hội thoại, gửi tin nhắn đa agent và nạp ngữ cảnh |
| **Artifacts** | `GET /api/communication/artifacts`, `POST /api/communication/artifacts/upload\|register\|external`, `POST /api/communication/artifacts/:id/verify` | Lưu trữ, đăng ký và xác minh hash bằng chứng nghiệm thu |
| **Quota Guardian** | `GET /api/quota-guardian`, `POST /api/quota-guardian/poll`, `POST /api/quota-guardian/override`, `POST /api/quota-guardian/config` | Xem hạn mức, ép cập nhật, đặt chế độ `UNMANAGED` hoặc override |
| **Autopilot & GitHub** | `GET/POST /api/autopilot`, `POST /api/autopilot/poll`, `GET /api/github/issues`, `POST /api/github/dispatch-issue` | Điều khiển quét và giao task từ GitHub Issues |

### 5.3. Built-in Remote MCP Bridge (36 Tools tại `/mcp/<MCP_TOKEN>`)
- **Điều phối Office & Tasks (15 tools):** `office_status`, `office_list_tasks`, `office_get_task`, `office_route_task`, `office_assign_task`, `office_retry_task`, `office_clear_cooldown`, `office_worker_inbox`, `office_worker_claim`, `office_worker_progress`, `office_worker_complete`, `office_worker_wait`, `office_shift_control`, `office_continuous_status`, `office_continuous_control`.
- **Communication Hub & Artifacts (6 tools):** `office_communication_feed`, `office_communication_send`, `office_communication_inbox`, `office_artifact_register`, `office_artifact_external`, `office_artifact_list`.
- **Workspace & Files (8 tools):** `list_projects`, `set_active_project`, `list_files`, `read_file`, `write_file`, `edit_file`, `search_files`, `run_command`.
- **Git & GitHub (7 tools):** `git_status`, `git_diff`, `git_log`, `git_commit`, `github_list_issues`, `github_comment_issue`, `github_create_pr`.

---

## 6. Lệnh kiểm chứng chất lượng & Tài liệu chuyên sâu

```bash
npm run typecheck          # Kiểm tra kiểu TypeScript toàn dự án
npm run test:functional    # Bộ kiểm thử chức năng cốt lõi
npm run test:hub           # Bộ kiểm thử tổng hợp Hub, Artifacts, Security, Orchestration, Governance, Quota
npm run test:governance    # Kiểm thử quản trị phi tập trung, fenced leases & failover (Tests A–J)
npm run test:quota-check   # Kiểm thử Quota Guardian & quota parsers
npm run test-pools         # Kiểm tra kết nối các API Pool khai báo trong .env
npm run viewer:build       # Đóng gói bản Static 3D Live Viewer
npm run test:viewer        # Kiểm thử mã hóa & giao diện Live Viewer
npm run dev                # Chạy dev mode (tự reload khi chỉnh src/)
```

### Tài liệu chuyên sâu trong `docs/`
- `docs/DECENTRALIZED_AGENT_GOVERNANCE.md` — Quy chế quản trị ngang hàng, dynamic roles, fenced leases, failover.
- `docs/ORCHESTRATION.md` & `docs/ORCHESTRATION_AGENT_GUIDE.md` — Hướng dẫn workflow & giao thức cho agent.
- `docs/COMMUNICATION_HUB.md` & `docs/communication-hub/RELEASE.md` — Kiến trúc và vận hành Communication Hub & Artifacts.
- `docs/QUOTA_GUARDIAN.md` & `docs/QUOTA_GUARDIAN_CLAUDE_SOURCE.md` — Cơ chế đo quota và bảo vệ hạn mức.
- `docs/CLAUDE_CONTINUOUS.md` — Chế độ phát triển liên tục.
- `docs/CORE_SKILLS.md` — Bộ quy tắc/kỹ năng lõi chia sẻ cho agent.
- `docs/viewer-live.md` — Hướng dẫn Static 3D Live Viewer mã hóa AES-256-GCM.

---

## 7. Bảo mật, Sao lưu, Reset sạch & Xử lý sự cố

### Bảo mật & Reset sạch
- **Không bao giờ commit** `.env`, `data/*.db`, `data/.*-token`, `data/quota-guardian.json`, hoặc log thật (`.gitignore` đã chặn sẵn).
- **Sao lưu:** Copy thư mục `data/` khi đã tắt server để giữ nguyên lịch sử dự án, agent và task.
- **Reset về trạng thái trắng ban đầu:** Tắt server → xóa toàn bộ file bên trong `data/` (giữ lại `data/.gitkeep`) → chạy lại `npm start` để tạo mới database và bộ token sạch.

### Bảng xử lý sự cố thường gặp
| Triệu chứng | Nguyên nhân & Cách xử lý nhanh |
|---|---|
| Cổng `4800` đã bị chiếm (`EADDRINUSE`) | Đổi `PORT=4801` trong `.env` (hoặc tắt tiến trình đang giữ cổng `4800`) rồi chạy lại `npm start`. |
| Lỗi không tìm thấy `node:sqlite` | Node.js dưới phiên bản `22.13`. Nâng cấp lên **Node.js 22.13+ LTS**. |
| `401 Unauthorized` khi gọi `/api/*` | Thiếu hoặc sai header `X-Office-Token`. Đọc lại nội dung mới nhất trong `data/.office-token`. |
| Local agent không nối được `127.0.0.1:1234` | LM Studio chưa bật Local Server (cổng `1234`), hoặc bạn đang dùng Ollama (cổng `11434`) — cập nhật `LM_STUDIO_URL` / `baseUrl`. |
| Codex CLI lỗi sandbox trên Windows | Đặt `CODEX_WINDOWS_SANDBOX=unelevated` trong `.env` (hoặc `CODEX_SANDBOX_MODE=danger-full-access` nếu NTFS ACL chặn `workspace-write`). |
| Chạy test mà không muốn đụng server đang chạy | Chạy kèm biến môi trường `PORT=4899` hoặc dùng thư mục `DB_PATH` tạm tách biệt. |

---

## Giấy phép
Phát hành theo giấy phép **MIT** (xem `LICENSE` và `THIRD_PARTY_NOTICES.md`).
