---
name: relay-planner
description: >-
  Design, initialize, monitor, and operate multi-agent quota-aware task relays
  across Antigravity (Gemini & 3P), OpenAI Codex, Claude Code, and OpenCode
  using strongly constrained .relay/ handoff contracts, per-task model &
  reasoning effort selection, and zero-trust verification.
---

# Quota Relay Planner & Operator

This skill drives **Quota Relay** — a local-first, zero-telemetry, schema-enforced multi-engine relay across **Antigravity (`agy` / `agy-3p`)**, **OpenAI Codex (`codex`)**, **Claude Code (`claude`)**, and **OpenCode (`opencode`)**.

## Four-Layer `.relay/` Contract

Every relay repository stores shared truth inside `<repo>/.relay/`:

1. **`.relay/SPEC.md` (Read-Only Constitution)**: SHA-256 locked by the Gatekeeper. Workers are forbidden from editing it.
2. **`.relay/DECISIONS.jsonl` (Append-Only Architectural Ledger)**: Prevents cross-model "ping-pong refactoring".
3. **`.relay/TASKS.json` (Atomic Task DAG)**: Each task should be 5–15 minutes and specify:
   - `id`, `title`, `description`, `deps`
   - `allowed_paths`: glob whitelist enforced by the Gatekeeper
   - `verify_cmds`: deterministic checks executed independently by the Gatekeeper
   - `engine_policy`: `"any"` | `"agy_first"` | `"codex_first"` | `"claude_first"` | `"opencode_first"` | `"only:<engine>"`
   - `model` (optional): exact model slug (e.g. `gemini-4-neon`, `claude-sonnet-5-5`, `gpt-5.5`, `opus`, `anthropic/claude-sonnet-4-6`)
   - `effort` (optional): reasoning intensity (`""` | `"low"` | `"medium"` | `"high"` | `"xhigh"` | `"max"`), automatically mapped to each CLI's native flag (`--effort`, `-c model_reasoning_effort=...`, `--variant`)
4. **`.relay/handoffs/turn-NNN.json` & `.relay/HANDOFF.md`**: Schema-validated handoffs with automatic crash forensics on HTTP 429 or timeout.

## Compliance & Privacy Guarantees

- Never reads third-party credential files (e.g. `~/.claude/.credentials.json`) or undocumented internal web APIs.
- Enforces a minimum 5-minute quota cache floor and `resetsAt` sleep skipping on automated checks.
- Supports Windows (`schtasks`) and macOS/Linux (`cron`) strictly as opt-in commands via `node <plugin_root>/bin/relay.mjs schedule-cmd`.

## Operating Workflow

1. Call `relay_init_project` with `repoDir`, `projectName`, `specContent`, and atomic `tasks` (choosing appropriate `model` and `effort` tiers — e.g. `low`/`medium` for scaffolding, `high`/`xhigh` for complex refactors).
2. Call `open_relay_dashboard` to view live quotas, task DAG, handoff audit reports, and interactive controls in the user's preferred language (`zh-CN`, `en`, `ja`, `ko`, `es`, `fr`).
3. Call `relay_run_tick` (`dryRun: true` first if verifying routing) or `relay_resolve_blocker` when a human decision is needed.
