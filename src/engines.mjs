/**
 * Multi-engine registry, live zero-token quota probes, cooldown caching,
 * and headless turn executors for:
 *   1. Antigravity (Gemini pool: `agy`, 3P Claude/GPT pool: `agy-3p`)
 *   2. OpenAI Codex CLI (`codex`)
 *   3. Claude Code CLI (`claude`)
 *   4. OpenCode CLI (`opencode`)
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { MODEL_CATALOG } from './schema.mjs';

const IS_WIN = process.platform === 'win32';
const HOME = os.homedir();

export const ENGINE_DEFS = {
  agy: {
    id: 'agy',
    label: 'Antigravity (Gemini)',
    shortLabel: 'AGY Gemini',
    vendor: 'google',
    tier: 1,
    probeMode: 'active',
    nativeSchema: true,
    quotaGroup: 'Gemini Models',
    bucket5h: 'gemini-5h',
    bucketWeekly: 'gemini-weekly',
    candidates: IS_WIN
      ? [
          path.join(HOME, 'AppData', 'Local', 'agy', 'bin', 'agy.exe'),
          'agy.exe',
          'agy',
        ]
      : ['agy'],
  },
  'agy-3p': {
    id: 'agy-3p',
    label: 'Antigravity (Claude/GPT)',
    shortLabel: 'AGY 3P',
    vendor: 'anthropic',
    tier: 1,
    probeMode: 'active',
    nativeSchema: true,
    quotaGroup: 'Claude and GPT models',
    bucket5h: '3p-5h',
    bucketWeekly: '3p-weekly',
    candidates: IS_WIN
      ? [
          path.join(HOME, 'AppData', 'Local', 'agy', 'bin', 'agy.exe'),
          'agy.exe',
          'agy',
        ]
      : ['agy'],
  },
  codex: {
    id: 'codex',
    label: 'OpenAI Codex CLI',
    shortLabel: 'Codex',
    vendor: 'openai',
    tier: 1,
    probeMode: 'active',
    nativeSchema: true,
    candidates: IS_WIN
      ? [
          path.join(HOME, 'AppData', 'Roaming', 'npm', 'codex.cmd'),
          'codex.cmd',
          'codex.exe',
          'codex',
        ]
      : ['codex'],
  },
  claude: {
    id: 'claude',
    label: 'Claude Code CLI',
    shortLabel: 'Claude Code',
    vendor: 'anthropic',
    tier: 1,
    probeMode: 'passive',
    nativeSchema: true,
    candidates: IS_WIN
      ? [
          path.join(HOME, '.local', 'bin', 'claude.exe'),
          path.join(HOME, 'AppData', 'Roaming', 'npm', 'claude.cmd'),
          path.join(HOME, 'AppData', 'Local', 'AnthropicClaude', 'claude.exe'),
          'claude.exe',
          'claude.cmd',
          'claude',
        ]
      : [path.join(HOME, '.local', 'bin', 'claude'), 'claude'],
  },
  opencode: {
    id: 'opencode',
    label: 'OpenCode CLI',
    shortLabel: 'OpenCode',
    vendor: 'multi',
    tier: 2,
    probeMode: 'passive',
    nativeSchema: false,
    candidates: IS_WIN
      ? [
          path.join(HOME, '.opencode', 'bin', 'opencode.exe'),
          path.join(HOME, 'AppData', 'Roaming', 'npm', 'opencode.cmd'),
          path.join(HOME, 'AppData', 'Local', 'Microsoft', 'WinGet', 'Links', 'opencode.exe'),
          'opencode.exe',
          'opencode.cmd',
          'opencode',
        ]
      : [path.join(HOME, '.opencode', 'bin', 'opencode'), 'opencode'],
  },
};

function findOnPath(cmdName) {
  if (path.isAbsolute(cmdName)) {
    return fs.existsSync(cmdName) ? cmdName : null;
  }
  const pathEnv = process.env.PATH || process.env.Path || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const full = path.join(dir, cmdName);
    if (fs.existsSync(full)) return full;
  }
  return null;
}

export function resolveEngineBinary(engineId) {
  const def = ENGINE_DEFS[engineId];
  if (!def) return null;
  for (const cand of def.candidates) {
    const found = findOnPath(cand);
    if (found) return found;
  }
  return null;
}

export function detectInstalledEngines() {
  const out = {};
  for (const id of Object.keys(ENGINE_DEFS)) {
    const bin = resolveEngineBinary(id);
    out[id] = {
      ...ENGINE_DEFS[id],
      installed: Boolean(bin),
      binaryPath: bin,
    };
  }
  return out;
}

/**
 * Spawn a command safely across Windows (.cmd / .exe) and POSIX.
 */
