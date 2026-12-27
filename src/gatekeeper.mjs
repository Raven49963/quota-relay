/**
 * Four-layer .relay/ contract manager & zero-trust deterministic Gatekeeper.
 *
 * Layers in target repository:
 *   1. .relay/SPEC.md             (Read-only constitution, SHA-256 hash locked)
 *   2. .relay/DECISIONS.jsonl     (Append-only architectural decision ledger)
 *   3. .relay/TASKS.json          (Atomic task DAG & policy)
 *   4. .relay/handoffs/turn-N.json (Schema-validated handoff snapshots)
 *
 * Also maintains human-readable .relay/HANDOFF.md and .relay/DASHBOARD.md.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  DEFAULT_POLICY,
  HANDOFF_SCHEMA,
  createDefaultSpec,
  matchesAllowedPaths,
  normalizeRelPath,
  validateHandoff,
} from './schema.mjs';

const IS_WIN = process.platform === 'win32';

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export function relayPaths(repoDir) {
  const root = path.join(repoDir, '.relay');
  return {
    root,
    spec: path.join(root, 'SPEC.md'),
    decisions: path.join(root, 'DECISIONS.jsonl'),
    tasks: path.join(root, 'TASKS.json'),
    schema: path.join(root, 'handoff.schema.json'),
    state: path.join(root, 'state.json'),
    handoffsDir: path.join(root, 'handoffs'),
    runtimeDir: path.join(root, 'runtime'),
    promptFile: path.join(root, 'runtime', 'current-turn-prompt.md'),
    lastHandoffFile: path.join(root, 'runtime', 'last-handoff.json'),
    handoffMd: path.join(root, 'HANDOFF.md'),
    dashboardMd: path.join(root, 'DASHBOARD.md'),
  };
}

function runShell(cmd, cwd, timeoutMs = 120000) {
  return new Promise((resolve) => {
    const child = spawn(cmd, {
      cwd,
      shell: true,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {}
    }, timeoutMs);
    child.stdout.on('data', (d) => (stdout += d.toString('utf8')));
    child.stderr.on('data', (d) => (stderr += d.toString('utf8')));
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ exitCode: -1, stdout, stderr: stderr + err.message, timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: typeof code === 'number' ? code : -1, stdout, stderr, timedOut });
    });
  });
}

function runGit(args, cwd) {
  return new Promise((resolve) => {
    const child = spawn('git', args, {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d.toString('utf8')));
    child.stderr.on('data', (d) => (stderr += d.toString('utf8')));
    child.on('error', (err) => resolve({ exitCode: -1, stdout, stderr: err.message }));
    child.on('close', (code) =>
      resolve({ exitCode: typeof code === 'number' ? code : -1, stdout, stderr })
    );
  });
}

export async function initRelayRepo({
  repoDir,
  projectName = null,
  specContent = null,
  tasks = [],
  policy = {},
  branch = null,
}) {
  const absRepo = path.resolve(repoDir);
  const p = relayPaths(absRepo);
  await fsp.mkdir(p.handoffsDir, { recursive: true });
  await fsp.mkdir(p.runtimeDir, { recursive: true });

  const name = projectName || path.basename(absRepo);
  const specText = specContent ?? (fs.existsSync(p.spec) ? await fsp.readFile(p.spec, 'utf8') : createDefaultSpec(name));
  await fsp.writeFile(p.spec, specText, 'utf8');
  await fsp.writeFile(p.schema, JSON.stringify(HANDOFF_SCHEMA, null, 2) + '\n', 'utf8');

  if (!fs.existsSync(p.decisions)) {
    await fsp.writeFile(p.decisions, '', 'utf8');
  }

  let currentBranch = branch || 'relay/main';
  const gitCheck = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], absRepo);
  if (gitCheck.exitCode === 0 && gitCheck.stdout.trim() && !branch) {
    currentBranch = gitCheck.stdout.trim();
  }

  const tasksConfig = {
    project: name,
    branch: currentBranch,
    policy: { ...DEFAULT_POLICY, ...policy },
    tasks: tasks.map((t, idx) => normalizeTask(t, idx)),
  };
  await fsp.writeFile(p.tasks, JSON.stringify(tasksConfig, null, 2) + '\n', 'utf8');

  const state = {
    turnCount: 0,
    specSha256: sha256(specText),
    lastTurnAt: null,
    lastEngine: null,
    history: [],
  };
  await fsp.writeFile(p.state, JSON.stringify(state, null, 2) + '\n', 'utf8');

  await renderDashboardMarkdown({ repoDir: absRepo, tasksConfig, state, quotas: {} });
  return { repoDir: absRepo, tasksConfig, state };
}

export function normalizeTask(t, idx = 0) {
  return {
    id: t.id || `T-${String(idx + 1).padStart(2, '0')}`,
    title: t.title || 'Untitled task',
    description: t.description || '',
    deps: Array.isArray(t.deps) ? t.deps : [],
    role: t.role || 'implement', // implement | review
    engine_policy: t.engine_policy || 'any',
    model: typeof t.model === 'string' ? t.model.trim() : '',
    effort: typeof t.effort === 'string' ? t.effort.trim().toLowerCase() : '',
    allowed_paths: Array.isArray(t.allowed_paths) ? t.allowed_paths : [],
    verify_cmds: Array.isArray(t.verify_cmds) ? t.verify_cmds : [],
    status: t.status || 'pending', // pending | in_progress | done | blocked_design_conflict | blocked_env | failed
    retries: typeof t.retries === 'number' ? t.retries : 0,
    last_failed_engine: t.last_failed_engine || null,
    last_error: t.last_error || null,
    review_of_task: t.review_of_task || null,
    review_of_engine: t.review_of_engine || null,
    completed_by: t.completed_by || null,
    assigned_history: Array.isArray(t.assigned_history) ? t.assigned_history : [],
  };
}

export async function loadRelayState(repoDir) {
  const absRepo = path.resolve(repoDir);
  const p = relayPaths(absRepo);
  if (!fs.existsSync(p.tasks)) {
    return null;
  }
  const tasksConfig = JSON.parse(await fsp.readFile(p.tasks, 'utf8'));
  tasksConfig.policy = { ...DEFAULT_POLICY, ...(tasksConfig.policy || {}) };
  tasksConfig.tasks = (tasksConfig.tasks || []).map((t, i) => normalizeTask(t, i));

  const specText = fs.existsSync(p.spec) ? await fsp.readFile(p.spec, 'utf8') : '';
  const decisionsRaw = fs.existsSync(p.decisions) ? await fsp.readFile(p.decisions, 'utf8') : '';
  const decisions = decisionsRaw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);

  let state = {
    turnCount: 0,
    specSha256: sha256(specText),
    lastTurnAt: null,
    lastEngine: null,
    history: [],
  };
  if (fs.existsSync(p.state)) {
    try {
      state = { ...state, ...JSON.parse(await fsp.readFile(p.state, 'utf8')) };
    } catch {}
  }

  // Load recent handoffs (newest first, up to 20)
  const handoffs = [];
  if (fs.existsSync(p.handoffsDir)) {
    const files = (await fsp.readdir(p.handoffsDir))
      .filter((f) => f.endsWith('.json'))
      .sort()
      .reverse();
    for (const f of files.slice(0, 20)) {
      try {
        handoffs.push(JSON.parse(await fsp.readFile(path.join(p.handoffsDir, f), 'utf8')));
      } catch {}
    }
  }

  return {
    repoDir: absRepo,
    specText,
    decisions,
    tasksConfig,
    state,
    handoffs,
    latestHandoff: handoffs[0] || null,
  };
}

export async function saveTasksConfig(repoDir, tasksConfig) {
  const p = relayPaths(repoDir);
  await fsp.writeFile(p.tasks, JSON.stringify(tasksConfig, null, 2) + '\n', 'utf8');
}

export async function saveRelayMetaState(repoDir, state) {
  const p = relayPaths(repoDir);
  await fsp.writeFile(p.state, JSON.stringify(state, null, 2) + '\n', 'utf8');
}

export async function addTaskToRepo(repoDir, taskInput) {
  const loaded = await loadRelayState(repoDir);
  if (!loaded) throw new Error(`Repository is not initialized for Agent Relay: ${repoDir}`);
  const existingIds = new Set(loaded.tasksConfig.tasks.map((t) => t.id));
  let nextNum = loaded.tasksConfig.tasks.length + 1;
  let id = taskInput.id;
  if (!id) {
    while (existingIds.has(`T-${String(nextNum).padStart(2, '0')}`)) nextNum++;
    id = `T-${String(nextNum).padStart(2, '0')}`;
  }
  const task = normalizeTask({ ...taskInput, id }, loaded.tasksConfig.tasks.length);
  loaded.tasksConfig.tasks.push(task);
  await saveTasksConfig(repoDir, loaded.tasksConfig);
  await renderDashboardMarkdown({
    repoDir,
    tasksConfig: loaded.tasksConfig,
    state: loaded.state,
    quotas: {},
  });
  return task;
}

export async function updateTaskInRepo(repoDir, taskId, patch) {
  const loaded = await loadRelayState(repoDir);
  if (!loaded) throw new Error(`Repository is not initialized for Agent Relay: ${repoDir}`);
  const idx = loaded.tasksConfig.tasks.findIndex((t) => t.id === taskId);
  if (idx === -1) throw new Error(`Task not found: ${taskId}`);
  const prev = loaded.tasksConfig.tasks[idx];
  const merged = normalizeTask(
    {
      ...prev,
      ...patch,
      id: prev.id,
      retries: patch.status === 'pending' ? 0 : prev.retries,
      last_error: patch.status === 'pending' || patch.status === 'done' ? null : prev.last_error,
      completed_by: patch.status === 'pending' ? null : patch.status === 'done' ? prev.completed_by || 'human' : prev.completed_by,
    },
    idx
  );
  loaded.tasksConfig.tasks[idx] = merged;
  await saveTasksConfig(repoDir, loaded.tasksConfig);
  await renderDashboardMarkdown({
    repoDir,
    tasksConfig: loaded.tasksConfig,
    state: loaded.state,
    quotas: {},
  });
  return merged;
}

export async function deleteTaskFromRepo(repoDir, taskId) {
  const loaded = await loadRelayState(repoDir);
  if (!loaded) throw new Error(`Repository is not initialized for Agent Relay: ${repoDir}`);
  const before = loaded.tasksConfig.tasks.length;
  loaded.tasksConfig.tasks = loaded.tasksConfig.tasks
    .filter((t) => t.id !== taskId)
    .map((t) => ({
      ...t,
      deps: (t.deps || []).filter((d) => d !== taskId),
    }));
  if (loaded.tasksConfig.tasks.length === before) {
    throw new Error(`Task not found: ${taskId}`);
  }
  await saveTasksConfig(repoDir, loaded.tasksConfig);
  await renderDashboardMarkdown({
    repoDir,
    tasksConfig: loaded.tasksConfig,
    state: loaded.state,
    quotas: {},
  });
  return { deleted: taskId };
}

export async function reorderTaskInRepo(repoDir, taskId, direction) {
  const loaded = await loadRelayState(repoDir);
  if (!loaded) throw new Error(`Repository is not initialized for Agent Relay: ${repoDir}`);
  const arr = loaded.tasksConfig.tasks;
  const idx = arr.findIndex((t) => t.id === taskId);
  if (idx === -1) throw new Error(`Task not found: ${taskId}`);
  const targetIdx = direction === 'up' ? idx - 1 : idx + 1;
  if (targetIdx >= 0 && targetIdx < arr.length) {
    const tmp = arr[idx];
    arr[idx] = arr[targetIdx];
    arr[targetIdx] = tmp;
    await saveTasksConfig(repoDir, loaded.tasksConfig);
  }
  return loaded.tasksConfig.tasks;
}

export async function updateSpecInRepo(repoDir, specContent) {
  const loaded = await loadRelayState(repoDir);
  if (!loaded) throw new Error(`Repository is not initialized for Agent Relay: ${repoDir}`);
  const p = relayPaths(repoDir);
  const text = String(specContent ?? '');
  await fsp.writeFile(p.spec, text, 'utf8');
  loaded.state.specSha256 = sha256(text);
  await saveRelayMetaState(repoDir, loaded.state);
  return { specSha256: loaded.state.specSha256 };
}

export async function addDecisionToRepo(repoDir, { scope, rule, by = 'human' }) {
  const loaded = await loadRelayState(repoDir);
  if (!loaded) throw new Error(`Repository is not initialized for Agent Relay: ${repoDir}`);
  const p = relayPaths(repoDir);
  let nextNum = loaded.decisions.length + 1;
  const existingIds = new Set(loaded.decisions.map((d) => d.id));
  while (existingIds.has(`D-${String(nextNum).padStart(2, '0')}`)) nextNum++;
  const entry = {
    id: `D-${String(nextNum).padStart(2, '0')}`,
    turn: loaded.state.turnCount || 0,
    by,
    scope: String(scope || 'global').trim(),
    rule: String(rule || '').trim(),
    createdAt: new Date().toISOString(),
  };
  if (!entry.rule) throw new Error('Decision rule cannot be empty');
  await fsp.appendFile(p.decisions, JSON.stringify(entry) + '\n', 'utf8');
  return entry;
}

export async function deleteDecisionFromRepo(repoDir, decisionId) {
  const loaded = await loadRelayState(repoDir);
  if (!loaded) throw new Error(`Repository is not initialized for Agent Relay: ${repoDir}`);
  const p = relayPaths(repoDir);
  const kept = loaded.decisions.filter((d) => d.id !== decisionId);
  const content = kept.map((d) => JSON.stringify(d)).join('\n') + (kept.length ? '\n' : '');
  await fsp.writeFile(p.decisions, content, 'utf8');
  return { deleted: decisionId, count: kept.length };
}

export async function resolveBlockedTask(
  repoDir,
  { taskId, resolutionNote, addDecision = null, reopen = true }
) {
  const loaded = await loadRelayState(repoDir);
  if (!loaded) throw new Error(`Repository is not initialized for Agent Relay: ${repoDir}`);
  const task = loaded.tasksConfig.tasks.find((t) => t.id === taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);

  const p = relayPaths(repoDir);
  if (addDecision && addDecision.rule) {
    const entry = {
      id: `D-${String(loaded.decisions.length + 1).padStart(2, '0')}`,
      turn: loaded.state.turnCount,
      by: 'human',
      scope: addDecision.scope || task.id,
      rule: addDecision.rule,
      createdAt: new Date().toISOString(),
    };
    await fsp.appendFile(p.decisions, JSON.stringify(entry) + '\n', 'utf8');
    loaded.decisions.push(entry);
  }

  if (reopen) {
    task.status = 'pending';
    task.retries = 0;
    task.last_error = resolutionNote ? `[Human Resolution] ${resolutionNote}` : null;
  } else {
    task.status = 'done';
    task.completed_by = 'human';
    task.last_error = null;
  }

  await saveTasksConfig(repoDir, loaded.tasksConfig);
  await renderDashboardMarkdown({
    repoDir,
    tasksConfig: loaded.tasksConfig,
    state: loaded.state,
    quotas: {},
  });
  return task;
}

/**
 * Find the next executable task whose dependencies are all `done`.
 */
