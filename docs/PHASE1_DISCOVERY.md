# Phase 1 — Discovery & Architecture Decision

## 1. Environment Inventory (Actual Findings)

| Component | Status | Observed Version / Detail |
|---|---|---|
| Host OS (Execution VM) | Linux Ubuntu 24.04.5 LTS | `x86_64`, 2 vCPU, 7.8 GiB RAM (7.4 GiB free), 85 GB disk, no GPU. Target deployment also supports Windows 10/11 natively via 1-click `.bat` launcher. |
| Node.js / npm / pnpm | Installed | Node `v22.23.5` (built-in `node:sqlite`), npm `12.2.2`, pnpm `12.21.0` |
| Python / pip | Installed | Python `3.12.16`, pip `26.3` |
| Git / GitHub CLI | Installed | Git `2.56.1`, `gh 2.103.3` (authenticated) |
| Docker | CLI only | Docker CLI `29.10.0`; daemon not running in VM |
| Ollama / LM Studio | Not pre-installed | Provisioned real local GGUF runtime (`llama.cpp` `llama-server` b12602 + `Qwen2.5-1.5B-Instruct-Q4_K_M.gguf`) serving OpenAI-compatible API on `http://127.0.0.1:1234/v1` (same protocol/port as LM Studio on Windows) |
| Claude Code / OpenAI Codex / Antigravity CLI | Not installed on VM | Adapters included for when run on Windows with official authenticated CLIs; no unauthorized `agy` wrapping or OAuth proxying |
| Paid Cloud API Keys | None in env | No `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or `GEMINI_API_KEY` set; first usable version runs 100% locally at \$0 API cost |
| Legacy AI Office 1.2 (`127.0.0.1:7788`) | Not present | Checked running ports, workspace, and GitHub repositories (`lavievn/AI-office-2` initialized empty). No legacy files touched or overwritten. |

## 2. Mandatory Reference Repository Evaluation

| Repository | Stack & License | Real Execution vs Simulation | Strengths | Limitations / Gaps |
|---|---|---|---|---|
| **Gaurav2693/ai-office** | React 19 + Three.js + Vite 8 (MIT) | **Simulation only** ("No backend. No API calls") | Polished isometric 3D diorama & lighting | Zero backend, zero real agents, zero tool execution |
| **dykyi-roman/office-ai** | Tauri v2 + Rust + Svelte 5 + PixiJS (MIT) | **Passive observer only** (OS process scanner + log tailer + Chrome extension) | Zero-intrusion live monitoring of external CLIs/browser chats | Cannot dispatch tasks, no agent runtime, no LM Studio/API execution, requires Rust/Tauri native build |
| **arxdsilva/agent-office** | Electron 44 + TypeScript monorepo + Fastify + Three.js + Blender LFS (MIT, 329 MB) | **Real orchestrator for external CLIs** (Claude Code, Codex, Cursor, Gemini CLI, Copilot) | Hexagonal architecture, shared project memory with approval, local MCP server, Harness Builder, cross-provider handoffs | Heavy Electron desktop app (329 MB LFS), no built-in local LLM (LM Studio/Ollama/GGUF) tool-calling runtime, relies on external logged-in CLIs |
| **linhvvn/ai-office** | Node 22 + Express 5 + WebSocket + `node:sqlite` + Three.js (MIT, 783 KB) | **Real local web-based AI Office** (Claude Agent SDK, Codex SDK, Anthropic/OpenAI APIs) | Lightweight, zero native compile (`node:sqlite`), Windows 1-click `.bat`, task queue, concurrency limits, permission approval gate, multi-agent delegation (`assign_task` / `@giao`), cost tracking, restart recovery, 3D office | Chat API adapters have no tool use; no LM Studio/Ollama/Gemini provider; no Projects management; no task dependencies/retry/pause; 3D-first UI rather than practical control dashboard; no general MCP client or GitHub Issues bridge |

## 3. Additional Open-Source Candidates Evaluated

- **Open WebUI**: Excellent local chat UI for Ollama/OpenAI, but single-user chat-centric — lacks multi-project workspaces, multi-agent task queue, permissions, and review workflows.
- **LibreChat**: Strong multi-provider chat + MCP support, but requires MongoDB + Meilisearch + Docker; heavy for lightweight Windows personal use.
- **OpenHands**: Capable coding agent, but heavily Docker-sandbox dependent (high RAM/CPU overhead on Windows).
- **n8n / Flowise / Dify**: Visual workflow DAG tools (Dify requires Docker + Postgres + Redis + Vector DB); not a lightweight local developer AI Office.

## 4. Architecture Comparison & Final Selection

- **Option A (Use one OSS repo unmodified, config only):** Rejected — `linhvvn/ai-office` lacks local GGUF/LM Studio/Ollama tool-calling agents, Projects, task dependencies/retry, and a control dashboard; `arxdsilva/agent-office` requires Electron and logged-in external CLIs with no local LLM tool runtime.
- **Option B (SELECTED — Foundation + Modular Extensions):** Adopt **`linhvvn/ai-office` (MIT)** as the core runtime (Node 22 + Express 5 + WS + `node:sqlite` + Claude Code / Codex / Chat adapters + 3D view) and extend it modularly with:
  1. **Universal Workspace Tool-Calling Adapter (`src/adapters/toolAgent.ts` + `src/tools.ts`)**: Real multi-step tool use (`list_files`, `read_file`, `write_file`, `edit_file`, `search_files`, `run_command`, `git_*`, `github_*`, `delegate_task`, `mcp_*`) for **LM Studio / llama.cpp GGUF**, **Ollama**, **Google Gemini API**, **OpenAI API**, and **Anthropic API** — workspace-jailed and permission-gated.
  2. **Projects & Multi-Agent Task Engine (`src/db.ts` + `src/office.ts`)**: Multi-project workspaces, task dependencies (`dependsOn`), pause/resume/cancel/retry, automatic Code Reviewer handoff pipeline, user acceptance (`accepted`), and restart persistence.
  3. **Live Provider Diagnostics & MCP Client (`src/providers.ts` + `src/mcp.ts`)**: Real health probes for local endpoints, cloud API keys, official CLIs, and `@modelcontextprotocol/sdk` servers; clear distinction between Subscription CLIs, API Keys, and Local Endpoints.
  4. **Practical Web Control Dashboard (`public/index.html` + `public/js/dashboard.js`)**: Sidebar navigation (`Overview`, `Projects`, `Agents`, `Tasks`, `Settings`, plus `3D Office` at `/3d`).
  5. **Antigravity Compliance**: Zero `agy` wrapping or OAuth proxying; Neon works natively in official Antigravity and coordinates via GitHub Issues / PRs / project task docs.
- **Option C (Combine Gaurav + Dykyi + Arxdsilva):** Rejected — merging React + Rust/Tauri/Svelte + Electron/Blender creates severe build and maintenance overhead without benefit over Option B.