function runCommand(bin, args, { cwd, input = null, timeoutMs = 30000, env = process.env } = {}) {
  return new Promise((resolve) => {
    const isCmdShim = IS_WIN && /\.(cmd|bat)$/i.test(bin);
    const spawnCmd = isCmdShim ? process.env.ComSpec || 'cmd.exe' : bin;
    const spawnArgs = isCmdShim ? ['/d', '/c', bin, ...args] : args;

    const child = spawn(spawnCmd, spawnArgs, {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {}
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {}
      }, 2000).unref();
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    if (input !== null && input !== undefined) {
      child.stdin.write(input);
    }
    child.stdin.end();

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({
        exitCode: -1,
        stdout,
        stderr: stderr + '\n' + err.message,
        timedOut,
      });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        exitCode: typeof code === 'number' ? code : -1,
        stdout,
        stderr,
        timedOut,
      });
    });
  });
}

function parseJsonLoose(text) {
  if (!text || !text.trim()) return null;
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {}
  // Try last JSON object line (NDJSON or log prefix)
  const lines = trimmed.split(/\r?\n/).reverse();
  for (const line of lines) {
    const t = line.trim();
    if (t.startsWith('{') && t.endsWith('}')) {
      try {
        return JSON.parse(t);
      } catch {}
    }
  }
  // Try outermost braces
  const first = trimmed.indexOf('{');
  const last = trimmed.lastIndexOf('}');
  if (first !== -1 && last > first) {
    try {
      return JSON.parse(trimmed.slice(first, last + 1));
    } catch {}
  }
  return null;
}

/**
 * Probe Antigravity (`agy usage --json`) once for both Gemini and 3P pools.
 */
async function probeAntigravityPools(binPath) {
  const nowIso = new Date().toISOString();
  const res = await runCommand(binPath, ['usage', '--json'], { timeoutMs: 25000 });
  const payload = parseJsonLoose(res.stdout);
  if (res.exitCode !== 0 || !payload) {
    const errMsg = (res.stderr || res.stdout || 'agy usage failed').trim().slice(0, 240);
    return {
      agy: {
        engineId: 'agy',
        installed: true,
        probeMode: 'active',
        status: 'error',
        error: errMsg,
        probedAt: nowIso,
      },
      'agy-3p': {
        engineId: 'agy-3p',
        installed: true,
        probeMode: 'active',
        status: 'error',
        error: errMsg,
        probedAt: nowIso,
      },
    };
  }

  return normalizeAntigravityPools(payload, nowIso);
}

function unknownQuota() {
  return { status: 'unavailable', quotaModel: 'unknown', error: 'Unrecognized or incomplete quota data' };
}

function sharedQuota() {
  return {
    status: 'ok', quotaModel: 'shared_or_payg', hasFiveHourCap: false,
    fiveHourRemainingPct: null, fiveHourResetAt: null,
    weeklyRemainingPct: null, weeklyResetAt: null,
  };
}

