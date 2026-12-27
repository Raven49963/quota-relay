import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { inferEngineForModel, matchesAllowedPaths, validateHandoff } from '../src/schema.mjs';
import { buildEngineExecArgs, normalizeCodexRateLimits, normalizeAntigravityPools, isQuotaError } from '../src/engines.mjs';
import { selectEngineForTask } from '../src/router.mjs';
import {
  addTaskToRepo,
  initRelayRepo,
  loadRelayState,
  resolveBlockedTask,
} from '../src/gatekeeper.mjs';
import { runRelayTick } from '../src/runner.mjs';

async function makeTempGitRepo() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'agent-relay-test-'));
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'relay-test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Relay Test'], { cwd: dir, stdio: 'ignore' });
  await fsp.writeFile(path.join(dir, 'README.md'), '# Demo Repo\n', 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

function makeMockQuotas(overrides = {}) {
  const now = Date.now();
  const base = {
    agy: {
      engineId: 'agy',
      installed: true,
      probeMode: 'active',
      status: 'ok',
      fiveHourRemainingPct: 85,
      fiveHourResetAt: new Date(now + 4 * 3600 * 1000).toISOString(),
      weeklyRemainingPct: 96,
    },
    'agy-3p': {
      engineId: 'agy-3p',
      installed: true,
      probeMode: 'active',
      status: 'ok',
      fiveHourRemainingPct: 100,
      fiveHourResetAt: null,
      weeklyRemainingPct: 100,
    },
    codex: {
      engineId: 'codex',
      installed: true,
      probeMode: 'active',
      status: 'ok',
      fiveHourRemainingPct: 64,
      fiveHourResetAt: new Date(now + 45 * 60 * 1000).toISOString(),
      weeklyRemainingPct: 94,
    },
    claude: {
      engineId: 'claude',
      installed: true,
      probeMode: 'active',
      status: 'ok',
      fiveHourRemainingPct: 70,
      fiveHourResetAt: new Date(now + 3 * 3600 * 1000).toISOString(),
      weeklyRemainingPct: 90,
    },
    opencode: {
      engineId: 'opencode',
      installed: true,
      probeMode: 'passive',
      status: 'ok',
      fiveHourRemainingPct: null,
      fiveHourResetAt: null,
      weeklyRemainingPct: null,
    },
  };
  for (const [k, v] of Object.entries(overrides)) {
    base[k] = { ...base[k], ...v };
  }
  return base;
}

test('validateHandoff strictly enforces schema fields & additionalProperties', () => {
  const validObj = {
    task_id: 'T-01',
    status: 'done',
    summary: 'Implemented add() function and tests',
    verified_facts: ['node --test passed'],
    touched_files: ['src/math.mjs'],
    next_atomic_step: 'Proceed to T-02',
    new_decisions: [{ scope: 'math', rule: 'Use BigInt for precision' }],
    blockers: [],
  };
  assert.equal(validateHandoff(validObj, 'T-01').valid, true);
  assert.equal(validateHandoff(validObj, 'T-02').valid, false);
  assert.equal(validateHandoff({ ...validObj, rogue: 123 }, 'T-01').valid, false);
  assert.equal(validateHandoff({ ...validObj, status: 'maybe' }, 'T-01').valid, false);
});

test('matchesAllowedPaths handles nested globs and Windows separators', () => {
  assert.equal(matchesAllowedPaths('src\\auth\\jwt.mjs', ['src/auth/**']), true);
  assert.equal(matchesAllowedPaths('src/auth/sub/a.mjs', ['src/auth/**']), true);
  assert.equal(matchesAllowedPaths('README.md', ['src/auth/**']), false);
  assert.equal(matchesAllowedPaths('tests/math.test.mjs', ['src/**', 'tests/*.test.mjs']), true);
});

test('selectEngineForTask: earliest-reset-first, heterogeneous review, failover, and OpenCode fallback', () => {
  const quotas = makeMockQuotas();

  // 1. Earliest-Reset-First picks Codex (resets in 45m) over AGY (4h) and Claude (3h)
  const r1 = selectEngineForTask({
    task: { id: 'T-01', role: 'implement', engine_policy: 'any' },
    policy: { scheduling_strategy: 'earliest_reset_first', min_five_hour_pct: 20 },
    quotas,
  });
  assert.equal(r1.selected.engineId, 'codex');

  // 2. Heterogeneous Review of a Codex task picks a non-OpenAI vendor (Claude resets in 3h < AGY 4h)
  const r2 = selectEngineForTask({
    task: { id: 'T-01-REV', role: 'review', review_of_engine: 'codex', engine_policy: 'any' },
    policy: { scheduling_strategy: 'earliest_reset_first', min_review_five_hour_pct: 10 },
    quotas,
  });
  assert.notEqual(r2.selected.vendor, 'openai');
  assert.equal(r2.selected.engineId, 'claude');

  // 3. Cross-engine Debug Failover avoids `codex` if it just failed
  const r3 = selectEngineForTask({
    task: { id: 'T-01', role: 'implement', last_failed_engine: 'codex', engine_policy: 'any' },
    policy: { scheduling_strategy: 'earliest_reset_first', min_five_hour_pct: 20 },
    quotas,
  });
  assert.notEqual(r3.selected.engineId, 'codex');

  // 4. When all active subscription pools are below threshold, passive OpenCode seamlessly takes over!
  const exhaustedQuotas = makeMockQuotas({
    agy: { fiveHourRemainingPct: 5 },
    'agy-3p': { fiveHourRemainingPct: 8 },
    codex: { fiveHourRemainingPct: 12 },
    claude: { fiveHourRemainingPct: 3 },
  });
  const r4 = selectEngineForTask({
    task: { id: 'T-02', role: 'implement', engine_policy: 'any' },
    policy: { min_five_hour_pct: 20 },
    quotas: exhaustedQuotas,
  });
  assert.equal(r4.selected.engineId, 'opencode');
});

test('E2E Gatekeeper: tamper guard, allowed_paths, independent verify, failover, cross-review, and 429 forensics', async () => {
  const repoDir = await makeTempGitRepo();
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'agent-relay-data-'));

  try {
    await initRelayRepo({
      repoDir,
      projectName: 'math-relay',
      policy: { enable_cross_review: true, min_five_hour_pct: 20 },
      tasks: [
        {
          id: 'T-01',
          title: 'Create sum helper with passing assertion',
          allowed_paths: ['src/**'],
          verify_cmds: ['node -e "import(\'./src/sum.mjs\').then(m => { if (m.sum(2, 3) !== 5) process.exit(1); })"'],
        },
        {
          id: 'T-02',
          title: 'Add multiply helper',
          deps: ['T-01'],
          allowed_paths: ['src/**'],
          verify_cmds: ['node -e "import(\'./src/mul.mjs\').then(m => { if (m.mul(3, 4) !== 12) process.exit(1); })"'],
        },
      ],
    });

    const quotas = makeMockQuotas();

    // Turn 1: Engine tampers with SPEC.md AND fails verification -> Gatekeeper must revert SPEC.md and reject
    const turn1 = await runRelayTick({
      repoDir,
      dataDir,
      mockQuotas: quotas,
      mockRunner: async ({ repoDir: dir }) => {
        await fsp.writeFile(path.join(dir, '.relay', 'SPEC.md'), 'HACKED SPEC', 'utf8');
        await fsp.mkdir(path.join(dir, 'src'), { recursive: true });
        await fsp.writeFile(path.join(dir, 'src', 'sum.mjs'), 'export const sum = (a, b) => a - b;\n', 'utf8');
        return {
          exitCode: 0,
          stdout: '',
          stderr: '',
          timedOut: false,
          quotaHit: false,
          handoff: {
            task_id: 'T-01',
            status: 'done',
            summary: 'Claimed done even though sum subtracts',
            verified_facts: ['totally passed'],
            touched_files: ['src/sum.mjs'],
            next_atomic_step: 'Move on',
            new_decisions: [],
            blockers: [],
          },
        };
      },
    });
    assert.equal(turn1.accepted, false);
    assert.equal(turn1.outcome, 'failed_gate');
    assert.ok(turn1.violations.some((v) => v.includes('SPEC.md')));
    assert.ok(turn1.violations.some((v) => v.includes('Independent verification failed')));
    const restoredSpec = await fsp.readFile(path.join(repoDir, '.relay', 'SPEC.md'), 'utf8');
    assert.ok(restoredSpec.includes('# Project Specification: math-relay'));

    // Turn 2: Automatic cross-engine failover (different engine from turn1) fixes code -> passes verify & spawns T-01-REV
    const turn2 = await runRelayTick({
      repoDir,
      dataDir,
      mockQuotas: quotas,
      mockRunner: async ({ engineId, repoDir: dir }) => {
        assert.notEqual(engineId, turn1.selectedEngine, 'Must fail over to another engine');
        await fsp.writeFile(path.join(dir, 'src', 'sum.mjs'), 'export const sum = (a, b) => a + b;\n', 'utf8');
        return {
          exitCode: 0,
          stdout: '',
          stderr: '',
          timedOut: false,
          quotaHit: false,
          handoff: {
            task_id: 'T-01',
            status: 'done',
            summary: 'Fixed sum() to add numbers and verified.',
            verified_facts: ['sum(2, 3) === 5'],
            touched_files: ['src/sum.mjs'],
            next_atomic_step: 'Review T-01',
            new_decisions: [{ scope: 'math', rule: 'Export pure ESM named functions from src/*.mjs' }],
            blockers: [],
          },
        };
      },
    });
    assert.equal(turn2.accepted, true);
    assert.equal(turn2.outcome, 'done');
    assert.ok(turn2.commitHash);

    const afterT1 = await loadRelayState(repoDir);
    assert.equal(afterT1.decisions.length, 1);
    assert.equal(afterT1.decisions[0].id, 'D-01');
    const revTask = afterT1.tasksConfig.tasks.find((t) => t.id === 'T-01-REV');
    assert.ok(revTask, 'Cross-review task must be auto-enqueued');

    // Turn 3: Heterogeneous review task runs on a different vendor from turn2
    const turn3 = await runRelayTick({
      repoDir,
      dataDir,
      mockQuotas: quotas,
      mockRunner: async ({ engineId, readOnly }) => {
        assert.equal(readOnly, true);
        assert.notEqual(engineId, turn2.selectedEngine);
        return {
          exitCode: 0,
          stdout: '',
          stderr: '',
          timedOut: false,
          quotaHit: false,
          handoff: {
            task_id: 'T-01-REV',
            status: 'done',
            summary: 'LGTM: clean implementation matching SPEC and D-01.',
            verified_facts: ['Verified src/sum.mjs diff'],
            touched_files: [],
            next_atomic_step: 'Proceed to T-02',
            new_decisions: [],
            blockers: [],
          },
        };
      },
    });
    assert.equal(turn3.accepted, true);
    assert.equal(turn3.taskId, 'T-01-REV');

    // Turn 4: T-02 hits mid-turn 429 quota crash -> deterministic forensics handoff + cooldown
    const turn4 = await runRelayTick({
      repoDir,
      dataDir,
      mockQuotas: quotas,
      mockRunner: async ({ repoDir: dir }) => {
        await fsp.writeFile(path.join(dir, 'src', 'mul.mjs'), '// partial wip\n', 'utf8');
        return {
          exitCode: 1,
          stdout: '',
          stderr: 'HTTP 429 RESOURCE_EXHAUSTED: 5-hour usage limit reached',
          timedOut: false,
          quotaHit: true,
          handoff: null,
        };
      },
    });
    assert.equal(turn4.forensic, true);
    assert.equal(turn4.status, 'interrupted');
    assert.ok(turn4.handoff.touched_files.includes('src/mul.mjs'));
    assert.ok(fs.existsSync(path.join(repoDir, '.relay', 'HANDOFF.md')));

    // Verify human blocker resolution works cleanly
    await addTaskToRepo(repoDir, {
      id: 'T-03',
      title: 'Blocked decision test',
      status: 'blocked_design_conflict',
    });
    const resolved = await resolveBlockedTask(repoDir, {
      taskId: 'T-03',
      resolutionNote: 'Approved using ESM',
      addDecision: { scope: 'build', rule: 'Stick to native Node ESM with zero bundler' },
      reopen: true,
    });
    assert.equal(resolved.status, 'pending');
    const finalState = await loadRelayState(repoDir);
    assert.equal(finalState.decisions.length, 2);
  } finally {
    await fsp.rm(repoDir, { recursive: true, force: true });
    await fsp.rm(dataDir, { recursive: true, force: true });
  }
});