export function pickNextReadyTask(tasks) {
  const doneIds = new Set(tasks.filter((t) => t.status === 'done').map((t) => t.id));
  // Prefer review tasks first so completed work is verified immediately before building on top
  const ready = tasks.filter(
    (t) =>
      (t.status === 'pending' || t.status === 'in_progress') &&
      (t.deps || []).every((dep) => doneIds.has(dep))
  );
  if (ready.length === 0) return null;
  const reviewFirst = ready.find((t) => t.role === 'review');
  return reviewFirst || ready[0];
}

export async function capturePreTurnSnapshot(repoDir) {
  const p = relayPaths(repoDir);
  const specText = fs.existsSync(p.spec) ? await fsp.readFile(p.spec, 'utf8') : '';
  const decisionsText = fs.existsSync(p.decisions) ? await fsp.readFile(p.decisions, 'utf8') : '';
  const tasksText = fs.existsSync(p.tasks) ? await fsp.readFile(p.tasks, 'utf8') : '';
  const head = await runGit(['rev-parse', 'HEAD'], repoDir);
  const preStatus = await getChangedRepoFiles(repoDir);
  return {
    specText,
    specSha256: sha256(specText),
    decisionsText,
    tasksText,
    headCommit: head.exitCode === 0 ? head.stdout.trim() : null,
    preExistingDirty: new Set(preStatus),
  };
}

