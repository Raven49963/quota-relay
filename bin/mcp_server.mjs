#!/usr/bin/env node
/**
 * Agent Relay MCP Server (stdio JSON-RPC 2.0 + MCP Apps SEP-1865 UI Resource).
 * Supports instant (<30ms) dashboard rendering + background live quota refresh + full CRUD.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

import {
  addDecisionToRepo,
  addTaskToRepo,
  deleteDecisionFromRepo,
  deleteTaskFromRepo,
  initRelayRepo,
  reorderTaskInRepo,
  resolveBlockedTask,
  updateSpecInRepo,
  updateTaskInRepo,
} from '../src/gatekeeper.mjs';
import {
  clearEngineCooldown,
  getDefaultDataDir,
  getFullDashboardState,
  registerProject,
  runRelayTick,
  unregisterProject,
  updateProjectPolicy,
} from '../src/runner.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const APP_URI = 'ui://quota-relay/dashboard.html';

function parseCliDataDir() {
  for (let i = 2; i < process.argv.length; i++) {
    const a = process.argv[i];
    if (a.startsWith('--data-dir=')) return a.slice('--data-dir='.length);
    if (a.startsWith('--data_dir=')) return a.slice('--data_dir='.length);
    if ((a === '--data-dir' || a === '--data_dir') && process.argv[i + 1]) {
      return process.argv[i + 1];
    }
  }
  return getDefaultDataDir();
}

const DATA_DIR = parseCliDataDir();

function getHtmlPath() {
  if (process.env.AGENT_RELAY_APP_HTML) {
    return process.env.AGENT_RELAY_APP_HTML;
  }
  return path.join(ROOT_DIR, 'ui', 'dist', 'dashboard.html');
}

const PANE_META = {
  ui: { resourceUri: APP_URI },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: 'Quota Relay', hideFloatingComposer: true },
      { type: 'global', title: 'Quota Relay' },
    ],
  },
};

const INLINE_META = {
  ui: { resourceUri: APP_URI },
};

const APP_ONLY_META = {
  ui: { visibility: ['app'] },
};

const TOOLS = [
  {
    name: 'open_relay_dashboard',
    title: 'Quota Relay',
    description:
      'Open the Quota Relay multi-engine workbench showing live 5-hour & weekly quotas (including no-5h-cap plans like ChatGPT Pro and Workspace), the .relay/ task DAG, handoff audit trail, constitution/decisions editor, and automation settings.',
    inputSchema: {
      type: 'object',
      properties: {
        repoDir: {
          type: 'string',
          description: 'Optional absolute path to a repository initialized for Agent Relay.',
        },
        forceProbe: {
          type: 'boolean',
          description: 'Force a blocking live refresh of quota probes before opening.',
        },
      },
    },
    _meta: PANE_META,
  },
  {
    name: 'relay_init_project',
    title: 'Initialize Agent Relay Project',
    description:
      'Initialize the four-layer .relay/ contract (SPEC.md, DECISIONS.jsonl, TASKS.json, handoff.schema.json) inside a repository and register it as the active relay project.',
    inputSchema: {
      type: 'object',
      required: ['repoDir'],
      properties: {
        repoDir: { type: 'string', description: 'Absolute path to target Git repository.' },
        projectName: { type: 'string', description: 'Human-readable project name.' },
        specContent: { type: 'string', description: 'Read-only SPEC.md content.' },
        tasks: {
          type: 'array',
          description: 'Initial atomic task definitions.',
          items: { type: 'object' },
        },
        enableCrossReview: {
          type: 'boolean',
          description: 'Whether to auto-spawn a heterogeneous read-only review turn after each implementation task.',
        },
      },
    },
    _meta: INLINE_META,
  },
  {
    name: 'relay_add_task',
    title: 'Add Atomic Relay Task',
    description:
      'Append a new atomic task with allowed_paths, verify_cmds, dependencies, and engine_policy to a repository .relay/TASKS.json queue.',
    inputSchema: {
      type: 'object',
      required: ['title'],
      properties: {
        repoDir: { type: 'string' },
        id: { type: 'string' },
        title: { type: 'string' },
        description: { type: 'string' },
        allowed_paths: { type: 'array', items: { type: 'string' } },
        verify_cmds: { type: 'array', items: { type: 'string' } },
        deps: { type: 'array', items: { type: 'string' } },
        engine_policy: { type: 'string' },
        model: {
          type: 'string',
          description: 'Optional model override for this atomic task (e.g. gemini-4-neon, gpt-5.5, opus, anthropic/claude-sonnet-4-6).',
        },
        effort: {
          type: 'string',
          enum: ['', 'low', 'medium', 'high', 'xhigh', 'max'],
          description: 'Optional reasoning effort / intensity level for this task.',
        },
        role: { type: 'string', enum: ['implement', 'review'] },
      },
    },
    _meta: { ui: { visibility: ['model', 'app'] } },
  },
  {
    name: 'relay_run_tick',
    title: 'Run Relay Turn',
    description:
      'Run one quota-gated relay tick on the active or specified repository (selects the best engine via Earliest-Reset-First, executes 1 atomic turn, and runs deterministic Gatekeeper verification).',
    inputSchema: {
      type: 'object',
      properties: {
        repoDir: { type: 'string' },
        dryRun: { type: 'boolean' },
        forceProbe: { type: 'boolean' },
        engineOverride: { type: 'string' },
        modelOverride: { type: 'string' },
        effortOverride: { type: 'string', enum: ['', 'low', 'medium', 'high', 'xhigh', 'max'] },
        taskIdOverride: { type: 'string' },
      },
    },
    _meta: { ui: { visibility: ['model', 'app'] } },
  },
  {
    name: 'relay_resolve_blocker',
    title: 'Resolve Blocked Task',
    description:
      'Resolve a blocked_design_conflict, blocked_env, or failed task, optionally locking a new human architectural decision into DECISIONS.jsonl and reopening the task.',
    inputSchema: {
      type: 'object',
      required: ['taskId'],
      properties: {
        repoDir: { type: 'string' },
        taskId: { type: 'string' },
        resolutionNote: { type: 'string' },
        decisionScope: { type: 'string' },
        decisionRule: { type: 'string' },
        reopen: { type: 'boolean' },
      },
    },
    _meta: { ui: { visibility: ['model', 'app'] } },
  },
  {
    name: 'relay_update_policy',
    title: 'Update Relay Policy',
    description:
      'Update routing policy (min_five_hour_pct, scheduling_strategy, enable_cross_review, disabled_engines, engine_models) on a relay repository.',
    inputSchema: {
      type: 'object',
      properties: {
        repoDir: { type: 'string' },
        min_five_hour_pct: { type: 'number' },
        scheduling_strategy: {
          type: 'string',
          enum: ['earliest_reset_first', 'highest_quota_first', 'fixed_order'],
        },
        enable_cross_review: { type: 'boolean' },
        disabled_engines: { type: 'array', items: { type: 'string' } },
        engine_models: { type: 'object' },
        ui_locale: { type: 'string', description: 'UI locale: auto | zh-CN | en | ja | ko | es | fr' },
      },
    },
    _meta: { ui: { visibility: ['model', 'app'] } },
  },
  // App-only fast interactive CRUD tools
  {
    name: 'app_get_state',
    title: 'Get Dashboard State',
    description: 'Internal app-only state fetcher for Agent Relay dashboard.',
    inputSchema: {
      type: 'object',
      properties: {
        repoDir: { type: 'string' },
        forceProbe: { type: 'boolean' },
        fast: { type: 'boolean' },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_register_project',
    title: 'Register or Switch Project',
    description: 'Internal app-only tool to register, initialize, or remove a relay project.',
    inputSchema: {
      type: 'object',
      required: ['repoDir'],
      properties: {
        repoDir: { type: 'string' },
        initIfMissing: { type: 'boolean' },
        projectName: { type: 'string' },
        unregister: { type: 'boolean' },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_manage_task',
    title: 'Edit, Delete, or Reorder Task',
    description: 'Internal app-only task CRUD tool.',
    inputSchema: {
      type: 'object',
      required: ['action', 'taskId'],
      properties: {
        repoDir: { type: 'string' },
        action: { type: 'string', enum: ['update', 'delete', 'move_up', 'move_down'] },
        taskId: { type: 'string' },
        patch: { type: 'object' },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_manage_contract',
    title: 'Manage SPEC.md and DECISIONS.jsonl',
    description: 'Internal app-only contract management tool for human constitution & ADR edits.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        repoDir: { type: 'string' },
        action: { type: 'string', enum: ['update_spec', 'add_decision', 'delete_decision', 'clear_cooldown'] },
        specContent: { type: 'string' },
        scope: { type: 'string' },
        rule: { type: 'string' },
        decisionId: { type: 'string' },
        engineId: { type: 'string' },
      },
    },
    _meta: APP_ONLY_META,
  },
];

function summarizeDashboardText(state) {
  const engineLines = Object.values(state.engines || {}).map((q) => {
    const windows = [];
    if (q.hasFiveHourCap === false) windows.push('no 5h window reported');
    if (typeof q.fiveHourRemainingPct === 'number') windows.push(q.fiveHourRemainingPct + '% 5h');
    if (typeof q.weeklyRemainingPct === 'number') windows.push(q.weeklyRemainingPct + '% weekly');
    if (q.quotaModel === 'shared_or_payg') windows.push('shared/credits');
    const pct = !q.installed ? 'not installed' : q.status !== 'ok' ? q.status
      : windows.join(', ') || q.probeMode;
    return `${q.shortLabel || q.engineId}: ${pct}`;
  });
  const proj = state.project;
  const projSummary = proj
    ? `Project "${proj.name}" (${proj.tasks.filter((t) => t.status === 'done').length}/${proj.tasks.length} done, next=${proj.nextTaskId || 'none'} -> ${proj.nextRoute?.engineId || 'idle'})`
    : 'No active project registered yet.';
  return `${projSummary}\nEngines: ${engineLines.join(' | ')}`;
}

async function resolveTargetRepo(args) {
  if (args?.repoDir) return path.resolve(args.repoDir);
  const state = await getFullDashboardState({ dataDir: DATA_DIR, skipLiveProbe: true });
  if (state.registry.activeProject) return state.registry.activeProject;
  throw new Error('No repoDir provided and no active relay project is registered.');
}

async function handleToolCall(name, args = {}) {
  if (name === 'open_relay_dashboard') {
    // Instant load (<30ms) unless caller explicitly asked for blocking `forceProbe: true`
    const state = await getFullDashboardState({
      repoDir: args.repoDir || null,
      dataDir: DATA_DIR,
      forceProbe: Boolean(args.forceProbe),
      skipLiveProbe: !args.forceProbe,
    });
    return {
      content: [{ type: 'text', text: summarizeDashboardText(state) }],
      structuredContent: state,
    };
  }

  if (name === 'app_get_state') {
    const state = await getFullDashboardState({
      repoDir: args.repoDir || null,
      dataDir: DATA_DIR,
      forceProbe: Boolean(args.forceProbe),
      skipLiveProbe: Boolean(args.fast) && !args.forceProbe,
    });
    return {
      content: [{ type: 'text', text: summarizeDashboardText(state) }],
      structuredContent: state,
    };
  }

  if (name === 'relay_init_project') {
    const repoDir = path.resolve(args.repoDir);
    await initRelayRepo({
      repoDir,
      projectName: args.projectName || null,
      specContent: args.specContent || null,
      tasks: Array.isArray(args.tasks) ? args.tasks : [],
      policy:
        typeof args.enableCrossReview === 'boolean'
          ? { enable_cross_review: args.enableCrossReview }
          : {},
    });
    await registerProject(DATA_DIR, repoDir, true);
    const state = await getFullDashboardState({ repoDir, dataDir: DATA_DIR, skipLiveProbe: true });
    return {
      content: [{ type: 'text', text: `Initialized Agent Relay in ${repoDir}.\n${summarizeDashboardText(state)}` }],
      structuredContent: state,
    };
  }

  if (name === 'app_register_project') {
    const repoDir = path.resolve(args.repoDir);
    if (args.unregister) {
      await unregisterProject(DATA_DIR, repoDir);
      const state = await getFullDashboardState({ dataDir: DATA_DIR, skipLiveProbe: true });
      return {
        content: [{ type: 'text', text: `Removed project ${repoDir} from registry` }],
        structuredContent: state,
      };
    }
    if (args.initIfMissing && !fs.existsSync(path.join(repoDir, '.relay', 'TASKS.json'))) {
      await initRelayRepo({ repoDir, projectName: args.projectName || null });
    }
    await registerProject(DATA_DIR, repoDir, true);
    const state = await getFullDashboardState({ repoDir, dataDir: DATA_DIR, skipLiveProbe: true });
    return {
      content: [{ type: 'text', text: `Active project set to ${repoDir}` }],
      structuredContent: state,
    };
  }

  if (name === 'relay_add_task') {
    const repoDir = await resolveTargetRepo(args);
    const task = await addTaskToRepo(repoDir, args);
    const state = await getFullDashboardState({ repoDir, dataDir: DATA_DIR, skipLiveProbe: true });
    return {
      content: [{ type: 'text', text: `Added task ${task.id}: ${task.title}` }],
      structuredContent: { ...state, lastAction: { type: 'add_task', task } },
    };
  }

  if (name === 'app_manage_task') {
    const repoDir = await resolveTargetRepo(args);
    if (args.action === 'update') {
      await updateTaskInRepo(repoDir, args.taskId, args.patch || {});
    } else if (args.action === 'delete') {
      await deleteTaskFromRepo(repoDir, args.taskId);
    } else if (args.action === 'move_up') {
      await reorderTaskInRepo(repoDir, args.taskId, 'up');
    } else if (args.action === 'move_down') {
      await reorderTaskInRepo(repoDir, args.taskId, 'down');
    }
    const state = await getFullDashboardState({ repoDir, dataDir: DATA_DIR, skipLiveProbe: true });
    return {
      content: [{ type: 'text', text: `Task ${args.taskId}: ${args.action}` }],
      structuredContent: state,
    };
  }

  if (name === 'app_manage_contract') {
    if (args.action === 'clear_cooldown') {
      await clearEngineCooldown({ dataDir: DATA_DIR, engineId: args.engineId });
      const state = await getFullDashboardState({
        repoDir: args.repoDir || null,
        dataDir: DATA_DIR,
        skipLiveProbe: true,
      });
      return {
        content: [{ type: 'text', text: `Cleared cooldown for ${args.engineId}` }],
        structuredContent: state,
      };
    }
    const repoDir = await resolveTargetRepo(args);
    if (args.action === 'update_spec') {
      await updateSpecInRepo(repoDir, args.specContent || '');
    } else if (args.action === 'add_decision') {
      await addDecisionToRepo(repoDir, { scope: args.scope, rule: args.rule, by: 'human' });
    } else if (args.action === 'delete_decision') {
      await deleteDecisionFromRepo(repoDir, args.decisionId);
    }
    const state = await getFullDashboardState({ repoDir, dataDir: DATA_DIR, skipLiveProbe: true });
    return {
      content: [{ type: 'text', text: `Updated contract (${args.action})` }],
      structuredContent: state,
    };
  }

  if (name === 'relay_run_tick') {
    const repoDir = await resolveTargetRepo(args);
    const tickResult = await runRelayTick({
      repoDir,
      dataDir: DATA_DIR,
      dryRun: Boolean(args.dryRun),
      forceProbe: Boolean(args.forceProbe),
      engineOverride: args.engineOverride || null,
      modelOverride: args.modelOverride || null,
      effortOverride: args.effortOverride || null,
      taskIdOverride: args.taskIdOverride || null,
    });
    const state = await getFullDashboardState({ repoDir, dataDir: DATA_DIR, skipLiveProbe: true });
    return {
      content: [
        {
          type: 'text',
          text: `Tick result: status=${tickResult.status}, task=${tickResult.taskId || '-'}, engine=${tickResult.selectedEngine || '-'} (${tickResult.routeReason || tickResult.message || ''})`,
        },
      ],
      structuredContent: { ...state, lastTick: tickResult },
    };
  }

  if (name === 'relay_resolve_blocker') {
    const repoDir = await resolveTargetRepo(args);
    const task = await resolveBlockedTask(repoDir, {
      taskId: args.taskId,
      resolutionNote: args.resolutionNote || '',
      addDecision: args.decisionRule
        ? { scope: args.decisionScope || args.taskId, rule: args.decisionRule }
        : null,
      reopen: args.reopen !== false,
    });
    const state = await getFullDashboardState({ repoDir, dataDir: DATA_DIR, skipLiveProbe: true });
    return {
      content: [{ type: 'text', text: `Resolved ${task.id} -> ${task.status}` }],
      structuredContent: { ...state, lastAction: { type: 'resolve_blocker', task } },
    };
  }

  if (name === 'relay_update_policy') {
    const repoDir = await resolveTargetRepo(args);
    const patch = {};
    if (typeof args.min_five_hour_pct === 'number') patch.min_five_hour_pct = args.min_five_hour_pct;
    if (typeof args.scheduling_strategy === 'string') patch.scheduling_strategy = args.scheduling_strategy;
    if (typeof args.enable_cross_review === 'boolean') patch.enable_cross_review = args.enable_cross_review;
    if (Array.isArray(args.disabled_engines)) patch.disabled_engines = args.disabled_engines;
    if (args.engine_models && typeof args.engine_models === 'object') {
      patch.engine_models = args.engine_models;
    }
    if (typeof args.ui_locale === 'string') {
      patch.ui_locale = args.ui_locale;
    }
    await updateProjectPolicy(repoDir, patch);
    const state = await getFullDashboardState({ repoDir, dataDir: DATA_DIR, skipLiveProbe: true });
    return {
      content: [{ type: 'text', text: `Updated relay policy for ${repoDir}` }],
      structuredContent: state,
    };
  }

  throw new Error(`Unknown tool: ${name}`);
}

function sendJson(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

async function handleRequest(msg) {
  const { id, method, params } = msg;
  const hasId = id !== undefined && id !== null;

  try {
    if (method === 'initialize') {
      const protocolVersion = params?.protocolVersion || '2025-06-18';
      return sendJson({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
          },
          serverInfo: {
            name: 'quota-relay-mcp',
            version: '1.0.0',
          },
        },
      });
    }

    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return;
    }

    if (method === 'ping') {
      if (hasId) sendJson({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      return sendJson({
        jsonrpc: '2.0',
        id,
        result: { tools: TOOLS },
      });
    }

    if (method === 'tools/call') {
      const result = await handleToolCall(params?.name, params?.arguments || {});
      return sendJson({
        jsonrpc: '2.0',
        id,
        result,
      });
    }

    if (method === 'resources/list') {
      return sendJson({
        jsonrpc: '2.0',
        id,
        result: {
          resources: [
            {
              uri: APP_URI,
              name: 'Agent Relay Dashboard',
              description: 'Interactive multi-agent quota & task relay control plane.',
              mimeType: 'text/html;profile=mcp-app',
              _meta: {
                ui: { prefersBorder: false },
              },
            },
          ],
        },
      });
    }

    if (method === 'resources/read') {
      const uri = params?.uri;
      if (uri !== APP_URI) {
        return sendJson({
          jsonrpc: '2.0',
          id,
          error: { code: -32002, message: `Resource not found: ${uri}` },
        });
      }
      const htmlPath = getHtmlPath();
      const html = await fsp.readFile(htmlPath, 'utf8');
      return sendJson({
        jsonrpc: '2.0',
        id,
        result: {
          contents: [
            {
              uri: APP_URI,
              mimeType: 'text/html;profile=mcp-app',
              text: html,
              _meta: {
                ui: { prefersBorder: false },
              },
            },
          ],
        },
      });
    }

    if (hasId) {
      sendJson({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    }
  } catch (err) {
    if (hasId) {
      if (method === 'tools/call') {
        sendJson({
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: err.message || String(err) }],
          },
        });
      } else {
        sendJson({
          jsonrpc: '2.0',
          id,
          error: { code: -32603, message: err.message || String(err) },
        });
      }
    }
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const msg = JSON.parse(trimmed);
    handleRequest(msg);
  } catch (err) {
    sendJson({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: `Parse error: ${err.message}` },
    });
  }
});
