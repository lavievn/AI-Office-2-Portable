# Office core coding rules

Petrichor assembles the compact `coreCodingRules` string in `src/adapters/common.ts`. It embeds Karpathy's four coding principles plus the Peer-to-Peer Autonomous Governance baseline (see [DECENTRALIZED_AGENT_GOVERNANCE.md](./DECENTRALIZED_AGENT_GOVERNANCE.md)) into the first Office-managed request or claimed worker packet on every project, even in an empty workspace and with token saving disabled. Project governance, Owner scope and safety remain authoritative. For R16 and Hybrid 2.5D, canonical GDD, DEC and Owner acceptance govern product behavior. A renderer port preserves that behavior. For Office engineering, acceptance comes from the requested workflow and the existing provider contract.

## Inventory and activation

| Agent | Profile or transport | Where the rule becomes available |
|---|---|---|
| codex-0 | `<codex-homes-dir>\codex-0` | First Codex SDK thread input |
| codex-1 | `<codex-homes-dir>\codex-1` | First Codex SDK thread input |
| codex-2 | `<codex-homes-dir>\codex-2` | First Codex SDK thread input |
| assistant | Office local OpenAI-compatible endpoint | System message |
| claude-cli | Claude Code SDK, Windows user `.claude` | Claude Code preset append |
| neon | Windows Antigravity, user `.gemini` | Claimed job prompt or active job packet |
| neon-2 | WSL distro `neon-2`, default user home | Same job packet |
| neon-3 | WSL distro `neon-3`, default user home | Same job packet |
| neon-4 | WSL distro `neon-3`, `/home/admin1/.neon4-home` | Same job packet |
| neon-cloud | WSL distro `neon-4`, default user home | Same job packet |
| claude-desktop | Interactive Claude Desktop, Windows user `AppData\Roaming\Claude` | In the next authorized Office conversation, use `office_worker_claim` with the Desktop agent ID and task ID. Read `job.prompt` before acting. |
| New agents | Existing provider adapter | Native adapters inherit `officeBrief`. External workers consume `job.prompt`, including its prefix, through MCP, REST or the active inbox mirror. |

The roster and WSL mappings come from the Office registry and `src/quotaGuardian.ts`. WSL home entries above describe configured targets. For a disconnected WSL launcher forwarding a task by file, pass the complete claimed packet. The task title, raw task record and queue preview precede session assembly. A standalone client opened outside Office requires the corresponding Office handoff to receive the rule. Already-open conversations retain their prior context.

Other native provider routes using the same brief include Ollama, Gemini, OpenAI and Anthropic tool agents, the two chat adapters and Muse. An observer has no execution prompt. When adding an adapter, check its actual SDK request or external packet for one copy of the canonical rule. Keep project and personal instructions in their existing locations.

R16 and 25D retain their optional full `.agents/skills/karpathy-guidelines/SKILL.md`, game rules, art, save, Unity build and scripting skills. R16 also has its game UI/UX skill. Codex profiles retain the system skills, art and sprite tools, lesson and memory skills, and profile-specific Windows automation. Windows Neon retains its plugin rules in `%USERPROFILE%\.gemini\config\plugins\neon\rules\AGENTS.md`. The Office brief supplies the always-on coding skill independently of those catalogs.

## Provenance

The four principles are Think Before Coding, Simplicity First, Surgical Changes and Goal-Driven Execution. The plugin credits forrestchang and attributes the underlying observations to Andrej Karpathy. The pinned README, skill frontmatter and plugin manifest declare MIT. The complete pinned tree has no standalone LICENSE or copyright notice. The Office rule uses original wording and the local governance requirements. No upstream source, installer or hook is vendored. [Pinned source tree](https://github.com/multica-ai/andrej-karpathy-skills/tree/2c606141936f1eeef17fa3043a72095b4765b9c2)

| Object | Digest |
|---|---|
| Commit | `2c606141936f1eeef17fa3043a72095b4765b9c2` |
| Root Git tree | `02718e4654045f25a518093899502c8ee932eaf1` |
| Skill Git blob | `6a62d0441753157ca6ca50479e490c2948033adb` |
| Original skill bytes, SHA-256 | `6e22cc54cb02a5e98ae42d06d9d7292db0c1b43894831b32879beb0166b2aea7` |
| Assembled Office block, UTF-8 SHA-256 | `69b770352962074a5f3eb5449b39236f032086ebe511e15fce98fe9cc8e1533c` |

## Verification, rollout and rollback

Run `node --experimental-test-module-mocks --test scripts/core-skills.test.mjs` with the Office dependencies installed. The test captures the first SDK payload or claimed job and mirror for each registered agent across the R16, 25D and Office fixtures, plus a new worker ID. SDK transports and database access are stubbed. Passing establishes prompt assembly in that checkout. Live process activation and model behavior require separate evidence.

For task `e202be1d`, the listening process on port 4800 ran from `<petrichor-root>`, branch `integration/comm-hub-20261212`, baseline `c1620275f092d0599342ea5f62eec53fbc9d01c7`. The D-drive Office checkout is a separate repository instance. The isolated review checkout retains the baseline and feature commit.

After independent review, apply only the approved commit to the production integration branch after checking HEAD, the index and affected paths. Coordinate service activation with the operator and active task owners. Use a natural new task or an offline capture to distinguish assembled instructions from observed behavior. Keep quota-held agents idle. For rollback, revert the integration commit, coordinate reloading the previous service code, and use a fresh Office session or claim. Existing session history is retained.

## Astra skills (Owner, 2026-12-20)

The 16 `skills/astra-*` guides (upstream `51bodila/101-percent-of-astra-6.3@9a169a7`) target GPT-6.3 Astra. Only the Astra team receives them: Nhắng (`nhang`) and its sub-agents, which always run astra 6.3 ultra with no quota limit. `codingRulesFor(agentId)` in `src/adapters/common.ts` appends `astraSkillRules` for agents in `ASTRA_SKILL_AGENTS`; every other agent gets `coreCodingRules` only and keeps its own model-routing and quota rules.

`astra-pick-effort` is not sent, and model, effort, speed or quota advice inside any skill is ignored by the team. Nhắng edits code only, so `astra-verify-done` requires real output run by the executing agent (AGY). `astra-overnight` runs only when the Owner assigns it. `astra-retro` and `astra-tune-instructions` write `.proposed` files. `astra-security` is limited to review and threat models. `astra-motion` covers web, canvas and video motion; 3D game rig and animation follow the project SOP. `scripts/core-skills.test.mjs` asserts that only `nhang` receives the skills and that no agent receives `astra-pick-effort`.