/**
 * List changed/untracked files in repo excluding `.relay/` runtime metadata.
 */
export async function getChangedRepoFiles(repoDir) {
  const st = await runGit(['status', '--porcelain', '-uall'], repoDir);
  if (st.exitCode !== 0) return [];
  const files = [];
  for (const rawLine of st.stdout.split(/\r?\n/)) {
    if (!rawLine || rawLine.length < 4) continue;
    let filePart = rawLine.slice(3).trim();
    if (filePart.includes(' -> ')) {
      filePart = filePart.split(' -> ').pop().trim();
    }
    filePart = filePart.replace(/^"|"$/g, '');
    const norm = normalizeRelPath(filePart);
    if (!norm || norm === '.relay' || norm.startsWith('.relay/')) continue;
    files.push(norm);
  }
  return files;
}

/**
 * Assemble a fixed-budget, strongly constrained prompt for one relay turn.
 */
export async function assembleTurnPrompt({
  repoDir,
  task,
  specText,
  decisions,
  latestHandoff,
  engineId,
}) {
  const p = relayPaths(repoDir);
  await fsp.mkdir(p.runtimeDir, { recursive: true });

  const decisionsBlock =
    decisions.length === 0
      ? '(None locked yet)'
      : decisions.map((d) => `- [${d.id}] (${d.scope}): ${d.rule}`).join('\n');

  const prevBlock = latestHandoff
    ? [
        `- Turn #${latestHandoff._meta?.turn ?? '?'} by \`${latestHandoff._meta?.engine ?? '?'}\` on \`${latestHandoff.task_id}\` -> **${latestHandoff.status}**`,
        `- Summary: ${latestHandoff.summary}`,
        `- Next Atomic Step: ${latestHandoff.next_atomic_step || 'Proceed to assigned task'}`,
        latestHandoff.verified_facts?.length
          ? `- Verified Facts:\n  ${latestHandoff.verified_facts.map((f) => `* ${f}`).join('\n  ')}`
          : '',
        latestHandoff.blockers?.length
          ? `- Previous Blockers:\n  ${latestHandoff.blockers.map((b) => `* ${b}`).join('\n  ')}`
          : '',
      ]
        .filter(Boolean)
        .join('\n')
    : '(First turn — no prior handoff)';

  const roleInstructions =
    task.role === 'review'
      ? `You are performing a **READ-ONLY HETEROGENEOUS CODE REVIEW** of task \`${task.review_of_task}\` (implemented by \`${task.review_of_engine}\`).
- Inspect the latest commit diff (\`git show HEAD\`) and test results against SPEC.md and DECISIONS.jsonl.
- DO NOT modify source files.
- If the implementation meets requirements with no blocking bugs, set \`status: "done"\`.
- If you find blocking bugs or spec violations, set \`status: "blocked_design_conflict"\` (or \`"partial"\`) and list exact actionable findings in \`blockers\`.`
      : `You are executing an **ATOMIC IMPLEMENTATION TURN**.
- Implement ONLY what is needed for task \`${task.id}\`.
- You MUST ONLY create or modify files matching: ${
          task.allowed_paths.length ? task.allowed_paths.map((g) => `\`${g}\``).join(', ') : '(any non-.relay repo path)'
        }.
