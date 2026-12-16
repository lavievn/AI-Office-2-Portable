# Third-Party Notices & Attribution

This project builds directly upon the following open-source foundation:

## linhvvn/ai-office (MIT License)
- Repository: https://github.com/linhvvn/ai-office
- Author: Linh (`linhvvn`)
- License: MIT
- Reused & extended components:
  - Express 5 + WebSocket + built-in `node:sqlite` server architecture
  - Claude Code (`@anthropic-ai/claude-agent-sdk`), OpenAI Codex (`@openai/codex-sdk`), Anthropic Messages, and OpenAI Responses adapters
  - Session observer (`src/observer.ts`), file attachments (`src/attachments.ts`), cost pricing (`src/pricing.ts`), file logging (`src/log.ts`)
  - Optional 3D Virtual Office visualization (`public/3d.html`, `public/js/scene/*`, `public/js/main.js`)

## Key Open-Source Runtime Dependencies
- Express, ws, Three.js, Zod, dotenv, OpenAI SDK, Anthropic SDK, Model Context Protocol SDK (`@modelcontextprotocol/sdk`)
- Local GGUF verification runtime: `llama.cpp` (MIT) + `Qwen2.5-1.5B-Instruct` (Apache-2.0)