export function normalizeAntigravityPools(payload, nowIso = new Date().toISOString()) {
  const data = payload?.command?.data;
  const groups = data?.groups;
  // An empty or failed response is not evidence of available credits.
  if (!Array.isArray(groups) || !groups.length || payload?.error || payload?.command?.error) {
    const hint = String(data?.description || '').split(/\r?\n/)[0].slice(0, 120);
    const shared = /\b(payg|pay[- ]as[- ]you[- ]go|shared (?:credits|quota|pool))\b/i.test(hint);
    const quota = shared && !payload?.error && !payload?.command?.error
      ? { ...sharedQuota(), planHint: hint } : unknownQuota();
    return Object.fromEntries(['agy', 'agy-3p'].map(engineId => [engineId, {
      engineId, installed: true, probeMode: 'active', probedAt: nowIso, ...quota,
    }]));
  }

  const mapGroup = (engineId, def) => {
    const grp =
      groups.find((g) => g?.name === def.quotaGroup) ||
      groups.find((g) => Array.isArray(g?.buckets) && g.buckets.some((b) => b && (b.id === def.bucket5h || b.id === def.bucketWeekly)));
    if (!grp) {
      return {
        engineId,
        installed: true,
        probeMode: 'active',
        status: 'unavailable',
        error: `Quota group "${def.quotaGroup}" not present on this plan`,
        probedAt: nowIso,
      };
    }
    const buckets = Array.isArray(grp.buckets) ? grp.buckets.filter(Boolean) : [];
    const b5 = buckets.find(b => b.window === '5h' || b.id === def.bucket5h);
    const bw = buckets.find(b => b.window === 'weekly' || b.id === def.bucketWeekly);
    if ((!b5 && !bw) || buckets.some(b => (b !== b5 && b !== bw) ||
        !Number.isFinite(b.remaining_fraction) || b.remaining_fraction < 0 || b.remaining_fraction > 1)) {
      return { engineId, installed: true, probeMode: 'active', probedAt: nowIso, ...unknownQuota() };
    }
    const fivePct = b5 ? Math.round(b5.remaining_fraction * 1000) / 10 : null;
    const weeklyPct = bw ? Math.round(bw.remaining_fraction * 1000) / 10 : null;
    const hasFiveHourCap = Boolean(b5);
    const quotaModel = b5 ? (bw ? 'dual_window' : 'five_hour_only') : 'weekly_only';

    return {
      engineId,
      installed: true,
      probeMode: 'active',
      quotaModel,
      hasFiveHourCap,
      status: 'ok',
      fiveHourRemainingPct: fivePct,
      fiveHourResetAt: b5?.reset_time || null,
      weeklyRemainingPct: weeklyPct,
      weeklyResetAt: bw?.reset_time || null,
      planHint: grp.description || grp.name,
      probedAt: nowIso,
    };
  };

  return {
    agy: mapGroup('agy', ENGINE_DEFS.agy),
    'agy-3p': mapGroup('agy-3p', ENGINE_DEFS['agy-3p']),
  };
}

// Use explicit durations in either slot. Plan names and credit flags do not override windows.
export function normalizeCodexRateLimits(rl = {}) {
  const buckets = [rl?.primary, rl?.secondary].filter(b => b != null);
  if (!buckets.length) {
    return rl?.credits?.unlimited === true || rl?.credits?.hasCredits === true
      ? sharedQuota() : unknownQuota();
  }
  const b5 = buckets.find(b => b.windowDurationMins === 300);
  const bw = buckets.find(b => b.windowDurationMins === 10080);
  if (Number(!!b5) + Number(!!bw) !== buckets.length ||
      buckets.some(b => !Number.isFinite(b.usedPercent) || b.usedPercent < 0)) {
    return unknownQuota();
  }
  const remaining = b => b ? Math.max(0, Math.round((100 - b.usedPercent) * 10) / 10) : null;
  const reset = b => {
    if (!Number.isFinite(b?.resetsAt)) return null;
    const date = new Date(b.resetsAt * 1000);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  };
  return {
    status: 'ok',
    quotaModel: b5 ? (bw ? 'dual_window' : 'five_hour_only') : 'weekly_only',
    hasFiveHourCap: Boolean(b5),
    fiveHourRemainingPct: remaining(b5),
    fiveHourResetAt: reset(b5),
    weeklyRemainingPct: remaining(bw),
    weeklyResetAt: reset(bw),
    planType: rl.planType || null,
    planHint: rl.planType ? 'ChatGPT ' + String(rl.planType).toUpperCase() : 'Codex',
  };
}

/**
 * Probe Codex CLI via official `codex app-server --stdio` JSON-RPC `account/rateLimits/read`.
 */