- Run the verification commands before finishing: ${
          task.verify_cmds.length ? task.verify_cmds.map((c) => `\`${c}\``).join(', ') : '(none specified)'
        }.`;

  const retryBlock = task.last_error
    ? `\n## Previous Attempt Feedback (MUST ADDRESS)\n${task.last_error}\n`
    : '';

  const prompt = `# Agent Relay Turn Contract (Engine: ${engineId})

## Strict Non-Negotiable Rules
1. **DO NOT edit** \`.relay/SPEC.md\`, \`.relay/TASKS.json\`, or delete/modify existing lines in \`.relay/DECISIONS.jsonl\`. The external Gatekeeper enforces this by SHA-256 and will reject/revert violations.
2. **Respect Locked Decisions**: Never refactor or overturn locked entries in \`DECISIONS.jsonl\`. If a locked decision has a fatal flaw, set \`status: "blocked_design_conflict"\` and explain in \`blockers\`.
3. **Final Structured Output**: Write your final handoff JSON strictly conforming to \`.relay/handoff.schema.json\` to \`.relay/runtime/last-handoff.json\` AND return the exact same JSON object as your final answer.

## Assigned Task
- **Task ID**: \`${task.id}\`
- **Title**: ${task.title}
- **Role**: \`${task.role}\`
- **Description**: ${task.description || task.title}
- **Allowed Paths**: ${task.allowed_paths.length ? task.allowed_paths.join(', ') : '(any repo file outside .relay/)'}
- **Gatekeeper Verify Commands**: ${task.verify_cmds.length ? task.verify_cmds.join(' ; ') : '(none)'}

${roleInstructions}
${retryBlock}
## Read-Only Project Specification (.relay/SPEC.md)
${specText.trim()}

## Locked Architectural Decisions (.relay/DECISIONS.jsonl)
${decisionsBlock}

## Latest Handoff Snapshot
${prevBlock}
`;

  await fsp.writeFile(p.promptFile, prompt, 'utf8');
  return p.promptFile;
}

