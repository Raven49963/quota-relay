/**
 * Top-level relay runner with single-instance file locking, project registry,
 * zero-token short-circuiting, and dashboard state aggregation.
 */

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EFFORT_LEVELS, MODEL_CATALOG } from './schema.mjs';
import {
  detectInstalledEngines,
  ENGINE_DEFS,
  executeEngineTurn,
  loadQuotaCache,
  markEngineCooldown,
  probeAllQuotas,
  saveQuotaCache,
} from './engines.mjs';
import {
  assembleTurnPrompt,
  capturePreTurnSnapshot,
  evaluateAndCommitTurn,
  loadRelayState,
  pickNextReadyTask,
  relayPaths,
  renderDashboardMarkdown,
  saveTasksConfig,
} from './gatekeeper.mjs';
import { selectEngineForTask } from './router.mjs';

export function getDefaultDataDir() {
  if (process.env.QUOTA_RELAY_DATA_DIR) return process.env.QUOTA_RELAY_DATA_DIR;
  if (process.env.AGENT_RELAY_DATA_DIR) return process.env.AGENT_RELAY_DATA_DIR;
  const legacyDir = path.join(os.homedir(), '.gemini', 'antigravity', 'agent-relay-data');
  const nextDir = path.join(os.homedir(), '.gemini', 'antigravity', 'quota-relay-data');
  return fs.existsSync(legacyDir) ? legacyDir : nextDir;
}

export async function loadRegistry(dataDir = getDefaultDataDir()) {
  const regPath = path.join(dataDir, 'registry.json');
  if (!fs.existsSync(regPath)) {
    return { activeProject: null, projects: [] };
  }
  try {
    const parsed = JSON.parse(await fsp.readFile(regPath, 'utf8'));
    return {
      activeProject: parsed.activeProject || null,
      projects: Array.isArray(parsed.projects) ? parsed.projects : [],
    };
  } catch {
    return { activeProject: null, projects: [] };
  }
}

export async function saveRegistry(dataDir, reg) {
  await fsp.mkdir(dataDir, { recursive: true });
  await fsp.writeFile(path.join(dataDir, 'registry.json'), JSON.stringify(reg, null, 2) + '\n', 'utf8');
}

export async function registerProject(dataDir, repoDir, setActive = true) {
  const abs = path.resolve(repoDir);
  const reg = await loadRegistry(dataDir);
  if (!reg.projects.includes(abs)) {
    reg.projects.push(abs);
  }
  if (setActive || !reg.activeProject) {
    reg.activeProject = abs;
  }
  await saveRegistry(dataDir, reg);
  return reg;
}

export async function unregisterProject(dataDir, repoDir) {
  const abs = path.resolve(repoDir);
  const reg = await loadRegistry(dataDir);
  reg.projects = reg.projects.filter((p) => path.resolve(p) !== abs);
  if (reg.activeProject && path.resolve(reg.activeProject) === abs) {
    reg.activeProject = reg.projects[0] || null;
  }
  await saveRegistry(dataDir, reg);
  return reg;
}

export async function clearEngineCooldown({ dataDir = getDefaultDataDir(), engineId }) {
  const cachePath = path.join(dataDir, 'quota-cache.json');
  const cache = await loadQuotaCache(cachePath);
  if (cache.cooldowns && cache.cooldowns[engineId]) {
    delete cache.cooldowns[engineId];
  }
  if (cache.engines && cache.engines[engineId]) {
    delete cache.engines[engineId].cooldownUntil;
    delete cache.engines[engineId].cooldownReason;
  }
  await saveQuotaCache(cachePath, cache);
  return cache;
}