function probeCodexQuota(binPath) {
  return new Promise((resolve) => {
    const nowIso = new Date().toISOString();
    const isCmdShim = IS_WIN && /\.(cmd|bat)$/i.test(binPath);
    const child = spawn(
      isCmdShim ? process.env.ComSpec || 'cmd.exe' : binPath,
      isCmdShim ? ['/d', '/c', binPath, 'app-server', '--stdio'] : ['app-server', '--stdio'],
      {
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      }
    );

    let done = false;
    let buf = '';
    let stderr = '';

    const finish = (obj) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {}
      resolve(obj);
    };

    const timer = setTimeout(() => {
      finish({
        engineId: 'codex',
        installed: true,
        probeMode: 'active',
        status: 'error',
        error: 'Timed out waiting for codex app-server account/rateLimits/read',
        probedAt: nowIso,
      });
    }, 12000);

    const send = (msg) => {
      try {
        child.stdin.write(JSON.stringify(msg) + '\n');
      } catch {}
    };

    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id === 1) {
          send({ jsonrpc: '2.0', method: 'initialized', params: {} });
          send({ jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read', params: {} });
        } else if (msg.id === 2) {
          if (msg.error) {
            return finish({
              engineId: 'codex',
              installed: true,
              probeMode: 'active',
              status: 'error',
              error: msg.error.message || JSON.stringify(msg.error),
              probedAt: nowIso,
            });
          }
          const rl = msg.result?.rateLimitsByLimitId?.codex || msg.result?.rateLimits || {};
          const parsed = normalizeCodexRateLimits(rl);
          return finish({
            engineId: 'codex',
            installed: true,
            probeMode: 'active',
            ...parsed,
            probedAt: nowIso,
          });
        }
      }
    });

    child.stderr.on('data', (c) => {
      stderr += c.toString('utf8');
    });

    child.on('error', (err) => {
      finish({
        engineId: 'codex',
        installed: true,
        probeMode: 'active',
        status: 'error',
        error: err.message,
        probedAt: nowIso,
      });
    });

    child.on('close', () => {
      if (!done) {
        finish({
          engineId: 'codex',
          installed: true,
          probeMode: 'active',
          status: 'error',
          error: (stderr || 'codex app-server exited before responding').trim().slice(0, 240),
          probedAt: nowIso,
        });
      }
    });

    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'agent-relay', version: '0.3.0' } },
    });
  });
}

/**
 * Marketplace-compliant Claude Code availability check.
 * Never reads third-party credential files (~/.claude/.credentials.json) or calls
 * undocumented internal OAuth endpoints. Defaults cleanly to passive 429 cooldown
 * mode; if the user explicitly opts in with AGENT_RELAY_CLAUDE_CCLEFT=1 and has
 * installed the open-source `ccleft` CLI, invokes it cleanly as a subprocess.
 */
async function probeClaudeQuota(installed) {
  const nowIso = new Date().toISOString();
  if (!installed) {
    return {
      engineId: 'claude',
      installed: false,
      probeMode: 'passive',
      status: 'not_installed',
      planHint: 'Install claude CLI to activate',
      probedAt: nowIso,
    };
  }

  if (process.env.AGENT_RELAY_CLAUDE_CCLEFT === '1') {
    const ccleftBin = findOnPath(IS_WIN ? 'ccleft.exe' : 'ccleft') || findOnPath('ccleft');
    if (ccleftBin) {
      const res = await runCommand(ccleftBin, ['--json'], { timeoutMs: 10000 });
      const parsed = parseJsonLoose(res.stdout);
      const entry = Array.isArray(parsed)
        ? parsed.find((x) => /claude/i.test(x?.provider || x?.name || ''))
        : parsed?.claude || parsed;
      const fivePct =
        typeof entry?.five_hour_remaining_pct === 'number'
          ? entry.five_hour_remaining_pct
          : typeof entry?.remaining_pct === 'number'
            ? entry.remaining_pct
            : null;
      if (res.exitCode === 0 && fivePct !== null) {
        return {
          engineId: 'claude',
          installed: true,
          probeMode: 'active',
          status: 'ok',
          fiveHourRemainingPct: Math.max(0, Math.min(100, Math.round(fivePct * 10) / 10)),
          fiveHourResetAt: entry.five_hour_reset_at || entry.reset_at || null,
          weeklyRemainingPct:
            typeof entry.weekly_remaining_pct === 'number' ? entry.weekly_remaining_pct : null,
          weeklyResetAt: entry.weekly_reset_at || null,
          planHint: 'Claude Code (ccleft opt-in)',
          probedAt: nowIso,
        };
      }
    }
  }

  return {
    engineId: 'claude',
    installed: true,
    probeMode: 'passive',
    status: 'ok',
    fiveHourRemainingPct: null,
    fiveHourResetAt: null,
    weeklyRemainingPct: null,
    weeklyResetAt: null,
    planHint: 'Passive 429 cooldown mode',
    probedAt: nowIso,
  };
}