/**
 * Zero-Trust Gatekeeper:
 * 1. Restore any tampered .relay/SPEC.md, .relay/DECISIONS.jsonl, .relay/TASKS.json
 * 2. Handle 429/timeout crash with deterministic forensics handoff
 * 3. Validate JSON Schema of handoff
 * 4. Audit actual `git status` changed files against task.allowed_paths
 * 5. Independently execute `task.verify_cmds`
 * 6. Commit clean checkpoint, append `new_decisions`, optionally spawn cross-review task
 */
export async function evaluateAndCommitTurn({
  repoDir,
  task,
  tasksConfig,
  state,
  decisions,
  engineId,
  execResult,
  preSnapshot,
  autoCommit = true,
  quotas = {},
}) {
  const p = relayPaths(repoDir);
  const violations = [];
  const nowIso = new Date().toISOString();

  // 1. Tamper guard on protected contract files
  const currentSpec = fs.existsSync(p.spec) ? await fsp.readFile(p.spec, 'utf8') : '';
  if (sha256(currentSpec) !== preSnapshot.specSha256) {
    await fsp.writeFile(p.spec, preSnapshot.specText, 'utf8');
    violations.push('Agent attempted to modify read-only .relay/SPEC.md (auto-reverted)');
  }

  const currentDecisions = fs.existsSync(p.decisions) ? await fsp.readFile(p.decisions, 'utf8') : '';
  if (currentDecisions !== preSnapshot.decisionsText) {
    await fsp.writeFile(p.decisions, preSnapshot.decisionsText, 'utf8');
    violations.push('Agent directly modified .relay/DECISIONS.jsonl (reverted; use new_decisions field)');
  }

  const currentTasksText = fs.existsSync(p.tasks) ? await fsp.readFile(p.tasks, 'utf8') : '';
  if (currentTasksText !== preSnapshot.tasksText) {
    await fsp.writeFile(p.tasks, preSnapshot.tasksText, 'utf8');
  }

  // 2. Collect actual git repo changes
  const changedFiles = await getChangedRepoFiles(repoDir);
  const newlyChanged = changedFiles.filter((f) => !preSnapshot.preExistingDirty.has(f));

  // 3. Determine turn number
  const turnNum = (state.turnCount || 0) + 1;
  const turnSlug = `turn-${String(turnNum).padStart(3, '0')}`;
  const handoffPath = path.join(p.handoffsDir, `${turnSlug}.json`);

  // 4. Mid-turn 429 / Timeout Forensics Fallback
  if (execResult.quotaHit || execResult.timedOut) {
    const diffStat = await runGit(['diff', '--stat'], repoDir);
    const reasonTag = execResult.quotaHit ? 'interrupted_by_quota' : 'interrupted_by_timeout';
    const tailErr = `${execResult.stderr || ''}\n${execResult.stdout || ''}`.trim().slice(-260);
    const forensicHandoff = {
      task_id: task.id,
      status: 'partial',
      summary: `[FORENSICS:${reasonTag}] Engine ${engineId} stopped before finishing ${task.id}. ${newlyChanged.length} file(s) touched in workspace.`,
      verified_facts: [
        `Interrupted reason: ${reasonTag} (exitCode=${execResult.exitCode})`,
        diffStat.stdout.trim()
          ? `git diff --stat: ${diffStat.stdout.trim().split(/\r?\n/).pop().slice(0, 200)}`
          : 'No unstaged diff stat recorded',
      ],
      touched_files: newlyChanged.slice(0, 60),
      next_atomic_step: `Resume ${task.id} from the WIP workspace state left by ${engineId}, finish remaining work, and pass verification.`,
      new_decisions: [],
      blockers: tailErr ? [`${reasonTag}: ${tailErr.slice(0, 240)}`] : [reasonTag],
      _meta: {
        turn: turnNum,
        engine: engineId,
        timestamp: nowIso,
        forensic: true,
        reason: reasonTag,
        verified: false,
      },
    };

    await fsp.writeFile(handoffPath, JSON.stringify(forensicHandoff, null, 2) + '\n', 'utf8');
    task.status = 'in_progress';
    task.last_error = `Interrupted (${reasonTag}) on ${engineId}; workspace preserved for next engine.`;
    task.assigned_history.push({ turn: turnNum, engine: engineId, outcome: reasonTag, at: nowIso });

    state.turnCount = turnNum;
    state.lastTurnAt = nowIso;
    state.lastEngine = engineId;
    state.history.push({ turn: turnNum, taskId: task.id, engine: engineId, outcome: reasonTag, at: nowIso });

    await saveTasksConfig(repoDir, tasksConfig);
    await saveRelayMetaState(repoDir, state);
    await writeHandoffMarkdown(p.handoffMd, forensicHandoff);
    await renderDashboardMarkdown({ repoDir, tasksConfig, state, quotas });

    return {
      accepted: false,
      forensic: true,
      quotaHit: execResult.quotaHit,
      turnNum,
      handoff: forensicHandoff,
      violations,
      verifyResults: [],
    };
  }

  // 5. Validate handoff JSON strictly against HANDOFF_SCHEMA
  const handoff = execResult.handoff;
  const schemaCheck = validateHandoff(handoff, task.id);
  if (!schemaCheck.valid) {
    violations.push(`Invalid handoff JSON: ${schemaCheck.errors.join('; ')}`);
  }

  // 6. Enforce allowed_paths whitelist (and read-only enforcement for review tasks)
  if (task.role === 'review' && newlyChanged.length > 0) {
    violations.push(
      `Read-only review turn modified files: ${newlyChanged.join(', ')}`
    );
  } else if (task.allowed_paths.length > 0) {
    const outOfScope = newlyChanged.filter((f) => !matchesAllowedPaths(f, task.allowed_paths));
    if (outOfScope.length > 0) {
      violations.push(`Files modified outside allowed_paths: ${outOfScope.join(', ')}`);
    }
  }

  // 7. Independently run verify_cmds (Zero-Trust: never trust agent claims)
  const verifyResults = [];
  let verifyAllPassed = true;
  if (task.role !== 'review' && task.verify_cmds.length > 0 && handoff?.status === 'done') {
    for (const cmd of task.verify_cmds) {
      const vr = await runShell(cmd, repoDir, 120000);
      const passed = vr.exitCode === 0 && !vr.timedOut;
      verifyResults.push({
        cmd,
        exitCode: vr.exitCode,
        passed,
        outputTail: `${vr.stdout}\n${vr.stderr}`.trim().slice(-400),
      });
      if (!passed) verifyAllPassed = false;
    }
    if (!verifyAllPassed) {
      const failedSummary = verifyResults
        .filter((v) => !v.passed)
        .map((v) => `\`${v.cmd}\` (exit ${v.exitCode}): ${v.outputTail.slice(0, 180)}`)
        .join(' | ');
      violations.push(`Independent verification failed: ${failedSummary}`);
    }
  }

  // 8. Decide outcome & update task state
  const isBlocked =
    schemaCheck.valid &&
    (handoff.status === 'blocked_design_conflict' || handoff.status === 'blocked_env');

  let outcome = 'rejected';
  let commitHash = null;

  if (violations.length === 0 && schemaCheck.valid && handoff.status === 'done' && verifyAllPassed) {
    outcome = 'done';
    task.status = 'done';
    task.completed_by = engineId;
    task.last_error = null;

    // Append validated new_decisions to append-only DECISIONS.jsonl
    let decCount = decisions.length;
    for (const dec of handoff.new_decisions || []) {
      decCount += 1;
      const entry = {
        id: `D-${String(decCount).padStart(2, '0')}`,
        turn: turnNum,
        by: engineId,
        scope: dec.scope,
        rule: dec.rule,
        createdAt: nowIso,
      };
      await fsp.appendFile(p.decisions, JSON.stringify(entry) + '\n', 'utf8');
      decisions.push(entry);
    }

    // Auto-enqueue heterogeneous review task when policy.enable_cross_review is enabled
    if (
      task.role === 'implement' &&
      tasksConfig.policy.enable_cross_review &&
      !tasksConfig.tasks.some((t) => t.review_of_task === task.id)
    ) {
      const reviewTask = normalizeTask(
        {
          id: `${task.id}-REV`,
          title: `Cross-review ${task.id}: ${task.title}`,
          description: `Heterogeneous read-only review of ${task.id} completed by ${engineId}.`,
          deps: [task.id],
          role: 'review',
          engine_policy: 'any',
          allowed_paths: [],
          verify_cmds: [],
          review_of_task: task.id,
          review_of_engine: engineId,
        },
        tasksConfig.tasks.length
      );
      tasksConfig.tasks.push(reviewTask);
    }
  } else if (isBlocked && violations.length === 0) {
    outcome = handoff.status;
    task.status = handoff.status;
    task.last_error = (handoff.blockers || []).join('; ') || handoff.summary;
    // If a review task reported a blocking issue, reopen the parent implementation task or flag blocker
  } else if (schemaCheck.valid && handoff.status === 'partial' && violations.length === 0) {
    outcome = 'partial';
    task.status = 'in_progress';
    task.last_error = null;
  } else {
    outcome = 'failed_gate';
    task.retries = (task.retries || 0) + 1;
    task.last_failed_engine = engineId;
    task.last_error = violations.join(' | ');
    if (task.retries >= (tasksConfig.policy.max_task_retries || 3)) {
      task.status = 'failed';
    } else {
      task.status = 'pending';
    }
  }

  const recordedHandoff = schemaCheck.valid
    ? {
        ...handoff,
        touched_files: newlyChanged.length > 0 ? newlyChanged : handoff.touched_files,
        _meta: {
          turn: turnNum,
          engine: engineId,
          timestamp: nowIso,
          outcome,
          violations,
          verifyResults,
        },
      }
    : {
        task_id: task.id,
        status: 'partial',
        summary: `[GATEKEEPER REJECTED] Engine ${engineId} failed contract checks.`,
        verified_facts: [],
        touched_files: newlyChanged,
        next_atomic_step: `Fix Gatekeeper violations and re-run ${task.id}.`,
        new_decisions: [],
        blockers: violations,
        _meta: {
          turn: turnNum,
          engine: engineId,
          timestamp: nowIso,
          outcome,
          violations,
          verifyResults,
        },
      };

  await fsp.writeFile(handoffPath, JSON.stringify(recordedHandoff, null, 2) + '\n', 'utf8');
  task.assigned_history.push({ turn: turnNum, engine: engineId, outcome, at: nowIso });

  state.turnCount = turnNum;
  state.lastTurnAt = nowIso;
  state.lastEngine = engineId;
  state.history.push({
    turn: turnNum,
    taskId: task.id,
    engine: engineId,
    outcome,
    at: nowIso,
  });

  await saveTasksConfig(repoDir, tasksConfig);
  await saveRelayMetaState(repoDir, state);
  await writeHandoffMarkdown(p.handoffMd, recordedHandoff);
  await renderDashboardMarkdown({ repoDir, tasksConfig, state, quotas });

  // 9. Checkpoint git commit on accepted done/partial turn
  if (autoCommit && (outcome === 'done' || outcome === 'partial')) {
    const isRepo = await runGit(['rev-parse', '--is-inside-work-tree'], repoDir);
    if (isRepo.exitCode === 0) {
      await runGit(['add', '-A'], repoDir);
      const msg =
        outcome === 'done'
          ? `relay(${task.id}): ${task.title} [${engineId}]`
          : `wip(relay/${task.id}): partial progress [${engineId}]`;
      const ci = await runGit(['commit', '-m', msg], repoDir);
      if (ci.exitCode === 0) {
        const rev = await runGit(['rev-parse', '--short', 'HEAD'], repoDir);
        commitHash = rev.stdout.trim() || null;
      }
    }
  }

  return {
    accepted: outcome === 'done' || outcome === 'partial',
    outcome,
    turnNum,
    commitHash,
    handoff: recordedHandoff,
    violations,
    verifyResults,
  };
}