test('buildEngineExecArgs translates model and reasoning effort across all 5 engine pools', () => {
  const agyArgs = buildEngineExecArgs({
    engineId: 'agy',
    bootstrapPrompt: 'run',
    schemaFile: 's.json',
    model: 'gemini-4-neon',
    effort: 'xhigh',
  });
  assert.ok(agyArgs.includes('--model'));
  assert.ok(agyArgs.includes('gemini-4-neon-xhigh'));
  assert.ok(agyArgs.includes('--effort'));
  assert.ok(agyArgs.includes('xhigh'));

  // agy-3p claude-sonnet-5-5 supports up to high -> xhigh safely clamps to high
  const agy3pArgs = buildEngineExecArgs({
    engineId: 'agy-3p',
    bootstrapPrompt: 'run',
    schemaFile: 's.json',
    model: 'claude-sonnet-5-5',
    effort: 'xhigh',
  });
  assert.ok(agy3pArgs.includes('claude-sonnet-5-5-high'));
  assert.ok(agy3pArgs.includes('high'));

  // Codex uses -m and -c model_reasoning_effort="..." and clamps max -> xhigh
  const codexArgs = buildEngineExecArgs({
    engineId: 'codex',
    repoDir: '/repo',
    schemaFile: 's.json',
    outHandoffFile: 'out.json',
    model: 'gpt-5.5',
    effort: 'max',
  });
  assert.ok(codexArgs.includes('-m'));
  assert.ok(codexArgs.includes('gpt-5.5'));
  assert.ok(codexArgs.includes('model_reasoning_effort="xhigh"'));

  // Claude Code uses --model and --effort max
  const claudeArgs = buildEngineExecArgs({
    engineId: 'claude',
    bootstrapPrompt: 'run',
    schemaInlineJson: '{}',
    model: 'opus',
    effort: 'max',
  });
  assert.ok(claudeArgs.includes('--model'));
  assert.ok(claudeArgs.includes('opus'));
  assert.ok(claudeArgs.includes('--effort'));
  assert.ok(claudeArgs.includes('max'));

  // OpenCode uses --model and --variant
  const ocArgs = buildEngineExecArgs({
    engineId: 'opencode',
    bootstrapPrompt: 'run',
    model: 'anthropic/claude-sonnet-4-6',
    effort: 'high',
  });
  assert.ok(ocArgs.includes('--model'));
  assert.ok(ocArgs.includes('anthropic/claude-sonnet-4-6'));
  assert.ok(ocArgs.includes('--variant'));
  assert.ok(ocArgs.includes('high'));
});

