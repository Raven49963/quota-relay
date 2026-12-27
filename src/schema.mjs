/**
 * Four-layer .relay/ contract schema, strict handoff validator, and glob matching.
 * Zero external runtime dependencies so the CLI & MCP server work anywhere Node runs.
 */

export const HANDOFF_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  title: 'AgentRelayHandoff',
  type: 'object',
  additionalProperties: false,
  required: [
    'task_id',
    'status',
    'summary',
    'verified_facts',
    'touched_files',
    'next_atomic_step',
    'new_decisions',
    'blockers',
  ],
  properties: {
    task_id: { type: 'string', minLength: 1, maxLength: 64 },
    status: {
      type: 'string',
      enum: ['done', 'partial', 'blocked_design_conflict', 'blocked_env'],
    },
    summary: { type: 'string', minLength: 1, maxLength: 500 },
    verified_facts: {
      type: 'array',
      maxItems: 8,
      items: { type: 'string', maxLength: 240 },
    },
    touched_files: {
      type: 'array',
      maxItems: 60,
      items: { type: 'string', maxLength: 260 },
    },
    next_atomic_step: { type: 'string', maxLength: 360 },
    new_decisions: {
      type: 'array',
      maxItems: 10,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['scope', 'rule'],
        properties: {
          scope: { type: 'string', minLength: 1, maxLength: 80 },
          rule: { type: 'string', minLength: 1, maxLength: 280 },
        },
      },
    },
    blockers: {
      type: 'array',
      maxItems: 10,
      items: { type: 'string', maxLength: 280 },
    },
  },
};

export const VALID_HANDOFF_STATUSES = new Set([
  'done',
  'partial',
  'blocked_design_conflict',
  'blocked_env',
]);

export const EFFORT_LEVELS = ['', 'low', 'medium', 'high', 'xhigh', 'max'];