async function writeHandoffMarkdown(filePath, h) {
  const lines = [
    `# Relay Handoff: Turn #${h._meta?.turn ?? '?'} (${h.task_id})`,
    '',
    `- **Engine**: \`${h._meta?.engine ?? '?'}\``,
    `- **Status / Outcome**: \`${h.status}\` / \`${h._meta?.outcome ?? h.status}\``,
    `- **Timestamp**: ${h._meta?.timestamp ?? ''}`,
    '',
    '## Summary',
    h.summary || '',
    '',
    '## Verified Facts',
    ...(h.verified_facts?.length ? h.verified_facts.map((f) => `- ${f}`) : ['- None']),
    '',
    '## Touched Files',
    ...(h.touched_files?.length ? h.touched_files.map((f) => `- \`${f}\``) : ['- None']),
    '',
    '## Next Atomic Step',
    h.next_atomic_step || 'None',
    '',
    '## Blockers',
    ...(h.blockers?.length ? h.blockers.map((b) => `- ${b}`) : ['- None']),
    '',
  ];
  await fsp.writeFile(filePath, lines.join('\n'), 'utf8');
}

export async function renderDashboardMarkdown({ repoDir, tasksConfig, state, quotas = {} }) {
  const p = relayPaths(repoDir);
  const counts = {
    total: tasksConfig.tasks.length,
    done: tasksConfig.tasks.filter((t) => t.status === 'done').length,
    pending: tasksConfig.tasks.filter((t) => t.status === 'pending' || t.status === 'in_progress').length,
    blocked: tasksConfig.tasks.filter((t) => t.status.startsWith('blocked') || t.status === 'failed').length,
  };

  const quotaRows = Object.values(quotas || {}).map((q) => {
    const pct5 =
      typeof q.fiveHourRemainingPct === 'number'
        ? `${q.fiveHourRemainingPct}%`
        : q.hasFiveHourCap === false && q.probeMode === 'active'
          ? 'Not reported'
          : q.probeMode;
    const pctW = typeof q.weeklyRemainingPct === 'number' ? `${q.weeklyRemainingPct}%` : '-';
    const reset = q.cooldownUntil
      ? `cooldown -> ${q.cooldownUntil}`
      : q.fiveHourResetAt || q.weeklyResetAt || '-';
    return `| ${q.shortLabel || q.engineId} | ${q.installed ? q.status : 'not installed'} | ${pct5} | ${pctW} | ${reset} |`;
  });

  const taskRows = tasksConfig.tasks.map(
    (t) =>
      `| \`${t.id}\` | ${t.role} | ${t.title} | **${t.status}** | ${t.completed_by || t.last_failed_engine || '-'} | ${t.deps.join(', ') || '-'} |`
  );

  const md = [
    `# Agent Relay Dashboard — ${tasksConfig.project}`,
    '',
    `- **Progress**: ${counts.done}/${counts.total} done (${counts.pending} ready/pending, ${counts.blocked} blocked/failed)`,
    `- **Turns Executed**: ${state.turnCount || 0} (Last engine: \`${state.lastEngine || 'none'}\`)`,
    `- **Strategy**: \`${tasksConfig.policy.scheduling_strategy}\` | **Min 5h Quota**: ${tasksConfig.policy.min_five_hour_pct}% | **Cross-Review**: ${tasksConfig.policy.enable_cross_review ? 'ON' : 'OFF'}`,
    '',
    '## Engine Quota Pool',
    '| Engine | Status | 5h Remaining | Weekly | Reset / Cooldown |',
    '| :--- | :--- | :--- | :--- | :--- |',
    ...(quotaRows.length ? quotaRows : ['| (Run `agent-relay quotas` to refresh) | - | - | - | - |']),
    '',
    '## Task DAG',
    '| ID | Role | Title | Status | Last Engine | Deps |',
    '| :--- | :--- | :--- | :--- | :--- | :--- |',
    ...(taskRows.length ? taskRows : ['| (No tasks yet) | - | - | - | - | - |']),
    '',
  ].join('\n');

  await fsp.writeFile(p.dashboardMd, md, 'utf8');
}