test('Router infers compatible engine from per-task model & compliance check has zero credential snooping', async () => {
  assert.equal(inferEngineForModel('gpt-5.5'), 'codex');
  assert.equal(inferEngineForModel('gemini-4-neon'), 'agy');
  assert.equal(inferEngineForModel('claude-opus-5-5'), 'agy-3p');
  assert.equal(inferEngineForModel('opus'), 'claude');
  assert.equal(inferEngineForModel('openai/gpt-5.5'), 'opencode');

  const quotas = makeMockQuotas();
  const routed = selectEngineForTask({
    task: { id: 'T-09', role: 'implement', engine_policy: 'any', model: 'gemini-4-neon', effort: 'high' },
    policy: { scheduling_strategy: 'earliest_reset_first', min_five_hour_pct: 20 },
    quotas,
  });
  // Even though codex resets sooner, explicit gemini-4-neon routes safely to agy
  assert.equal(routed.selected.engineId, 'agy');

  // Marketplace security compliance guard: ensure engines.mjs never reads ~/.claude/.credentials.json
  const engSource = await fsp.readFile(new URL('../src/engines.mjs', import.meta.url), 'utf8');
  assert.ok(!engSource.includes('api.anthropic.com/api/oauth/usage'));
  assert.ok(!engSource.includes("path.join(HOME, '.claude', '.credentials.json')"));
});