/**
 * Inspect OpenCode local config for configured model/providers.
 * OpenCode operates with passive 429 cooldown tracking across providers.
 */
async function probeOpenCodeStatus(installed) {
  const nowIso = new Date().toISOString();
  if (!installed) {
    return {
      engineId: 'opencode',
      installed: false,
      probeMode: 'passive',
      status: 'not_installed',
      planHint: 'Install opencode CLI to activate',
      probedAt: nowIso,
    };
  }

  let configuredModel = '';
  const cfgCandidates = [
    path.join(HOME, '.config', 'opencode', 'opencode.json'),
    path.join(HOME, '.config', 'opencode', 'opencode.jsonc'),
    path.join(HOME, 'AppData', 'Roaming', 'opencode', 'opencode.json'),
  ];
  for (const cfgPath of cfgCandidates) {
    if (fs.existsSync(cfgPath)) {
      try {
        const text = (await fsp.readFile(cfgPath, 'utf8')).replace(/^\s*\/\/.*$/gm, '');
        const parsed = JSON.parse(text);
        if (parsed?.model) configuredModel = String(parsed.model);
        break;
      } catch {}
    }
  }

  return {
    engineId: 'opencode',
    installed: true,
    probeMode: 'passive',
    status: 'ok',
    fiveHourRemainingPct: null,
    fiveHourResetAt: null,
    weeklyRemainingPct: null,
    weeklyResetAt: null,
    planHint: configuredModel ? `Model: ${configuredModel}` : 'Multi-provider (passive cooldown)',
    probedAt: nowIso,
  };
}

export async function loadQuotaCache(cachePath) {
  if (!cachePath || !fs.existsSync(cachePath)) {
    return { updatedAt: null, engines: {}, cooldowns: {} };
  }
  try {
    const parsed = JSON.parse(await fsp.readFile(cachePath, 'utf8'));
    return {
      updatedAt: parsed.updatedAt || null,
      engines: parsed.format === 2 ? parsed.engines || {} : {},
      cooldowns: parsed.cooldowns || {},
    };
  } catch {
    return { updatedAt: null, engines: {}, cooldowns: {} };
  }
}

export async function saveQuotaCache(cachePath, cache) {
  if (!cachePath) return;
  await fsp.mkdir(path.dirname(cachePath), { recursive: true });
  await fsp.writeFile(cachePath, JSON.stringify({ ...cache, format: 2 }, null, 2), 'utf8');
}

export async function markEngineCooldown({
  cachePath,
  engineId,
  resetAtIso = null,
  reason = 'rate_limit',
  fallbackMinutes = 30,
}) {
  const cache = await loadQuotaCache(cachePath);
  const until =
    resetAtIso && Date.parse(resetAtIso) > Date.now()
      ? resetAtIso
      : new Date(Date.now() + fallbackMinutes * 60 * 1000).toISOString();
  cache.cooldowns[engineId] = {
    cooldownUntil: until,
    reason,
    recordedAt: new Date().toISOString(),
  };
  await saveQuotaCache(cachePath, cache);
  return cache.cooldowns[engineId];
}

/**
 * Smart zero-spam quota probe across all configured engines:
 * - Respects cache TTL unless `force: true`
 * - Skips probing engines known to be below threshold until their cached `fiveHourResetAt` passes
 */