export const MODEL_CATALOG = {
  agy: [
    { id: 'gemini-4-neon', label: 'Gemini Neon', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gemini-4-carbon', label: 'Gemini Carbon', efforts: ['low', 'medium', 'high'] },
    { id: 'gemini-helium', label: 'Gemini Helium', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gemini-4-hydrogen', label: 'Gemini Hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)', efforts: [] },
    { id: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)', efforts: [] },
  ],
  'agy-3p': [
    { id: 'claude-opus-5-5', label: 'Claude Opus 5.5 (AGY 3P)', efforts: ['low', 'medium', 'high'] },
    { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5 (AGY 3P)', efforts: ['low', 'medium', 'high'] },
  ],
  codex: [
    { id: 'gpt-5.5', label: 'GPT-5.5', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gpt-5.4', label: 'GPT-5.4', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gpt-5.4-mini', label: 'GPT-5.4 Mini', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gpt-5.2', label: 'GPT-5.2', efforts: ['low', 'medium', 'high', 'xhigh'] },
  ],
  claude: [
    { id: 'opus', label: 'Claude Opus (CLI)', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'sonnet', label: 'Claude Sonnet (CLI)', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'haiku', label: 'Claude Haiku (CLI)', efforts: ['low', 'medium', 'high'] },
  ],
  opencode: [
    { id: 'anthropic/claude-sonnet-4-6', label: 'OpenCode: Anthropic Sonnet', efforts: ['low', 'medium', 'high', 'max'] },
    { id: 'openai/gpt-5.5', label: 'OpenCode: OpenAI GPT-5.5', efforts: ['low', 'medium', 'high', 'max'] },
    { id: 'google/gemini-2.5-pro', label: 'OpenCode: Gemini 2.5 Pro', efforts: ['low', 'medium', 'high', 'max'] },
  ],
};

/**
 * Infer which engine pool owns a known model slug so tasks with a specific model
 * never get dispatched to an incompatible vendor CLI.
 */
export function inferEngineForModel(modelId) {
  if (!modelId || typeof modelId !== 'string') return null;
  const m = modelId.trim().toLowerCase();
  if (!m) return null;
  if (m.includes('/')) return 'opencode'; // provider/model format
  for (const [engineId, models] of Object.entries(MODEL_CATALOG)) {
    for (const item of models) {
      const idLow = item.id.toLowerCase();
      if (m === idLow || m.startsWith(`${idLow}-`)) {
        return engineId;
      }
    }
  }
  if (/^gpt-|^o[134]/.test(m)) return 'codex';
  if (/^gemini-/.test(m)) return 'agy';
  if (/^claude-.*-5-5/.test(m)) return 'agy-3p';
  if (/^(claude-|opus$|sonnet$|haiku$)/.test(m)) return 'claude';
  return null;
}

export const DEFAULT_POLICY = {
  min_five_hour_pct: 20,
  min_review_five_hour_pct: 10,
  min_weekly_pct: 5,
  scheduling_strategy: 'earliest_reset_first', // earliest_reset_first | highest_quota_first | fixed_order
  engine_order: ['agy', 'codex', 'claude', 'agy-3p', 'opencode'],
  enable_cross_review: false,
  max_task_retries: 3,
  turn_timeout_sec: 600,
  probe_ttl_sec: 300,
  ui_locale: 'auto',
  disabled_engines: [],
  engine_models: {
    agy: '',
    'agy-3p': 'claude-sonnet-5-5',
    codex: '',
    claude: '',
    opencode: '',
  },
};

export function validateHandoff(obj, expectedTaskId = null) {
  const errors = [];
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { valid: false, errors: ['Handoff payload must be a JSON object'] };
  }

  const allowedKeys = new Set(Object.keys(HANDOFF_SCHEMA.properties));
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) {
      errors.push(`Unexpected property "${key}" (additionalProperties is false)`);
    }
  }

  for (const req of HANDOFF_SCHEMA.required) {
    if (!(req in obj)) {
      errors.push(`Missing required property "${req}"`);
    }
  }

  if (typeof obj.task_id !== 'string' || !obj.task_id.trim()) {
    errors.push('task_id must be a non-empty string');
  } else if (expectedTaskId && obj.task_id !== expectedTaskId) {
    errors.push(`task_id mismatch: expected "${expectedTaskId}", got "${obj.task_id}"`);
  }

  if (!VALID_HANDOFF_STATUSES.has(obj.status)) {
    errors.push(`status must be one of: ${[...VALID_HANDOFF_STATUSES].join(', ')}`);
  }

  if (typeof obj.summary !== 'string' || !obj.summary.trim()) {
    errors.push('summary must be a non-empty string');
  } else if (obj.summary.length > 500) {
    errors.push(`summary exceeds maxLength 500 (${obj.summary.length})`);
  }

  if (!Array.isArray(obj.verified_facts)) {
    errors.push('verified_facts must be an array of strings');
  } else {
    if (obj.verified_facts.length > 8) errors.push('verified_facts exceeds maxItems 8');
    obj.verified_facts.forEach((v, i) => {
      if (typeof v !== 'string') errors.push(`verified_facts[${i}] must be a string`);
      else if (v.length > 240) errors.push(`verified_facts[${i}] exceeds maxLength 240`);
    });
  }

  if (!Array.isArray(obj.touched_files)) {
    errors.push('touched_files must be an array of strings');
  } else {
    if (obj.touched_files.length > 60) errors.push('touched_files exceeds maxItems 60');
    obj.touched_files.forEach((v, i) => {
      if (typeof v !== 'string') errors.push(`touched_files[${i}] must be a string`);
    });
  }

  if (typeof obj.next_atomic_step !== 'string') {
    errors.push('next_atomic_step must be a string');
  } else if (obj.next_atomic_step.length > 360) {
    errors.push(`next_atomic_step exceeds maxLength 360 (${obj.next_atomic_step.length})`);
  }

  if (!Array.isArray(obj.new_decisions)) {
    errors.push('new_decisions must be an array');
  } else {
    if (obj.new_decisions.length > 10) errors.push('new_decisions exceeds maxItems 10');
    obj.new_decisions.forEach((item, i) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        errors.push(`new_decisions[${i}] must be an object`);
        return;
      }
      const itemKeys = Object.keys(item);
      for (const k of itemKeys) {
        if (k !== 'scope' && k !== 'rule') {
          errors.push(`new_decisions[${i}] has unexpected property "${k}"`);
        }
      }
      if (typeof item.scope !== 'string' || !item.scope.trim()) {
        errors.push(`new_decisions[${i}].scope must be a non-empty string`);
      }
      if (typeof item.rule !== 'string' || !item.rule.trim()) {
        errors.push(`new_decisions[${i}].rule must be a non-empty string`);
      } else if (item.rule.length > 280) {
        errors.push(`new_decisions[${i}].rule exceeds maxLength 280`);
      }
    });
  }

  if (!Array.isArray(obj.blockers)) {
    errors.push('blockers must be an array of strings');
  } else {
    if (obj.blockers.length > 10) errors.push('blockers exceeds maxItems 10');
    obj.blockers.forEach((v, i) => {
      if (typeof v !== 'string') errors.push(`blockers[${i}] must be a string`);
      else if (v.length > 280) errors.push(`blockers[${i}] exceeds maxLength 280`);
    });
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Normalize a relative file path to POSIX forward slashes without leading "./".
 */
export function normalizeRelPath(p) {
  return String(p || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
}

/**
 * Convert a glob pattern (*, **, ?) into a RegExp matching normalized POSIX paths.
 */
export function globToRegExp(glob) {
  const norm = normalizeRelPath(glob);
  let regex = '^';
  let i = 0;
  while (i < norm.length) {
    const ch = norm[i];
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          regex += '(?:.*/)?';
          i += 3;
          continue;
        }
        regex += '.*';
        i += 2;
        continue;
      }
      regex += '[^/]*';
      i += 1;
    } else if (ch === '?') {
      regex += '[^/]';
      i += 1;
    } else {
      regex += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }
  regex += '$';
  return new RegExp(regex);
}

/**
 * Check whether a repo-relative path matches at least one allowed glob pattern.
 * An empty/omitted allowed_paths list defaults to allowing any non-.relay path.
 */
export function matchesAllowedPaths(relPath, patterns) {
  const norm = normalizeRelPath(relPath);
  if (!patterns || patterns.length === 0) return true;
  return patterns.some((pat) => globToRegExp(pat).test(norm));
}

export function createDefaultSpec(projectName) {
  return `# Project Specification: ${projectName}

> Read-only constitution for Agent Relay workers. Workers MUST NOT edit this file.

## Objective
Describe the end goal, architecture boundaries, and acceptance criteria here.

## Technical Constraints
- Keep changes minimal, tested, and within each task's \`allowed_paths\`.
- Follow all locked architectural decisions in \`.relay/DECISIONS.jsonl\`.
- Do not refactor unrelated modules outside your assigned atomic task.

## Global Verification
- All unit tests and static checks must pass before marking a task \`done\`.
`;
}