test('Weekly-only responses can carry a task when a dual-window engine falls below its floor', () => {
  // 1. ChatGPT Pro where primary is a 7-day (10080 min) weekly bucket and no 300-min 5h bucket exists
  const proNorm = normalizeCodexRateLimits({
    planType: 'pro',
    primary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: 1800000000 },
    secondary: null,
    credits: { unlimited: false },
  });
  assert.equal(proNorm.hasFiveHourCap, false);
  assert.equal(proNorm.quotaModel, 'weekly_only');
  assert.equal(proNorm.fiveHourRemainingPct, null);
  assert.equal(proNorm.weeklyRemainingPct, 88);

  // 2. ChatGPT Pro where primary is null and secondary holds the 7-day weekly bucket
  const proSecondaryOnly = normalizeCodexRateLimits({
    planType: 'pro',
    primary: null,
    secondary: { usedPercent: 5, windowDurationMins: 10080, resetsAt: 1800000000 },
  });
  assert.equal(proSecondaryOnly.hasFiveHourCap, false);
  assert.equal(proSecondaryOnly.quotaModel, 'weekly_only');
  assert.equal(proSecondaryOnly.weeklyRemainingPct, 95);

  // 3. Mixed pool: AGY has expiring 5h bucket (resets in 1h, 40% left) + Codex is ChatGPT Pro (no 5h cap, resets in 5d, 88% weekly)
  const now = Date.now();
  const mixedQuotas = makeMockQuotas({
    agy: {
      hasFiveHourCap: true,
      quotaModel: 'dual_window',
      fiveHourRemainingPct: 40,
      fiveHourResetAt: new Date(now + 3600 * 1000).toISOString(),
      weeklyRemainingPct: 90,
    },
    'agy-3p': { installed: false, status: 'not_installed' },
    claude: { installed: false, status: 'not_installed' },
    opencode: { installed: false, status: 'not_installed' },
    codex: {
      hasFiveHourCap: false,
      quotaModel: 'weekly_only',
      fiveHourRemainingPct: null,
      fiveHourResetAt: null,
      weeklyRemainingPct: 88,
      weeklyResetAt: new Date(now + 5 * 86400 * 1000).toISOString(),
    },
  });

  // Under Earliest-Reset-First, AGY's expiring 1h bucket is consumed first so free refresh isn't wasted
  const rDrainFirst = selectEngineForTask({
    task: { id: 'T-01', role: 'implement', engine_policy: 'any' },
    policy: { scheduling_strategy: 'earliest_reset_first', min_five_hour_pct: 20 },
    quotas: mixedQuotas,
  });
  assert.equal(rDrainFirst.selected.engineId, 'agy');

  // The weekly-only pool remains eligible below the other engine’s 5h floor.
  mixedQuotas.agy.fiveHourRemainingPct = 12;
  const rProCarry = selectEngineForTask({
    task: { id: 'T-02', role: 'implement', engine_policy: 'any' },
    policy: { scheduling_strategy: 'earliest_reset_first', min_five_hour_pct: 20 },
    quotas: mixedQuotas,
  });
  assert.equal(rProCarry.selected.engineId, 'codex');
  assert.ok(rProCarry.reason.includes('no 5h window reported'));
});