export async function probeAllQuotas({
  cachePath,
  force = false,
  ttlSec = 300,
  minFiveHourPct = 20,
} = {}) {
  // Enforce conservative 5-minute floor on non-forced background probes (ToS-friendly)
  const effectiveTtlSec = Math.max(300, Number(ttlSec) || 300);
  const installed = detectInstalledEngines();
  const cache = await loadQuotaCache(cachePath);
  const now = Date.now();
  const results = {};

  const shouldReuseCached = (id) => {
    if (force) return false;
    const prev = cache.engines[id];
    if (!prev || !prev.probedAt || !installed[id]?.installed) return false;
    const ageSec = (now - Date.parse(prev.probedAt)) / 1000;
    if (ageSec < effectiveTtlSec && prev.status === 'ok') return true;
    // Zero-spam sleep: if exhausted and reset time is still in the future, skip probing
    if (
      prev.status === 'ok' &&
      typeof prev.fiveHourRemainingPct === 'number' &&
      prev.fiveHourRemainingPct < minFiveHourPct &&
      prev.fiveHourResetAt &&
      Date.parse(prev.fiveHourResetAt) > now
    ) {
      return true;
    }
    return false;
  };

  const probeJobs = [];

  // 1. Antigravity (single CLI call feeds both `agy` and `agy-3p`)
  if (!installed.agy.installed) {
    results.agy = {
      engineId: 'agy',
      installed: false,
      probeMode: 'active',
      status: 'not_installed',
      probedAt: new Date(now).toISOString(),
    };
    results['agy-3p'] = {
      engineId: 'agy-3p',
      installed: false,
      probeMode: 'active',
      status: 'not_installed',
      probedAt: new Date(now).toISOString(),
    };
  } else if (shouldReuseCached('agy') && shouldReuseCached('agy-3p')) {
    results.agy = { ...cache.engines.agy, fromCache: true };
    results['agy-3p'] = { ...cache.engines['agy-3p'], fromCache: true };
  } else {
    probeJobs.push(
      probeAntigravityPools(installed.agy.binaryPath).then((pools) => {
        results.agy = pools.agy;
        results['agy-3p'] = pools['agy-3p'];
      })
    );
  }

  // 2. Codex CLI
  if (!installed.codex.installed) {
    results.codex = {
      engineId: 'codex',
      installed: false,
      probeMode: 'active',
      status: 'not_installed',
      probedAt: new Date(now).toISOString(),
    };
  } else if (shouldReuseCached('codex')) {
    results.codex = { ...cache.engines.codex, fromCache: true };
  } else {
    probeJobs.push(
      probeCodexQuota(installed.codex.binaryPath).then((q) => {
        results.codex = q;
      })
    );
  }

  // 3. Claude Code
  if (shouldReuseCached('claude')) {
    results.claude = { ...cache.engines.claude, fromCache: true };
  } else {
    probeJobs.push(
      probeClaudeQuota(installed.claude.installed).then((q) => {
        results.claude = q;
      })
    );
  }

  // 4. OpenCode
  if (shouldReuseCached('opencode')) {
    results.opencode = { ...cache.engines.opencode, fromCache: true };
  } else {
    probeJobs.push(
      probeOpenCodeStatus(installed.opencode.installed).then((q) => {
        results.opencode = q;
      })
    );
  }

  await Promise.all(probeJobs);

  // Merge active cooldown annotations and clean up expired cooldowns
  for (const id of Object.keys(ENGINE_DEFS)) {
    const cd = cache.cooldowns[id];
    if (cd && Date.parse(cd.cooldownUntil) > now) {
      results[id].cooldownUntil = cd.cooldownUntil;
      results[id].cooldownReason = cd.reason;
    } else {
      delete results[id].cooldownUntil;
      delete results[id].cooldownReason;
      delete cache.cooldowns[id];
    }
    results[id].label = ENGINE_DEFS[id].label;
    results[id].shortLabel = ENGINE_DEFS[id].shortLabel;
    results[id].vendor = ENGINE_DEFS[id].vendor;
    results[id].tier = ENGINE_DEFS[id].tier;
    results[id].nativeSchema = ENGINE_DEFS[id].nativeSchema;
    results[id].binaryPath = installed[id].binaryPath;
  }

  cache.updatedAt = new Date().toISOString();
  cache.engines = results;
  await saveQuotaCache(cachePath, cache);

  return {
    updatedAt: cache.updatedAt,
    engines: results,
  };
}

export function isQuotaError(text = '', exitCode = 0) {
  if (exitCode === 0) return false;
  return /\b429\b|RESOURCE_EXHAUSTED|rate[_\s-]?limit|usage\s+limit|quota\s+(exceeded|exhausted|limit)|too\s+many\s+requests|5-hour.*limit/i.test(
    text
  );
}

/**
 * Extract structured handoff object from CLI output or from the explicit file written by the agent.
 */
