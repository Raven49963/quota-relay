#!/usr/bin/env node
/**
 * Agent Relay CLI — standalone file-backed core for multi-agent quota-aware relay.
 *
 * Commands:
 *   init <repoDir> [--name <name>] [--cross-review]
 *   quotas [--force] [--json]
 *   status [repoDir] [--json]
 *   add-task <repoDir> --title <title> [--desc <d>] [--paths <a,b>] [--verify <cmd>] [--deps <id>] [--policy <p>]
 *   tick [repoDir | --all] [--dry-run] [--force-probe] [--engine <id>] [--no-commit]
 *   resolve <repoDir> <taskId> [--note <text>] [--decision-scope <s> --decision-rule <r>] [--mark-done]
 *   policy <repoDir> [--min-5h <n>] [--strategy <name>] [--cross-review on|off] [--disable <e>] [--enable <e>]
 *   register <repoDir>
 *   schedule-cmd [--interval-min 15]
 */

import path from 'node:path';
import { probeAllQuotas } from '../src/engines.mjs';
import { addTaskToRepo, initRelayRepo, resolveBlockedTask } from '../src/gatekeeper.mjs';
import {
  getDefaultDataDir,
  getFullDashboardState,
  loadRegistry,
  registerProject,
  runRelayTick,
  updateProjectPolicy,
} from '../src/runner.mjs';

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

function printHelp() {
  console.log(`Agent Relay CLI — Multi-Engine Quota-Aware Task Relay (Antigravity / Codex / Claude Code / OpenCode)

Usage:
  node bin/relay.mjs <command> [args] [flags]

Commands:
  init [repoDir]           Initialize .relay/ contract files and register project
  quotas [--force]         Probe live 5h/weekly quotas across all engines (zero LLM tokens)
  status [repoDir]         Show project DAG progress, quota pool, and next scheduled engine
  add-task [repoDir]       Add an atomic task (--title, --desc, --paths, --verify, --deps, --policy)
  tick [repoDir | --all]   Execute 1 quota-gated relay turn (--dry-run, --engine <id>, --force-probe)
  resolve <repo> <taskId>  Resolve a blocked task (--note, --decision-scope, --decision-rule, --mark-done)
  policy [repoDir]         Update routing policy (--min-5h, --strategy, --cross-review on|off)
  register <repoDir>       Register and activate a repository in the global relay registry
  schedule-cmd             Print ready-to-run Windows Task Scheduler (schtasks) command
`);
}