function routeCodex(snapshot, role = 'implement') {
  return selectEngineForTask({
    task: { role, engine_policy: 'only:codex' },
    quotas: makeMockQuotas({ codex: snapshot }),
  }).selected;
}

test('Explicit Codex windows override plan names and credit flags in either order', () => {
  const q = normalizeCodexRateLimits({
    planType: 'pro', credits: { unlimited: true },
    secondary: { usedPercent: 85, windowDurationMins: 300 },
    primary: { usedPercent: 40, windowDurationMins: 10080 },
  });
  assert.equal(q.quotaModel, 'dual_window');
  assert.equal(q.fiveHourRemainingPct, 15);
  assert.equal(routeCodex(q), null);
  assert.equal(routeCodex(q, 'review').engineId, 'codex');
  assert.equal(routeCodex({ ...q, weeklyRemainingPct: 4 }, 'review'), null);
});

test('Weekly-only quotas enforce the weekly floor and cooldown', () => {
  const q = normalizeCodexRateLimits({ primary: { usedPercent: 95, windowDurationMins: 10080 } });
  assert.equal(routeCodex(q).engineId, 'codex');
  assert.equal(routeCodex({ ...q, weeklyRemainingPct: 4.9 }), null);
  assert.equal(routeCodex({ ...q, cooldownUntil: new Date(Date.now() + 60000).toISOString() }), null);
});