async function readStructuredResult(engineId, stdout, outHandoffFile) {
  // 1. Prefer explicit handoff output file if written cleanly (Codex `-o` writes here directly)
  if (outHandoffFile && fs.existsSync(outHandoffFile)) {
    try {
      const txt = await fsp.readFile(outHandoffFile, 'utf8');
      const parsed = parseJsonLoose(txt);
      if (parsed && typeof parsed === 'object' && parsed.task_id) {
        return parsed;
      }
    } catch {}
  }

  // 2. Parse stdout wrapper per engine
  const parsedOut = parseJsonLoose(stdout);
  if (!parsedOut) return null;

  // Claude Code `--output-format json --json-schema` puts validated JSON in `structured_output`
  if (parsedOut.structured_output && typeof parsedOut.structured_output === 'object') {
    return parsedOut.structured_output;
  }
  // Antigravity `agy -p --output-format json --json-schema` puts response text in `response`
  if (typeof parsedOut.response === 'string') {
    const inner = parseJsonLoose(parsedOut.response);
    if (inner && typeof inner === 'object' && inner.task_id) return inner;
  }
  // Direct handoff object
  if (parsedOut.task_id && parsedOut.status) {
    return parsedOut;
  }
  return null;
}

/**
 * Normalize reasoning effort to the closest level supported by the target engine & model.
 */
function clampEffort(effort, supported) {
  if (!effort || !supported || supported.length === 0) return null;
  if (supported.includes(effort)) return effort;
  const ladder = ['low', 'medium', 'high', 'xhigh', 'max'];
  const idx = ladder.indexOf(effort);
  if (idx === -1) return null;
  // Walk downward first, then upward
  for (let i = idx - 1; i >= 0; i--) {
    if (supported.includes(ladder[i])) return ladder[i];
  }
  for (let i = idx + 1; i < ladder.length; i++) {
    if (supported.includes(ladder[i])) return ladder[i];
  }
  return supported[0];
}

/**
 * Pure helper constructing exact vendor CLI arguments for model + reasoning effort.
 * Exported so unit tests verify every engine's flag translation cleanly.
 */
export function buildEngineExecArgs({
  engineId,
  bootstrapPrompt,
  schemaFile,
  schemaInlineJson = null,
  outHandoffFile,
  repoDir,
  readOnly = false,
  model = null,
  effort = null,
}) {
  const cleanModel = model ? String(model).trim() : '';
  const cleanEffort = effort ? String(effort).trim().toLowerCase() : '';

  if (engineId === 'agy' || engineId === 'agy-3p') {
    const args = [
      '-p',
      bootstrapPrompt,
      '--output-format',
      'json',
      '--json-schema',
      schemaFile,
      '--mode',
      readOnly ? 'plan' : 'auto',
    ];
    const catalog = MODEL_CATALOG[engineId] || [];
    const matchedFamily = catalog.find((c) => c.id === cleanModel);
    if (cleanModel) {
      if (matchedFamily && matchedFamily.efforts.length > 0 && cleanEffort) {
        const clamped = clampEffort(cleanEffort, matchedFamily.efforts);
        args.push('--model', `${matchedFamily.id}-${clamped}`, '--effort', clamped);
      } else {
        args.push('--model', cleanModel);
        if (cleanEffort) {
          const clamped = clampEffort(cleanEffort, ['low', 'medium', 'high', 'xhigh', 'max']);
          if (clamped) args.push('--effort', clamped);
        }
      }
    } else if (cleanEffort) {
      const clamped = clampEffort(cleanEffort, ['low', 'medium', 'high', 'xhigh', 'max']);
      if (clamped) args.push('--effort', clamped);
    }
    return args;
  }

  if (engineId === 'codex') {
    const args = [
      'exec',
      '-C',
      repoDir,
      '-s',
      readOnly ? 'read-only' : 'workspace-write',
      '--output-schema',
      schemaFile,
      '-o',
      outHandoffFile,
    ];
    if (cleanModel) {
      args.push('-m', cleanModel);
    }
    if (cleanEffort) {
      const clamped = clampEffort(cleanEffort, ['low', 'medium', 'high', 'xhigh']);
      if (clamped) {
        args.push('-c', `model_reasoning_effort="${clamped}"`);
      }
    }
    args.push('-'); // Read full prompt from stdin cleanly
    return args;
  }

  if (engineId === 'claude') {
    const args = [
      '-p',
      bootstrapPrompt,
      '--output-format',
      'json',
      '--json-schema',
      schemaInlineJson || '{}',
      '--permission-mode',
      readOnly ? 'plan' : 'acceptEdits',
    ];
    if (cleanModel) {
      args.push('--model', cleanModel);
    }
    if (cleanEffort) {
      const clamped = clampEffort(cleanEffort, ['low', 'medium', 'high', 'xhigh', 'max']);
      if (clamped) args.push('--effort', clamped);
    }
    return args;
  }

  if (engineId === 'opencode') {
    const args = ['run', '--format', 'json'];
    if (cleanModel) {
      args.push('--model', cleanModel);
    }
    if (cleanEffort) {
      const clamped = clampEffort(cleanEffort, ['low', 'medium', 'high', 'max']);
      if (clamped) args.push('--variant', clamped);
    }
    args.push(bootstrapPrompt);
    return args;
  }

  return null;
}