function isPidAlive(pid) {
  if (!pid || typeof pid !== 'number') return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Acquire an atomic single-worker lock (`runner.lock`) to prevent concurrent ticks
 * from Antigravity Sidecar + Windows Task Scheduler + Manual UI runs colliding.
 */
async function acquireLock(lockPath) {
  await fsp.mkdir(path.dirname(lockPath), { recursive: true });
  if (fs.existsSync(lockPath)) {
    try {
      const existing = JSON.parse(await fsp.readFile(lockPath, 'utf8'));
      const ageMs = Date.now() - Date.parse(existing.acquiredAt || 0);
      if (isPidAlive(existing.pid) && ageMs < 30 * 60 * 1000) {
        return { acquired: false, holder: existing };
      }
      // Stale lock — clear it
      await fsp.unlink(lockPath);
    } catch {
      try {
        await fsp.unlink(lockPath);
      } catch {}
    }
  }

  const payload = {
    pid: process.pid,
    acquiredAt: new Date().toISOString(),
  };
  try {
    const fh = await fsp.open(lockPath, 'wx');
    await fh.writeFile(JSON.stringify(payload, null, 2), 'utf8');
    await fh.close();
    return {
      acquired: true,
      release: async () => {
        try {
          await fsp.unlink(lockPath);
        } catch {}
      },
    };
  } catch {
    return { acquired: false, holder: null };
  }
}

/**
 * Execute one safe, quota-gated relay tick for a project repository.
 */
export async function runRelayTick({
  repoDir,
  dataDir = getDefaultDataDir(),
  forceProbe = false,
  dryRun = false,
  engineOverride = null,
  modelOverride = null,
  effortOverride = null,
  taskIdOverride = null,
  mockRunner = null,
  mockQuotas = null,
  autoCommit = true,
}) {
  const absRepo = path.resolve(repoDir);
  const loaded = await loadRelayState(absRepo);
  if (!loaded) {
    return {
      status: 'not_initialized',
      message: `No .relay/TASKS.json found in ${absRepo}`,
    };
  }

  // Zero-token fast path: no ready tasks -> exit immediately without probing quotas
  const task = taskIdOverride
    ? loaded.tasksConfig.tasks.find((t) => t.id === taskIdOverride) || null
    : pickNextReadyTask(loaded.tasksConfig.tasks);
  if (!task) {
    return {
      status: 'idle',
      message: taskIdOverride
        ? `Task ${taskIdOverride} not found`
        : 'No ready tasks in queue (all done or waiting on dependencies/human blockers)',
    };
  }

  const lockPath = path.join(dataDir, 'runner.lock');
  const lock = await acquireLock(lockPath);
  if (!lock.acquired) {
    return {
      status: 'locked',
      message: `Another relay turn is already running (pid=${lock.holder?.pid ?? '?'})`,
    };
  }

  try {
    const cachePath = path.join(dataDir, 'quota-cache.json');
    const policy = loaded.tasksConfig.policy;
    const quotaSnapshot = mockQuotas
      ? { updatedAt: new Date().toISOString(), engines: mockQuotas }
      : await probeAllQuotas({
          cachePath,
          force: forceProbe,
          ttlSec: policy.probe_ttl_sec || 300,
          minFiveHourPct: policy.min_five_hour_pct || 20,
        });

    const route = selectEngineForTask({
      task,
      policy,
      quotas: quotaSnapshot.engines,
      engineOverride,
    });

    if (!route.selected) {
      await renderDashboardMarkdown({
        repoDir: absRepo,
        tasksConfig: loaded.tasksConfig,
        state: loaded.state,
        quotas: quotaSnapshot.engines,
      });
      return {
        status: 'waiting_quota',
        taskId: task.id,
        message: route.reason,
        candidates: route.candidates,
        quotas: quotaSnapshot.engines,
      };
    }

    const engineId = route.selected.engineId;
    if (dryRun) {
      return {
        status: 'dry_run',
        taskId: task.id,
        taskTitle: task.title,
        selectedEngine: engineId,
        routeReason: route.reason,
        candidates: route.candidates,
        quotas: quotaSnapshot.engines,
      };
    }

    // Mark in_progress and capture immutable contract snapshot before invoking engine
    const preSnapshot = await capturePreTurnSnapshot(absRepo);
    const p = relayPaths(absRepo);
    const promptFile = await assembleTurnPrompt({
      repoDir: absRepo,
      task,
      specText: loaded.specText,
      decisions: loaded.decisions,
      latestHandoff: loaded.latestHandoff,
      engineId,
    });

    const resolvedModel =
      modelOverride || task.model || policy.engine_models?.[engineId] || null;
    const resolvedEffort = effortOverride || task.effort || null;
    const execResult = await executeEngineTurn({
      engineId,
      repoDir: absRepo,
      promptFile,
      schemaFile: p.schema,
      outHandoffFile: p.lastHandoffFile,
      timeoutMs: (policy.turn_timeout_sec || 600) * 1000,
      modelOverride: resolvedModel,
      effortOverride: resolvedEffort,
      readOnly: task.role === 'review',
      mockRunner,
    });

    if (execResult.quotaHit) {
      const qInfo = quotaSnapshot.engines[engineId];
      await markEngineCooldown({
        cachePath,
        engineId,
        resetAtIso: qInfo?.fiveHourResetAt || (qInfo?.weeklyRemainingPct === 0 ? qInfo.weeklyResetAt : null),
        reason: '429_mid_turn',
        fallbackMinutes: 30,
      });
    }

    const evalResult = await evaluateAndCommitTurn({
      repoDir: absRepo,
      task,
      tasksConfig: loaded.tasksConfig,
      state: loaded.state,
      decisions: loaded.decisions,
      engineId,
      execResult,
      preSnapshot,
      autoCommit,
      quotas: quotaSnapshot.engines,
    });

    return {
      status: evalResult.forensic ? 'interrupted' : evalResult.outcome,
      taskId: task.id,
      selectedEngine: engineId,
      routeReason: route.reason,
      ...evalResult,
    };
  } finally {
    await lock.release();
  }
}

export async function updateProjectPolicy(repoDir, patch) {
  const loaded = await loadRelayState(repoDir);
  if (!loaded) throw new Error(`Repository not initialized: ${repoDir}`);
  loaded.tasksConfig.policy = {
    ...loaded.tasksConfig.policy,
    ...patch,
  };
  await saveTasksConfig(repoDir, loaded.tasksConfig);
  await renderDashboardMarkdown({
    repoDir,
    tasksConfig: loaded.tasksConfig,
    state: loaded.state,
    quotas: {},
  });
  return loaded.tasksConfig.policy;
}

function buildPlaceholderEnginesSnapshot() {
  const installed = detectInstalledEngines();
  const engines = {};
  for (const id of Object.keys(ENGINE_DEFS)) {
    const def = ENGINE_DEFS[id];
    const inst = installed[id];
    engines[id] = {
      engineId: id,
      label: def.label,
      shortLabel: def.shortLabel,
      vendor: def.vendor,
      tier: def.tier,
      nativeSchema: def.nativeSchema,
      probeMode: def.probeMode,
      installed: inst.installed,
      binaryPath: inst.binaryPath,
      status: inst.installed ? 'pending_probe' : 'not_installed',
      fiveHourRemainingPct: null,
      fiveHourResetAt: null,
      weeklyRemainingPct: null,
      weeklyResetAt: null,
      planHint: inst.installed ? 'Pending live probe...' : `Install ${id} CLI to activate`,
    };
  }
  return engines;
}

/**
 * Aggregate complete dashboard payload for CLI `status` and MCP App UI.
 * When `skipLiveProbe` is true, returns in < 30ms from disk cache (or instant placeholder if cache empty)
 * and sets `quotaStale: true` when a background refresh is recommended.
 */
export async function getFullDashboardState({
  repoDir = null,
  dataDir = getDefaultDataDir(),
  forceProbe = false,
  skipLiveProbe = false,
} = {}) {
  const reg = await loadRegistry(dataDir);
  const targetRepo = repoDir ? path.resolve(repoDir) : reg.activeProject;
  const cachePath = path.join(dataDir, 'quota-cache.json');

  let quotaData;
  let quotaStale = false;
  if (skipLiveProbe && !forceProbe) {
    const cached = await loadQuotaCache(cachePath);
    if (Object.keys(cached.engines || {}).length > 0) {
      // Refresh installed binary presence smoothly without running slow CLI probes
      const installed = detectInstalledEngines();
      const now = Date.now();
      for (const id of Object.keys(ENGINE_DEFS)) {
        if (cached.engines[id]) {
          cached.engines[id].installed = installed[id].installed;
          cached.engines[id].binaryPath = installed[id].binaryPath;
          const cd = cached.cooldowns?.[id];
          if (cd && Date.parse(cd.cooldownUntil) > now) {
            cached.engines[id].cooldownUntil = cd.cooldownUntil;
            cached.engines[id].cooldownReason = cd.reason;
          } else {
            delete cached.engines[id].cooldownUntil;
            delete cached.engines[id].cooldownReason;
          }
        }
      }
      const ageMs = cached.updatedAt ? now - Date.parse(cached.updatedAt) : Infinity;
      quotaStale = !Number.isFinite(ageMs) || ageMs > 5 * 60 * 1000;
      quotaData = { updatedAt: cached.updatedAt, engines: cached.engines };
    } else {
      quotaStale = true;
      quotaData = { updatedAt: null, engines: buildPlaceholderEnginesSnapshot() };
    }
  } else {
    quotaData = await probeAllQuotas({ cachePath, force: forceProbe });
  }

  let project = null;
  if (targetRepo) {
    const loaded = await loadRelayState(targetRepo);
    if (loaded) {
      const nextTask = pickNextReadyTask(loaded.tasksConfig.tasks);
      const nextRoute = nextTask
        ? selectEngineForTask({
            task: nextTask,
            policy: loaded.tasksConfig.policy,
            quotas: quotaData.engines,
          })
        : null;
      project = {
        repoDir: loaded.repoDir,
        name: loaded.tasksConfig.project,
        branch: loaded.tasksConfig.branch,
        policy: loaded.tasksConfig.policy,
        tasks: loaded.tasksConfig.tasks,
        decisions: loaded.decisions,
        state: loaded.state,
        handoffs: loaded.handoffs.slice(0, 15),
        specText: loaded.specText,
        specPreview: loaded.specText.slice(0, 1200),
        nextTaskId: nextTask?.id || null,
        nextRoute: nextRoute
          ? {
              engineId: nextRoute.selected?.engineId || null,
              reason: nextRoute.reason,
              candidates: nextRoute.candidates,
            }
          : null,
      };
    }
  }

  const pluginRelayBin = fileURLToPath(new URL('../bin/relay.mjs', import.meta.url));
  const manualUri = new URL('../docs/USER_MANUAL.md', import.meta.url).href;
  const schtasksCreate = `schtasks /Create /SC MINUTE /MO 15 /TN "QuotaRelayTick" /TR "\\"${process.execPath}\\" \\"${pluginRelayBin}\\" tick --all" /F`;
  const schtasksDelete = 'schtasks /Delete /TN "QuotaRelayTick" /F';
  const cronEntry = `*/15 * * * * "${process.execPath}" "${pluginRelayBin}" tick --all >> ~/.gemini/antigravity/quota-relay-data/cron.log 2>&1`;

  return {
    dataDir,
    platform: process.platform,
    manualUri,
    registry: reg,
    quotasUpdatedAt: quotaData.updatedAt,
    quotaStale,
    engines: quotaData.engines,
    modelCatalog: MODEL_CATALOG,
    effortLevels: EFFORT_LEVELS,
    project,
    automation: {
      sidecarId: 'agent-relay-tick',
      platform: process.platform,
      schtasksCreate,
      schtasksDelete,
      cronEntry,
    },
  };
}