test('Empty, unrecognized, incomplete and pending probes cannot authorize a turn', () => {
  for (const input of [{}, {planType:'pro', primary:{usedPercent:8}},
    {primary:{windowDurationMins:300}}, {secondary:{windowDurationMins:1440, usedPercent:2}}]) {
    assert.equal(routeCodex(normalizeCodexRateLimits(input)), null);
  }
  assert.equal(routeCodex({status:'pending_probe'}), null);
  assert.equal(normalizeAntigravityPools({}).agy.status, 'unavailable');
  assert.equal(normalizeAntigravityPools({command:{data:{groups:[]}}}).agy.status, 'unavailable');
});

test('Shared credit pools are eligible without fabricating a balance', () => {
  const q = normalizeCodexRateLimits({ credits: { hasCredits: true } });
  assert.equal(routeCodex(q).weeklyRemainingPct, null);
  assert.equal(normalizeAntigravityPools({command: {data: {description:'Shared quota'}}}).agy.quotaModel, 'shared_or_payg');
  const result = selectEngineForTask({
    task: {}, policy: {scheduling_strategy:'highest_quota_first'},
    quotas: makeMockQuotas({ codex:q, 'agy-3p':{installed:false} }),
  });
  assert.equal(result.selected.engineId, 'agy');
});

test('Antigravity pools are parsed independently, including zero and missing data', () => {
  const groups = [
    {name:'Gemini Models', buckets:[{window:'weekly',remaining_fraction:0.34}]},
    {name:'Claude and GPT models', buckets:[{window:'5h',remaining_fraction:0}]},
  ];
  const parse = () => normalizeAntigravityPools({command:{data:{groups}}});
  assert.equal(parse().agy.quotaModel, 'weekly_only');
  assert.equal(parse().agy.weeklyRemainingPct, 34);
  assert.equal(parse()['agy-3p'].fiveHourRemainingPct, 0);
  delete groups[0].buckets[0].remaining_fraction;
  assert.equal(parse().agy.status, 'unavailable');
});

test('Successful work on rate-limit handling does not trigger cooldown', () => {
  assert.equal(isQuotaError('Added HTTP 429 rate-limit tests', 0), false);
  assert.equal(isQuotaError('HTTP 429 Too Many Requests', 1), true);
  assert.equal(isQuotaError('Error on line 1429', 1), false);
});