/**
 * Execute one atomic turn on the chosen engine adapter.
 * Passes a concise single-line bootstrap instruction referencing `.relay/runtime/current-turn-prompt.md`
 * so Windows cmd.exe quoting and multiline length limits can never corrupt prompts.
 */
export async function executeEngineTurn({
  engineId,
  repoDir,
  promptFile,
  schemaFile,
  outHandoffFile,
  timeoutMs = 600000,
  modelOverride = null,
  effortOverride = null,
  readOnly = false,
  mockRunner = null,
}) {
  if (mockRunner) {
    return await mockRunner({
      engineId,
      repoDir,
      promptFile,
      schemaFile,
      outHandoffFile,
      readOnly,
      modelOverride,
      effortOverride,
    });
  }

  const bin = resolveEngineBinary(engineId);
  if (!bin) {
    return {
      exitCode: -1,
      stdout: '',
      stderr: `Engine "${engineId}" binary is not installed`,
      timedOut: false,
      quotaHit: false,
      handoff: null,
    };
  }

  // Remove stale handoff file from prior turns
  if (outHandoffFile && fs.existsSync(outHandoffFile)) {
    await fsp.unlink(outHandoffFile);
  }

  const relPrompt = path.relative(repoDir, promptFile).replace(/\\/g, '/');
  const relHandoff = path.relative(repoDir, outHandoffFile).replace(/\\/g, '/');
  const bootstrapPrompt =
    `Read ${relPrompt} carefully and execute the assigned Agent Relay turn inside this repository. ` +
    `Write your final handoff JSON strictly matching .relay/handoff.schema.json to ${relHandoff} ` +
    `AND return that exact JSON object as your final response.`;

  const schemaInlineJson =
    engineId === 'claude' ? JSON.stringify(JSON.parse(await fsp.readFile(schemaFile, 'utf8'))) : null;

  const args = buildEngineExecArgs({
    engineId,
    bootstrapPrompt,
    schemaFile,
    schemaInlineJson,
    outHandoffFile,
    repoDir,
    readOnly,
    model: modelOverride,
    effort: effortOverride,
  });

  if (!args) {
    return {
      exitCode: -1,
      stdout: '',
      stderr: `Unsupported engineId: ${engineId}`,
      timedOut: false,
      quotaHit: false,
      handoff: null,
    };
  }

  const input = engineId === 'codex' ? await fsp.readFile(promptFile, 'utf8') : null;
  const res = await runCommand(bin, args, { cwd: repoDir, input, timeoutMs });

  const combinedText = `${res.stderr}\n${res.stdout}`;
  const quotaHit = isQuotaError(combinedText, res.exitCode);
  let handoff = await readStructuredResult(engineId, res.stdout, outHandoffFile);

  // Tier-2 (e.g. OpenCode) 1-shot schema repair if agent finished work cleanly without valid JSON
  if (!handoff && !quotaHit && !res.timedOut && res.exitCode === 0 && engineId === 'opencode') {
    const repairPrompt =
      `Your previous run completed without writing valid JSON to ${relHandoff}. ` +
      `Read ${relPrompt} and .relay/handoff.schema.json, then write ONLY the valid JSON handoff object to ${relHandoff}.`;
    const repairArgs = ['run', '--format', 'json'];
    if (modelOverride) repairArgs.push('--model', modelOverride);
    repairArgs.push(repairPrompt);
    const repRes = await runCommand(bin, repairArgs, { cwd: repoDir, timeoutMs: 120000 });
    handoff = await readStructuredResult(engineId, repRes.stdout, outHandoffFile);
  }

  return {
    ...res,
    quotaHit,
    handoff,
  };
}
