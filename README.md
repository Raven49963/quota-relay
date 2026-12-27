# Quota Relay

**Local-first, zero-telemetry multi-agent task relay** for Google Antigravity, OpenAI Codex CLI, Claude Code CLI, and OpenCode CLI — featuring 5-hour/weekly quota routing (including no-5h-cap plans such as ChatGPT Pro & Google Workspace), per-task model & reasoning effort selection, strongly constrained `.relay/` handoff contracts, zero-trust verification, and a 6-language side-pane MCP App dashboard.

---

## Install

### Install from GitHub via Antigravity CLI

```bash
agy plugin install https://github.com/Raven49963/quota-relay
```

### Prerequisites

- **Node.js >= 20** (zero runtime npm dependencies required — UI is pre-bundled)
- **Git**
- One or more locally authenticated coding CLIs: `agy` (Antigravity), `codex` (OpenAI Codex CLI), `claude` (Claude Code CLI), or `opencode` (OpenCode CLI)

---

## Features

- **Four Quota Models Supported**:
  1. **Dual Window (5h + Weekly)** — e.g. ChatGPT Plus, Google AI Pro/Ultra (enforces 5h safety floor & weekly floor with `resetsAt` sleep caching).
  2. **No 5h Cap · Weekly Only** — e.g. **ChatGPT Pro**, Business Premium, Antigravity Free/Plus (automatically bypasses 5h floor and carries continuous work seamlessly once 5h pools dip below threshold).
  3. **No 5h Cap · Shared / PAYG** — e.g. Google Workspace Team Standard/Premium, Workspace PAYG, GCP PAYG, or Unlimited Credits.
  4. **Passive 429 Cooldown** — Claude Code CLI & OpenCode CLI (never reads third-party credential files; auto-failover with cooldown on HTTP 429).
- **Per-Task Model & Reasoning Intensity Control**:
  - Pick exact models (e.g. `gemini-4-neon`, `claude-sonnet-5-5`, `gpt-5.5`, `opus`, `anthropic/claude-sonnet-4-6`, or custom ID) and effort levels (`low | medium | high | xhigh | max`) per atomic task.
  - Translates natively across CLIs (`--effort`, `-c model_reasoning_effort="..."`, `--variant`) with automatic safe clamping.
- **Four-Layer `.relay/` Contract & Zero-Trust Gatekeeper**:
  - `.relay/SPEC.md` (SHA-256 tamper-protected constitution)
  - `.relay/DECISIONS.jsonl` (append-only ADR ledger preventing cross-model "ping-pong refactoring")
  - `.relay/TASKS.json` (atomic task DAG with `allowed_paths` whitelist & independent `verify_cmds`)
  - `.relay/handoffs/turn-NNN.json` (CLI-enforced JSON Schema handoffs + deterministic 429 crash forensics)
- **6-Language Side-Pane Workbench (MCP App)**:
  - Instant cached open (`< 30ms`), Light/Dark host theme sync, built-in Manual tab, and live language switcher: **简体中文 · English · 日本語 · 한국어 · Español · Français**.
  - Full operations manual: [docs/USER_MANUAL.md](./docs/USER_MANUAL.md).

---

## Privacy, Security & Permissions Disclosure

- **Zero Telemetry / 100% Local**: No prompts, code, or quota metadata are ever sent to any third-party service. All state is stored locally in `<repo>/.relay/` and `~/.gemini/antigravity/quota-relay-data/`.
- **Credential Hygiene**: Never reads credentials belonging to other AI tools (such as `~/.claude/.credentials.json`) and never calls undocumented vendor web APIs. Each CLI runs under its own official local authentication.
- **ToS-Respectful Caching**: Non-forced background quota checks enforce a minimum 5-minute TTL floor and skip probing exhausted engines until `resetsAt`.
- **Opt-In Scheduling Only**: No background daemon is bundled or auto-enabled. Unattended runs are strictly opt-in via Antigravity Automations or OS schedulers (`schtasks` / `cron`).

---

## CLI Quick Reference

```bash
# Check live quotas across installed engines (0 LLM tokens)
node bin/relay.mjs quotas --force

# Initialize a repository (recommended: run on a dedicated feature branch)
node bin/relay.mjs init /path/to/repo --name my-app

# Add an atomic task with model & reasoning effort
node bin/relay.mjs add-task /path/to/repo \
  --title "Implement retry middleware" \
  --paths "src/http/**,tests/http/**" \
  --verify "npm test" \
  --model "gpt-5.5" \
  --effort "high"

# Dry-run routing decision (0 LLM tokens)
node bin/relay.mjs tick /path/to/repo --dry-run

# Run 1 quota-gated relay turn
node bin/relay.mjs tick /path/to/repo

# Print opt-in scheduler snippet (Windows schtasks / macOS & Linux cron)
node bin/relay.mjs schedule-cmd --interval-min 15
```

## Development & Verification

```bash
# Run full unit & MCP protocol test suite (zero dependencies required)
node --test tests/*.test.mjs

# Validate plugin manifest and components strictly
agy plugin validate --strict .
```

## License

[MIT](./LICENSE) © Raven49963