async function main() {
  const { pos, flags } = parseArgs(process.argv.slice(2));
  const cmd = pos[0];
  const dataDir = flags['data-dir'] || getDefaultDataDir();
  const asJson = Boolean(flags.json);

  if (!cmd || cmd === 'help' || flags.help) {
    printHelp();
    return;
  }

  if (cmd === 'init') {
    const repoDir = path.resolve(pos[1] || process.cwd());
    const res = await initRelayRepo({
      repoDir,
      projectName: flags.name || null,
      policy: {
        enable_cross_review: flags['cross-review'] === true || flags['cross-review'] === 'on',
      },
    });
    await registerProject(dataDir, repoDir, true);
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`Initialized .relay/ in ${res.repoDir} and registered as active project.`);
    }
    return;
  }

  if (cmd === 'register') {
    const repoDir = path.resolve(pos[1] || process.cwd());
    const reg = await registerProject(dataDir, repoDir, true);
    console.log(asJson ? JSON.stringify(reg, null, 2) : `Registered active project: ${repoDir}`);
    return;
  }

  if (cmd === 'quotas') {
    const cachePath = path.join(dataDir, 'quota-cache.json');
    const res = await probeAllQuotas({ cachePath, force: Boolean(flags.force) });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(`Quotas updated at: ${res.updatedAt}`);
    for (const q of Object.values(res.engines)) {
      const five =
        typeof q.fiveHourRemainingPct === 'number'
          ? `${q.fiveHourRemainingPct}%`
          : q.hasFiveHourCap === false && q.probeMode === 'active'
            ? 'not shown'
            : q.probeMode;
      const wk = typeof q.weeklyRemainingPct === 'number' ? `${q.weeklyRemainingPct}%` : '-';
      const reset = q.cooldownUntil
        ? `COOLDOWN -> ${q.cooldownUntil}`
        : q.fiveHourResetAt || q.weeklyResetAt || '-';
      console.log(
        `  ${q.engineId.padEnd(9)} | ${(q.installed ? q.status : 'missing').padEnd(10)} | 5h: ${String(five).padEnd(9)} | wk: ${String(wk).padEnd(7)} | reset: ${reset}`
      );
    }
    return;
  }

  if (cmd === 'status') {
    const repoDir = pos[1] ? path.resolve(pos[1]) : null;
    const state = await getFullDashboardState({
      repoDir,
      dataDir,
      forceProbe: Boolean(flags.force),
    });
    if (asJson) {
      console.log(JSON.stringify(state, null, 2));
      return;
    }
    if (!state.project) {
      console.log('No active relay project registered. Run: node bin/relay.mjs init <repoDir>');
      return;
    }
    const p = state.project;
    const done = p.tasks.filter((t) => t.status === 'done').length;
    console.log(`Project: ${p.name} (${p.repoDir})`);
    console.log(`Progress: ${done}/${p.tasks.length} done | Turns: ${p.state.turnCount}`);
    console.log(
      `Next: ${p.nextTaskId || 'none'} -> ${p.nextRoute?.engineId || 'waiting'} (${p.nextRoute?.reason || 'idle'})`
    );
    return;
  }

  if (cmd === 'add-task') {
    const repoDir = path.resolve(pos[1] || process.cwd());
    if (!flags.title) {
      throw new Error('--title is required');
    }
    const task = await addTaskToRepo(repoDir, {
      id: flags.id || undefined,
      title: String(flags.title),
      description: flags.desc ? String(flags.desc) : '',
      allowed_paths: flags.paths ? String(flags.paths).split(',').map((s) => s.trim()).filter(Boolean) : [],
      verify_cmds: flags.verify ? String(flags.verify).split(';;').map((s) => s.trim()).filter(Boolean) : [],
      deps: flags.deps ? String(flags.deps).split(',').map((s) => s.trim()).filter(Boolean) : [],
      engine_policy: flags.policy ? String(flags.policy) : 'any',
      model: flags.model ? String(flags.model) : '',
      effort: flags.effort ? String(flags.effort) : '',
      role: flags.role ? String(flags.role) : 'implement',
    });
    console.log(asJson ? JSON.stringify(task, null, 2) : `Added task ${task.id}: ${task.title}`);
    return;
  }

  if (cmd === 'tick') {
    const targets = [];
    if (flags.all) {
      const reg = await loadRegistry(dataDir);
      targets.push(...reg.projects);
    } else if (pos[1]) {
      targets.push(path.resolve(pos[1]));
    } else {
      const reg = await loadRegistry(dataDir);
      if (reg.activeProject) targets.push(reg.activeProject);
      else targets.push(process.cwd());
    }

    const out = [];
    for (const repoDir of targets) {
      const r = await runRelayTick({
        repoDir,
        dataDir,
        forceProbe: Boolean(flags['force-probe']),
        dryRun: Boolean(flags['dry-run']),
        engineOverride: flags.engine ? String(flags.engine) : null,
        modelOverride: flags.model ? String(flags.model) : null,
        effortOverride: flags.effort ? String(flags.effort) : null,
        taskIdOverride: flags.task ? String(flags.task) : null,
        autoCommit: !flags['no-commit'],
      });
      out.push({ repoDir, ...r });
      // Only execute at most 1 active turn per tick across all repos (anti-blast)
      if (r.status !== 'idle' && r.status !== 'not_initialized') {
        break;
      }
    }

    if (asJson) {
      console.log(JSON.stringify(out.length === 1 ? out[0] : out, null, 2));
    } else {
      for (const r of out) {
        console.log(
          `[${path.basename(r.repoDir)}] status=${r.status} task=${r.taskId || '-'} engine=${r.selectedEngine || '-'} ${r.message || r.routeReason || ''}`
        );
      }
    }
    return;
  }

  if (cmd === 'resolve') {
    const repoDir = path.resolve(pos[1]);
    const taskId = pos[2];
    if (!taskId) throw new Error('Usage: resolve <repoDir> <taskId>');
    const addDecision = flags['decision-rule']
      ? {
          scope: String(flags['decision-scope'] || taskId),
          rule: String(flags['decision-rule']),
        }
      : null;
    const task = await resolveBlockedTask(repoDir, {
      taskId,
      resolutionNote: flags.note ? String(flags.note) : '',
      addDecision,
      reopen: !flags['mark-done'],
    });
    console.log(asJson ? JSON.stringify(task, null, 2) : `Resolved ${task.id} -> status=${task.status}`);
    return;
  }

  if (cmd === 'policy') {
    const repoDir = path.resolve(pos[1] || process.cwd());
    const patch = {};
    if (flags['min-5h']) patch.min_five_hour_pct = Number(flags['min-5h']);
    if (flags.strategy) patch.scheduling_strategy = String(flags.strategy);
    if (flags['cross-review']) {
      patch.enable_cross_review = flags['cross-review'] === 'on' || flags['cross-review'] === 'true';
    }
    const updated = await updateProjectPolicy(repoDir, patch);
    console.log(JSON.stringify(updated, null, 2));
    return;
  }

  if (cmd === 'schedule-cmd') {
    const interval = Math.max(15, Number(flags['interval-min'] || 15));
    const scriptPath = path.resolve(process.argv[1]);
    const nodeBin = process.execPath;
    if (process.platform === 'win32') {
      console.log('# Windows Task Scheduler (runs even when IDE is closed):');
      console.log(
        `schtasks /Create /SC MINUTE /MO ${interval} /TN "AgentRelayTick" /TR "\\"${nodeBin}\\" \\"${scriptPath}\\" tick --all" /F`
      );
      console.log('\n# Remove later:');
      console.log('schtasks /Delete /TN "AgentRelayTick" /F');
    } else {
      console.log('# macOS / Linux cron entry (add via `crontab -e`):');
      console.log(
        `*/${interval} * * * * "${nodeBin}" "${scriptPath}" tick --all >> ~/.gemini/antigravity/agent-relay-data/cron.log 2>&1`
      );
    }
    return;
  }

  throw new Error(`Unknown command: ${cmd}`);
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
