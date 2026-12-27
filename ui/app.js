import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { SUPPORTED_LOCALES, createTranslator, normalizeLocale } from './i18n.js';

const app = new App({ name: 'Quota Relay', version: '1.0.0' }, {});

let state = null;
let connected = false;
let hostCaps = {};
let hostLocale = null;
let manualLang = null;
let tr = createTranslator(navigator.language || 'en');

let activeTab = 'tasks';
let taskFilter = 'all';
let expandedTasks = new Set();
let busy = false;
let probingInBg = false;
let resolveTargetId = null;
let runTargetTaskId = null;

const $ = (id) => document.getElementById(id);

const FALLBACK_CATALOG = {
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

const ENGINE_GROUP_LABELS = {
  agy: 'Antigravity (Gemini)',
  'agy-3p': 'Antigravity (Claude/GPT 3P)',
  codex: 'OpenAI Codex CLI',
  claude: 'Claude Code CLI',
  opencode: 'OpenCode CLI',
};

const INSTALL_HINTS = {
  claude: { name: 'Claude Code CLI', cmd: 'npm install -g @anthropic-ai/claude-code' },
  opencode: { name: 'OpenCode CLI', cmd: 'npm install -g opencode-ai' },
  codex: { name: 'OpenAI Codex CLI', cmd: 'npm install -g @openai/codex' },
  agy: { name: 'Antigravity CLI', cmd: 'agy --version' },
};

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatTimeHM(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
}

function getCatalog() {
  return state?.modelCatalog || FALLBACK_CATALOG;
}

function findModelMeta(modelId) {
  if (!modelId) return null;
  const cat = getCatalog();
  for (const [engineId, list] of Object.entries(cat)) {
    for (const item of list) {
      if (item.id === modelId) return { engineId, ...item };
    }
  }
  return null;
}

function resolveActiveLocale() {
  const urlLang = normalizeLocale(new URLSearchParams(window.location.search).get('lang'));
  const polLang = normalizeLocale(state?.project?.policy?.ui_locale);
  const chosen = manualLang || urlLang || polLang || normalizeLocale(hostLocale) || normalizeLocale(navigator.language) || 'en';
  tr = createTranslator(chosen);
  document.documentElement.lang = tr.lang;
}

function parseColorDarkness(cssColor) {
  if (!cssColor) return null;
  const c = cssColor.trim();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(c);
  if (hex) {
    let h = hex[1];
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    const lum = (0.299 * parseInt(h.slice(0, 2), 16) + 0.587 * parseInt(h.slice(2, 4), 16) + 0.114 * parseInt(h.slice(4, 6), 16)) / 255;
    return lum < 0.45 ? 'dark' : 'light';
  }
  const rgb = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(c);
  if (rgb) {
    const lum = (0.299 * Number(rgb[1]) + 0.587 * Number(rgb[2]) + 0.114 * Number(rgb[3])) / 255;
    return lum < 0.45 ? 'dark' : 'light';
  }
  return null;
}

function syncHostContext(ctx) {
  if (!ctx) return;
  if (ctx.locale) {
    hostLocale = ctx.locale;
    resolveActiveLocale();
  }
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx.styles?.css?.fonts) {
    try { applyHostFonts(ctx.styles.css.fonts); } catch {}
  }
  let resolvedTheme = ctx.theme;
  if (!resolvedTheme && ctx.styles?.variables?.['--color-background-primary']) {
    resolvedTheme = parseColorDarkness(ctx.styles.variables['--color-background-primary']);
  }
  if (resolvedTheme === 'dark' || resolvedTheme === 'light') {
    document.documentElement.setAttribute('data-theme', resolvedTheme);
    try { applyDocumentTheme(resolvedTheme); } catch {}
  }
  applyStaticLabels();
  if (state) render();
}

function showToast(msg, level = 'ok') {
  const el = $('toast');
  el.className = `toast visible ${level}`;
  $('toast-text').textContent = msg;
}

function hideToast() {
  $('toast').className = 'toast';
}

function updateLiveStatusPill(text, cls = 'accent') {
  const pill = $('live-status-pill');
  pill.className = `pill ${cls}`;
  pill.textContent = text;
}

function setBusy(flag, statusText = null) {
  busy = flag;
  for (const id of ['btn-refresh', 'btn-dry-run', 'btn-run-tick', 'btn-add-task', 'btn-open-init']) {
    const el = $(id);
    if (el) el.disabled = flag;
  }
  if (flag && statusText) updateLiveStatusPill(statusText, 'warn');
  else if (!flag && !probingInBg) updateLiveStatusPill(tr.t('statusReady'), 'ok');
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(tr.t('toastCopied'), 'ok');
  } catch {
    showToast(text, 'ok');
  }
}

async function callTool(name, args = {}, { silent = false, statusLabel = null } = {}) {
  if (!connected) {
    showToast(tr.t('toastPreview'), 'warn');
    return null;
  }
  if (!silent) setBusy(true, statusLabel || tr.t('statusWorking'));
  try {
    const res = await app.callServerTool({ name, arguments: args });
    if (res?.isError) {
      showToast(res?.content?.[0]?.text || 'Error', 'error');
      return null;
    }
    if (res?.structuredContent) {
      state = res.structuredContent;
      resolveActiveLocale();
      applyStaticLabels();
      render();
    }
    return res;
  } catch (err) {
    if (!silent) showToast(err?.message || String(err), 'error');
    return null;
  } finally {
    if (!silent) setBusy(false);
  }
}

async function refreshQuotasInBackground() {
  if (!connected || probingInBg) return;
  probingInBg = true;
  updateLiveStatusPill(tr.t('statusProbing'), 'accent');
  try {
    const res = await app.callServerTool({
      name: 'app_get_state',
      arguments: { repoDir: state?.project?.repoDir || undefined, forceProbe: true },
    });
    if (res?.structuredContent) {
      state = res.structuredContent;
      render();
    }
  } catch {} finally {
    probingInBg = false;
    if (!busy) updateLiveStatusPill(tr.t('statusReady'), 'ok');
  }
}

/* ---------------- Static i18n Hydration ---------------- */

function populateModelSelect(selectEl, currentValue = '', filterEngine = null) {
  const cat = getCatalog();
  const engineOrder = ['agy', 'agy-3p', 'codex', 'claude', 'opencode'];
  const enginesToShow = filterEngine && cat[filterEngine] ? [filterEngine] : engineOrder;

  let html = `<option value="">${esc(tr.t('modelAuto'))}</option>`;
  let matchedKnown = currentValue === '';

  for (const engId of enginesToShow) {
    const items = cat[engId] || [];
    if (!items.length) continue;
    html += `<optgroup label="${esc(ENGINE_GROUP_LABELS[engId] || engId)}">`;
    for (const m of items) {
      const sel = m.id === currentValue ? 'selected' : '';
      if (sel) matchedKnown = true;
      html += `<option value="${esc(m.id)}" ${sel}>${esc(m.label)} (${esc(m.id)})</option>`;
    }
    html += `</optgroup>`;
  }

  html += `<option value="__custom__" ${!matchedKnown && currentValue ? 'selected' : ''}>${esc(tr.t('modelCustom'))}</option>`;
  selectEl.innerHTML = html;
}

function populateEffortSelect(selectEl, currentValue = '') {
  const opts = [
    ['', tr.t('effortAuto')],
    ['low', tr.t('effortLow')],
    ['medium', tr.t('effortMedium')],
    ['high', tr.t('effortHigh')],
    ['xhigh', tr.t('effortXHigh')],
    ['max', tr.t('effortMax')],
  ];
  selectEl.innerHTML = opts
    .map(([val, lbl]) => `<option value="${esc(val)}" ${val === currentValue ? 'selected' : ''}>${esc(lbl)}</option>`)
    .join('');
}

function updateTaskModelHint() {
  const selVal = $('inp-task-model-select').value;
  const customWrap = $('custom-model-wrap');
  const isCustom = selVal === '__custom__';
  customWrap.style.display = isCustom ? 'flex' : 'none';

  const modelId = isCustom ? $('inp-task-model-custom').value.trim() : selVal;
  const meta = findModelMeta(modelId);
  const hintEl = $('task-model-hint');

  if (meta) {
    const effList = meta.efforts.length ? meta.efforts.join(' / ') : 'default';
    hintEl.textContent = tr.t('modelHintOwner', {
      engine: ENGINE_GROUP_LABELS[meta.engineId] || meta.engineId,
      efforts: effList,
    });
  } else {
    hintEl.textContent = tr.t('modelHintAny');
  }
}

function applyStaticLabels() {
  const t = tr.t;
  $('sel-lang').innerHTML = SUPPORTED_LOCALES.map(
    (l) => `<option value="${l.code}" ${l.code === tr.lang ? 'selected' : ''}>🌐 ${l.label}</option>`
  ).join('');

  $('btn-refresh').textContent = t('btnRefresh');
  $('btn-dry-run').textContent = t('btnDryRun');
  $('btn-run-tick').textContent = t('btnRunNext');
  $('btn-open-init').textContent = t('btnAddRepo');
  $('btn-ai-plan').textContent = t('btnAiPlan');
  $('lbl-quota-pool').textContent = t('quotaPoolTitle');
  $('lbl-strategy').textContent = t('lblStrategy');
  $('opt-strat-earliest').textContent = t('stratEarliest');
  $('opt-strat-highest').textContent = t('stratHighest');
  $('opt-strat-fixed').textContent = t('stratFixed');
  $('lbl-min-5h').textContent = t('lblMin5h');
  $('lbl-cross-review').textContent = t('lblCrossReview');
  $('lbl-tab-tasks').textContent = t('tabTasks');
  $('lbl-tab-handoffs').textContent = t('tabHandoffs');
  $('lbl-tab-spec').textContent = t('tabSpec');
  $('lbl-tab-settings').textContent = t('tabSettings');
  $('lbl-tab-manual').textContent = t('tabManual');
  $('flt-all').textContent = t('filterAll');
  $('flt-ready').textContent = t('filterReady');
  $('flt-blocked').textContent = t('filterBlocked');
  $('flt-done').textContent = t('filterDone');
  $('btn-add-task').textContent = t('btnAddTask');

  // Task dialog labels & options
  $('lbl-fld-title').textContent = t('fldTaskTitle');
  $('inp-task-title').placeholder = t('phTaskTitle');
  $('lbl-fld-desc').textContent = t('fldTaskDesc');
  $('inp-task-desc').placeholder = t('phTaskDesc');
  $('lbl-fld-policy').textContent = t('fldTaskPolicy');
  $('lbl-fld-model').textContent = t('fldTaskModel');
  $('lbl-fld-effort').textContent = t('fldTaskEffort');
  $('lbl-fld-custom-model').textContent = t('fldCustomModel');
  $('inp-task-model-custom').placeholder = t('phCustomModel');
  $('lbl-fld-paths').textContent = t('fldTaskPaths');
  $('lbl-fld-verify').textContent = t('fldTaskVerify');
  $('lbl-fld-deps').textContent = t('fldTaskDeps');
  $('btn-task-cancel').textContent = t('btnCancel');
  $('btn-task-save').textContent = t('btnSaveTask');

  const polOpts = [
    ['any', t('polAny')],
    ['agy_first', t('polAgyFirst')],
    ['codex_first', t('polCodexFirst')],
    ['claude_first', t('polClaudeFirst')],
    ['opencode_first', t('polOpencodeFirst')],
    ['only:agy', t('polOnlyAgy')],
    ['only:agy-3p', t('polOnlyAgy3p')],
    ['only:codex', t('polOnlyCodex')],
    ['only:claude', t('polOnlyClaude')],
    ['only:opencode', t('polOnlyOpencode')],
  ];
  const curPol = $('inp-task-policy').value || 'any';
  $('inp-task-policy').innerHTML = polOpts
    .map(([v, l]) => `<option value="${v}" ${v === curPol ? 'selected' : ''}>${esc(l)}</option>`)
    .join('');

  // Other modal labels
  $('dlg-project-heading').textContent = t('dlgInitTitle');
  $('lbl-proj-dir').textContent = t('fldProjDir');
  $('lbl-proj-name').textContent = t('fldProjName');
  $('btn-proj-cancel').textContent = t('btnCancel');
  $('btn-proj-save').textContent = t('btnConfirmInit');

  $('lbl-resolve-title').textContent = t('dlgResolveTitle');
  $('lbl-resolve-note').textContent = t('fldResolveNote');
  $('lbl-resolve-scope').textContent = t('fldResolveScope');
  $('lbl-resolve-rule').textContent = t('fldResolveRule');
  $('lbl-resolve-reopen').textContent = t('chkResolveReopen');
  $('btn-resolve-cancel').textContent = t('btnCancel');
  $('btn-resolve-save').textContent = t('btnConfirmResolve');

  $('dlg-spec-heading').textContent = t('dlgSpecTitle');
  $('lbl-spec-hint').textContent = t('fldSpecHint');
  $('btn-spec-cancel').textContent = t('btnCancel');
  $('btn-spec-save').textContent = t('btnSaveSpec');

  $('dlg-decision-heading').textContent = t('dlgDecTitle');
  $('lbl-dec-scope').textContent = t('fldDecScope');
  $('lbl-dec-rule').textContent = t('fldDecRule');
  $('btn-dec-cancel').textContent = t('btnCancel');
  $('btn-dec-save').textContent = t('btnSaveDec');

  $('lbl-run-title').textContent = t('dlgRunTitle');
  $('lbl-run-engine').textContent = t('fldRunEngine');
  $('lbl-run-model').textContent = t('fldTaskModel');
  $('lbl-run-effort').textContent = t('fldTaskEffort');
  $('btn-run-cancel').textContent = t('btnCancel');
  $('btn-run-start').textContent = t('btnStartTurn');
  $('inp-run-engine').innerHTML = [
    ['', t('runEngineAuto')],
    ['agy', ENGINE_GROUP_LABELS.agy],
    ['codex', ENGINE_GROUP_LABELS.codex],
    ['agy-3p', ENGINE_GROUP_LABELS['agy-3p']],
    ['claude', ENGINE_GROUP_LABELS.claude],
    ['opencode', ENGINE_GROUP_LABELS.opencode],
  ]
    .map(([v, l]) => `<option value="${v}">${esc(l)}</option>`)
    .join('');

  $('dlg-ai-plan-heading').textContent = t('dlgAiTitle');
  $('lbl-ai-goal').textContent = t('fldAiGoal');
  $('btn-ai-cancel').textContent = t('btnCancel');
  $('btn-ai-send').textContent = t('btnSendAi');
}

/* ---------------- Dynamic Renderers ---------------- */

function renderHeaderAndKpis() {
  const t = tr.t;
  const sel = $('project-select');
  const reg = state?.registry || { projects: [], activeProject: null };
  if (!reg.projects?.length) {
    sel.innerHTML = `<option value="">${esc(t('noRepoOption'))}</option>`;
  } else {
    sel.innerHTML = reg.projects
      .map((p) => {
        const base = p.split(/[\\/]/).filter(Boolean).pop() || p;
        const selected = p === state?.project?.repoDir || p === reg.activeProject ? 'selected' : '';
        return `<option value="${esc(p)}" ${selected}>${esc(base)}</option>`;
      })
      .join('');
  }

  const p = state?.project;
  const branchPill = $('branch-pill');
  const kpiStrip = $('kpi-strip');
  $('btn-ai-plan').style.display = connected && hostCaps?.message && p ? 'inline-flex' : 'none';

  if (!p) {
    branchPill.style.display = 'none';
    kpiStrip.innerHTML = `<span>${esc(t('noRepoHint'))}</span>`;
    return;
  }

  branchPill.style.display = 'inline-flex';
  branchPill.textContent = `${t('branchPrefix')}: ${p.branch || 'main'}`;

  const total = p.tasks.length;
  const done = p.tasks.filter((x) => x.status === 'done').length;
  const blocked = p.tasks.filter((x) => x.status.startsWith('blocked') || x.status === 'failed').length;
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;

  kpiStrip.innerHTML = `
    <div class="mini-progress" title="${pct}%">
      <div class="mini-progress-fill" style="width:${pct}%"></div>
    </div>
    <span><strong>${done}</strong>/${total} ${esc(t('kpiDone'))}</span>
    ${blocked > 0 ? `<span class="pill danger">${blocked} ${esc(t('kpiBlocked'))}</span>` : ''}
    <span>${p.state?.turnCount || 0} ${esc(tr.lang === 'en' && p.state?.turnCount === 1 ? 'turn' : t('kpiTurns'))}</span>
  `;
}

function renderQuotas() {
  const t = tr.t;
  const grid = $('quota-grid');
  const unWrap = $('uninstalled-wrap');
  $('quota-updated-label').textContent = state?.quotasUpdatedAt
    ? `${t('updatedAt')} ${formatTimeHM(state.quotasUpdatedAt)}`
    : '';

  const engines = state?.engines || {};
  const disabledSet = new Set(state?.project?.policy?.disabled_engines || []);
  const modelsMap = state?.project?.policy?.engine_models || {};
  const nextEngineId = state?.project?.nextRoute?.engineId || null;
  const project = state?.project;
  const reviewing = project?.tasks?.find(x => x.id === project.nextTaskId)?.role === 'review';
  const min5h = reviewing ? (project.policy.min_review_five_hour_pct ?? 10)
    : (project?.policy?.min_five_hour_pct ?? 20);

  const order = ['agy', 'codex', 'agy-3p', 'claude', 'opencode'];
  const activeCards = [];
  const missingList = [];

  for (const id of order) {
    const q = engines[id];
    if (!q) continue;
    if (!q.installed || q.status === 'not_installed') {
      missingList.push(q);
      continue;
    }

    const isPaused = disabledSet.has(id);
    const inCooldown = q.cooldownUntil && Date.parse(q.cooldownUntil) > Date.now();
    const isWinner = id === nextEngineId && !isPaused;

    let dotCls = 'ok';
    let fillCls = '';
    let badgeHtml = '';
    let pctText = '--';
    let width5h = 0;

    const no5hCap = q.status === 'ok' && q.probeMode === 'active' && q.hasFiveHourCap === false;
    const minWeekly = state?.project?.policy?.min_weekly_pct ?? 5;

    if (isPaused) {
      dotCls = '';
      badgeHtml = `<span class="pill">${esc(t('badgePaused'))}</span>`;
    } else if (inCooldown) {
      dotCls = 'danger';
      fillCls = 'danger';
      badgeHtml = `<span class="pill danger">${esc(t('badgeCooldown'))}</span>`;
    } else if (q.status === 'pending_probe') {
      dotCls = 'warn';
      pctText = '...';
      badgeHtml = `<span class="pill warn">${esc(t('badgeProbing'))}</span>`;
    } else if (q.status !== 'ok') {
      dotCls = 'warn';
      badgeHtml = '<span class="pill warn">' + esc(t('unknownQuota')) + '</span>';
    } else if (q.probeMode === 'passive') {
      dotCls = 'ok';
      fillCls = 'passive';
      pctText = t('pctReady');
      width5h = 100;
      badgeHtml = isWinner
        ? `<span class="pill accent">${esc(t('badgeNextUp'))}</span>`
        : `<span class="pill accent">${esc(t('badgePassive'))}</span>`;
    } else if (no5hCap) {
      pctText = t('pctNo5hCap');
      if (typeof q.weeklyRemainingPct === 'number') {
        width5h = Math.max(0, Math.min(100, q.weeklyRemainingPct));
        if (q.weeklyRemainingPct < minWeekly) {
          dotCls = 'danger';
          fillCls = 'danger';
        } else if (q.weeklyRemainingPct < 25) {
          dotCls = 'warn';
          fillCls = 'warn';
        } else {
          dotCls = 'ok';
        }
        badgeHtml = isWinner
          ? `<span class="pill accent">${esc(t('badgeNextUp'))}</span>`
          : `<span class="pill ok">${esc(t('badgeWeeklyOnly'))}</span>`;
      } else {
        dotCls = 'ok';
        fillCls = 'passive';
        width5h = 100;
        badgeHtml = isWinner
          ? `<span class="pill accent">${esc(t('badgeNextUp'))}</span>`
          : `<span class="pill accent">${esc(t('badgeSharedPayg'))}</span>`;
      }
    } else if (typeof q.fiveHourRemainingPct === 'number') {
      pctText = `${q.fiveHourRemainingPct}%`;
      width5h = Math.max(0, Math.min(100, q.fiveHourRemainingPct));
      if (q.fiveHourRemainingPct < min5h) {
        dotCls = 'danger';
        fillCls = 'danger';
        badgeHtml = `<span class="pill danger">${esc(t('badgeBelowMin', { min: min5h }))}</span>`;
      } else if (q.fiveHourRemainingPct < 45) {
        dotCls = 'warn';
        fillCls = 'warn';
        badgeHtml = isWinner
          ? `<span class="pill accent">${esc(t('badgeNextUp'))}</span>`
          : `<span class="pill warn">${esc(t('badgeLow'))}</span>`;
      } else {
        dotCls = 'ok';
        badgeHtml = isWinner
          ? `<span class="pill accent">${esc(t('badgeNextUp'))}</span>`
          : `<span class="pill ok">${esc(t('badgeReady'))}</span>`;
      }
    } else {
      dotCls = 'warn';
      badgeHtml = `<span class="pill warn">${esc(q.status || '?')}</span>`;
    }

    if (!isPaused && !inCooldown && q.status === 'ok' && q.weeklyRemainingPct != null
        && q.weeklyRemainingPct < minWeekly) {
      dotCls = fillCls = 'danger';
      badgeHtml = '<span class="pill danger">' + esc(t('weeklyLow', { min: minWeekly })) + '</span>';
    }

    const resetText = inCooldown
      ? `${t('cooldownUntil')} ${formatTimeHM(q.cooldownUntil)}`
      : q.probeMode === 'passive'
        ? t('passiveHint')
        : no5hCap
          ? q.weeklyResetAt
            ? tr.formatReset(q.weeklyResetAt)
            : ''
          : q.status === 'ok' ? tr.formatReset(q.fiveHourResetAt) : '';

    const wkPct = typeof q.weeklyRemainingPct === 'number' ? q.weeklyRemainingPct : null;
    const secondaryLabel = no5hCap
      ? wkPct !== null
        ? t('weeklyOnlySub', { pct: wkPct })
        : t('sharedPaygSub')
      : wkPct !== null
        ? t('weeklyRemain', { pct: wkPct })
        : q.planHint || '';
    const showThresholdTick = Number.isFinite(q.fiveHourRemainingPct) && !no5hCap;
    const showSecondaryMiniBar = wkPct !== null && !no5hCap;
    const customModel = modelsMap[id]
      ? `${t('modelPrefix')}: ${modelsMap[id]}`
      : q.nativeSchema
        ? t('nativeSchema')
        : t('outerSchema');

    activeCards.push(`
      <article class="engine-card ${isWinner ? 'is-winner' : ''} ${isPaused ? 'is-paused' : ''}">
        <div class="engine-top">
          <div class="engine-title-wrap">
            <span class="status-dot ${dotCls}" aria-hidden="true"></span>
            <span class="engine-name" title="${esc(q.label || id)}">${esc(q.shortLabel || id)}</span>
          </div>
          ${badgeHtml}
        </div>

        <div class="meter-main">
          <span class="pct-big" style="${no5hCap ? 'font-size:15.5px' : ''}">${esc(pctText)}</span>
          <span class="reset-hint">${esc(resetText)}</span>
        </div>

        <div class="bar-5h" style="visibility:${showThresholdTick || (no5hCap && wkPct !== null) ? 'visible' : 'hidden'}">
          <div class="bar-5h-fill ${fillCls}" style="width:${width5h}%"></div>
          ${showThresholdTick ? `<div class="threshold-tick" style="left:${min5h}%"></div>` : ''}
        </div>

        <div class="weekly-row">
          <span>${esc(secondaryLabel)}</span>
          ${
            showSecondaryMiniBar
              ? `<div class="bar-wk"><div class="bar-wk-fill" style="width:${Math.max(0, Math.min(100, wkPct))}%"></div></div>`
              : ''
          }
        </div>

        <div class="engine-bottom">
          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(customModel)}">${esc(customModel)}</span>
          <div class="btn-cluster">
            ${inCooldown ? `<button type="button" class="sm" data-clear-cooldown="${esc(id)}">${esc(t('btnClearCooldown'))}</button>` : ''}
            ${state?.project ? `<button type="button" class="sm" data-toggle-engine="${esc(id)}">${esc(isPaused ? t('btnEnable') : t('btnPause'))}</button>` : ''}
          </div>
        </div>
      </article>
    `);
  }

  grid.innerHTML = activeCards.length
    ? activeCards.join('')
    : `<div class="empty-box">${esc(t('noEnginesInstalled'))}</div>`;

  if (missingList.length === 0) {
    unWrap.innerHTML = '';
  } else {
    const names = missingList.map((m) => m.shortLabel || m.engineId).join(' · ');
    const boxes = missingList
      .map((m) => {
        const info = INSTALL_HINTS[m.engineId] || { name: m.label || m.engineId, cmd: '' };
        return `
          <div class="setup-box">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:6px">
              <strong>${esc(info.name)}</strong>
              ${info.cmd ? `<button type="button" class="sm" data-copy-cmd="${esc(info.cmd)}">${esc(t('btnCopyInstall'))}</button>` : ''}
            </div>
            ${info.cmd ? `<code class="chip">${esc(info.cmd)}</code>` : ''}
          </div>
        `;
      })
      .join('');

    unWrap.innerHTML = `
      <details class="uninstalled-drawer">
        <summary>
          <span>${esc(t('uninstalledSummary', { count: missingList.length }))}<strong>${esc(names)}</strong></span>
          <span class="pill">${esc(t('expandSetup'))}</span>
        </summary>
        <div class="uninstalled-list">${boxes}</div>
      </details>
    `;
  }
}

function renderRoutingBanner() {
  const t = tr.t;
  const card = $('routing-card');
  const p = state?.project;
  if (!p) {
    card.style.display = 'none';
    return;
  }
  card.style.display = 'flex';
  $('sel-strategy').value = p.policy.scheduling_strategy || 'earliest_reset_first';
  $('sel-min-5h').value = String(p.policy.min_five_hour_pct ?? 20);
  $('chk-cross-review').checked = Boolean(p.policy.enable_cross_review);

  const banner = $('next-baton-banner');
  const nextTask = p.tasks.find((x) => x.id === p.nextTaskId);
  const nextEngId = p.nextRoute?.engineId;
  const engObj = nextEngId ? state.engines?.[nextEngId] : null;

  if (nextTask && engObj) {
    const pctInfo =
      typeof engObj.fiveHourRemainingPct === 'number'
        ? t('nextBaton5h', { pct: engObj.fiveHourRemainingPct, reset: tr.formatReset(engObj.fiveHourResetAt) })
        : engObj.probeMode === 'active' && engObj.hasFiveHourCap === false
          ? typeof engObj.weeklyRemainingPct === 'number'
            ? t('nextBatonNo5h', { pct: engObj.weeklyRemainingPct })
            : t('nextBatonPayg')
          : t('nextBatonPassive');
    const modelTag = nextTask.model ? ` <span class="chip">${esc(nextTask.model)}</span>` : '';
    const effortTag = nextTask.effort ? ` <span class="pill effort-pill-high">${esc(nextTask.effort.toUpperCase())}</span>` : '';
    banner.innerHTML = `
      <div>
        <strong>${esc(t('nextBatonTitle'))}</strong>
        <span class="mono-id">${esc(nextTask.id)}</span> ${esc(nextTask.title)}
        ➔ <span class="pill accent">${esc(engObj.shortLabel || nextEngId)}</span>${modelTag}${effortTag}
        <span style="color:var(--text-muted)">(${esc(pctInfo)})</span>
      </div>
      <button type="button" class="sm" data-open-run-task="${esc(nextTask.id)}">${esc(t('btnRunDirected'))}</button>
    `;
  } else if (nextTask) {
    banner.innerHTML = `
      <div>
        <strong>${esc(t('waitingQuotaTitle'))}</strong>
        ${esc(t('waitingQuotaDesc', { id: nextTask.id }))}
      </div>
    `;
  } else {
    const hasBlocked = p.tasks.some((x) => x.status.startsWith('blocked') || x.status === 'failed');
    banner.innerHTML = `
      <div>
        <strong>${esc(hasBlocked ? t('queueBlockedTitle') : t('queueDoneTitle'))}</strong>
        <span style="color:var(--text-muted)"> — ${esc(hasBlocked ? t('queueBlockedHint') : t('queueDoneHint'))}</span>
      </div>
    `;
  }
}

function getStatusDisplay(status) {
  const t = tr.t;
  const map = {
    pending: { text: t('stPending'), cls: 'warn' },
    in_progress: { text: t('stInProgress'), cls: 'accent' },
    done: { text: t('stDone'), cls: 'ok' },
    blocked_design_conflict: { text: t('stBlockedConflict'), cls: 'danger' },
    blocked_env: { text: t('stBlockedEnv'), cls: 'danger' },
    failed: { text: t('stFailed'), cls: 'danger' },
  };
  return map[status] || { text: status, cls: '' };
}

function getPolicyLabel(pol) {
  const t = tr.t;
  const map = {
    any: t('polAny'),
    agy_first: t('polAgyFirst'),
    codex_first: t('polCodexFirst'),
    claude_first: t('polClaudeFirst'),
    opencode_first: t('polOpencodeFirst'),
    'only:agy': t('polOnlyAgy'),
    'only:agy-3p': t('polOnlyAgy3p'),
    'only:codex': t('polOnlyCodex'),
    'only:claude': t('polOnlyClaude'),
    'only:opencode': t('polOnlyOpencode'),
  };
  return map[pol] || pol;
}

function renderTasksTab() {
  const t = tr.t;
  const listEl = $('tasks-list');
  const p = state?.project;
  if (!p) {
    $('cnt-tasks').textContent = '0';
    listEl.innerHTML = `<div class="empty-box">${esc(t('emptyNoRepo'))}</div>`;
    return;
  }

  $('cnt-tasks').textContent = String(p.tasks.length);
  for (const btn of document.querySelectorAll('#task-filters .filter-btn')) {
    btn.classList.toggle('active', btn.getAttribute('data-filter') === taskFilter);
  }

  const doneIds = new Set(p.tasks.filter((x) => x.status === 'done').map((x) => x.id));
  const filtered = p.tasks.filter((x) => {
    if (taskFilter === 'ready') return x.status === 'pending' || x.status === 'in_progress';
    if (taskFilter === 'blocked') return x.status.startsWith('blocked') || x.status === 'failed';
    if (taskFilter === 'done') return x.status === 'done';
    return true;
  });

  if (filtered.length === 0) {
    listEl.innerHTML = `<div class="empty-box">${esc(t('emptyFilteredTasks'))}</div>`;
    return;
  }

  listEl.innerHTML = filtered
    .map((item) => {
      const isNext = item.id === p.nextTaskId;
      const isBlocked = item.status.startsWith('blocked') || item.status === 'failed';
      const isDone = item.status === 'done';
      const depsReady = (item.deps || []).every((d) => doneIds.has(d));
      const canRunNow = !isDone && depsReady;
      const st = getStatusDisplay(item.status);
      const expanded = expandedTasks.has(item.id);

      const effCls =
        item.effort === 'max' || item.effort === 'xhigh'
          ? 'effort-pill-max'
          : item.effort === 'high'
            ? 'effort-pill-high'
            : '';

      const modelHtml = item.model
        ? `<span>${esc(t('lblModel'))}: <code class="chip">${esc(item.model)}</code></span>`
        : '';
      const effortHtml = item.effort
        ? `<span>${esc(t('lblEffort'))}: <span class="pill ${effCls}">${esc(item.effort.toUpperCase())}</span></span>`
        : '';
      const depsHtml = (item.deps || []).length
        ? `<span>${esc(t('lblDeps'))}: ${item.deps.map((d) => `<code class="chip">${esc(d)}${doneIds.has(d) ? ' ✓' : ''}</code>`).join(' ')}</span>`
        : '';
      const pathsHtml = (item.allowed_paths || []).length
        ? `<span>${esc(t('lblPaths'))}: ${item.allowed_paths.map((g) => `<code class="chip">${esc(g)}</code>`).join(' ')}</span>`
        : `<span>${esc(t('lblPaths'))}: ${esc(t('pathsAll'))}</span>`;
      const byHtml = item.completed_by
        ? `<span>${esc(t('lblDoneBy'))}: <code class="chip">${esc(item.completed_by)}</code></span>`
        : item.retries > 0
          ? `<span>${esc(t('lblRetries', { n: item.retries }))}</span>`
          : '';

      const historyRows = (item.assigned_history || [])
        .map((h) => `<li>#${esc(h.turn)} · <code>${esc(h.engine)}</code> ➔ ${esc(h.outcome)} (${formatTimeHM(h.at)})</li>`)
        .join('');

      return `
        <article class="task-card ${isNext ? 'is-next' : ''} ${isBlocked ? 'is-blocked' : ''} ${isDone ? 'is-done' : ''}">
          <div class="card-row-between">
            <div class="title-cluster">
              <span class="mono-id">${esc(item.id)}</span>
              <span class="pill ${item.role === 'review' ? 'accent' : ''}">${esc(item.role === 'review' ? t('roleReview') : t('roleImpl'))}</span>
              ${isNext ? `<span class="pill accent">${esc(t('pillNextReady'))}</span>` : ''}
              <span class="item-title">${esc(item.title)}</span>
            </div>
            <span class="pill ${st.cls}">${esc(st.text)}</span>
          </div>

          <div class="meta-chips">
            <span>${esc(t('lblRoute'))}: <code class="chip">${esc(getPolicyLabel(item.engine_policy))}</code></span>
            ${modelHtml}
            ${effortHtml}
            ${depsHtml}
            ${pathsHtml}
            ${byHtml}
          </div>

          ${item.last_error ? `<div class="alert-box">${esc(item.last_error)}</div>` : ''}

          ${
            expanded
              ? `
                <div class="task-drawer">
                  <div><strong>${esc(t('lblDesc'))}</strong>${esc(item.description || t('noDesc'))}</div>
                  <div><strong>${esc(t('lblVerifyCmds'))}</strong>${
                    (item.verify_cmds || []).length
                      ? item.verify_cmds.map((c) => `<code class="chip">${esc(c)}</code>`).join(' ')
                      : esc(t('noVerifyCmds'))
                  }</div>
                  ${historyRows ? `<div><strong>${esc(t('lblHistory'))}</strong><ul class="fact-list">${historyRows}</ul></div>` : ''}
                </div>
              `
              : ''
          }

          <div class="task-actions">
            <div class="btn-cluster">
              <button type="button" class="sm ghost" data-expand-task="${esc(item.id)}">${esc(expanded ? t('btnCollapse') : t('btnExpand'))}</button>
              <button type="button" class="sm ghost" data-move-task="${esc(item.id)}" data-dir="up" aria-label="Move up">↑</button>
              <button type="button" class="sm ghost" data-move-task="${esc(item.id)}" data-dir="down" aria-label="Move down">↓</button>
            </div>
            <div class="btn-cluster">
              ${isBlocked ? `<button type="button" class="sm danger-btn" data-resolve-task="${esc(item.id)}">${esc(t('btnResolve'))}</button>` : ''}
              ${canRunNow ? `<button type="button" class="sm primary" data-open-run-task="${esc(item.id)}">${esc(t('btnRunOne'))}</button>` : ''}
              <button type="button" class="sm" data-edit-task="${esc(item.id)}">${esc(t('btnEdit'))}</button>
              ${item.status !== 'pending' ? `<button type="button" class="sm" data-reset-task="${esc(item.id)}">${esc(t('btnReset'))}</button>` : ''}
              <button type="button" class="sm danger-btn" data-delete-task="${esc(item.id)}">${esc(t('btnDelete'))}</button>
            </div>
          </div>
        </article>
      `;
    })
    .join('');
}

function renderHandoffsTab() {
  const t = tr.t;
  const pane = $('pane-handoffs');
  const handoffs = state?.project?.handoffs || [];
  $('cnt-handoffs').textContent = String(handoffs.length);

  if (!state?.project) {
    pane.innerHTML = `<div class="empty-box">${esc(t('emptyNoRepo'))}</div>`;
    return;
  }
  if (handoffs.length === 0) {
    pane.innerHTML = `<div class="empty-box">${esc(t('emptyHandoffs'))}</div>`;
    return;
  }

  const outMap = {
    done: { text: t('outDone'), cls: 'ok' },
    partial: { text: t('outPartial'), cls: 'warn' },
    failed_gate: { text: t('outFailedGate'), cls: 'danger' },
    interrupted_by_quota: { text: t('outQuota'), cls: 'danger' },
    interrupted_by_timeout: { text: t('outTimeout'), cls: 'danger' },
    blocked_design_conflict: { text: t('outBlockedConflict'), cls: 'danger' },
    blocked_env: { text: t('outBlockedEnv'), cls: 'danger' },
  };

  pane.innerHTML = handoffs
    .map((h) => {
      const m = h._meta || {};
      const outKey = m.reason || m.outcome || h.status;
      const badge = outMap[outKey] || { text: outKey, cls: 'warn' };
      const hasViolations = (m.violations || []).length > 0;
      const verifyList = m.verifyResults || [];
      const verifyPassed = verifyList.every((v) => v.passed);

      return `
        <article class="audit-card">
          <div class="card-row-between">
            <div class="title-cluster">
              <span class="mono-id">${esc(t('turnLabel', { n: m.turn ?? '?' }))}</span>
              <span class="pill accent">${esc(m.engine || '?')}</span>
              <span class="item-title">${esc(t('taskPrefix'))} ${esc(h.task_id)}</span>
              <span style="font-size:11px;color:var(--text-muted)">${formatTimeHM(m.timestamp)}</span>
            </div>
            <span class="pill ${badge.cls}">${esc(badge.text)}</span>
          </div>

          <div class="meta-chips">
            <span class="pill ${m.forensic ? 'warn' : hasViolations ? 'danger' : 'ok'}">${esc(m.forensic ? t('badgeForensic') : t('badgeSchemaOk'))}</span>
            <span class="pill ${hasViolations ? 'danger' : 'ok'}">${esc(hasViolations ? t('badgeGateBlocked') : t('badgeScopeOk'))}</span>
            ${
              verifyList.length
                ? `<span class="pill ${verifyPassed ? 'ok' : 'danger'}">${esc(t('badgeVerifyPass', { pass: verifyList.filter((v) => v.passed).length, total: verifyList.length }))}</span>`
                : ''
            }
          </div>

          <div>${esc(h.summary)}</div>

          ${
            (h.verified_facts || []).length
              ? `<div><strong style="font-size:11.5px">${esc(t('lblFacts'))}</strong><ul class="fact-list">${h.verified_facts.map((f) => `<li>${esc(f)}</li>`).join('')}</ul></div>`
              : ''
          }

          ${
            (h.touched_files || []).length
              ? `<div class="meta-chips"><span>${esc(t('lblTouched'))}</span>${h.touched_files.map((f) => `<code class="chip">${esc(f)}</code>`).join(' ')}</div>`
              : ''
          }

          <div style="font-size:11.5px;color:var(--text-muted)">
            <strong>${esc(t('lblNextStep'))}</strong>${esc(h.next_atomic_step || '-')}
          </div>

          ${hasViolations ? `<div class="alert-box"><strong>${esc(t('lblViolations'))}</strong>${esc(m.violations.join(' | '))}</div>` : ''}

          <details class="raw-details">
            <summary>${esc(t('toggleRawJson'))}</summary>
            <pre class="code-block" style="margin-top:6px">${esc(JSON.stringify(h, null, 2))}</pre>
          </details>
        </article>
      `;
    })
    .join('');
}

function renderSpecTab() {
  const t = tr.t;
  const pane = $('pane-spec');
  const p = state?.project;
  const decisions = p?.decisions || [];
  $('cnt-decisions').textContent = String(decisions.length);

  if (!p) {
    pane.innerHTML = `<div class="empty-box">${esc(t('emptyNoRepo'))}</div>`;
    return;
  }

  const hashShort = (p.state?.specSha256 || '').slice(0, 12) || '-';

  const decItems = decisions.length
    ? decisions
        .map(
          (d) => `
          <div class="card-row-between" style="padding:7px 9px;background:var(--bg-subtle);border-radius:8px">
            <div style="display:flex;flex-direction:column;gap:3px">
              <div class="title-cluster">
                <span class="mono-id">${esc(d.id)}</span>
                <span class="pill">${esc(d.scope)}</span>
                <span class="pill accent">${esc(t('lockedBy'))}: ${esc(d.by || 'agent')}</span>
              </div>
              <div>${esc(d.rule)}</div>
            </div>
            <button type="button" class="sm danger-btn" data-del-decision="${esc(d.id)}">${esc(t('btnRemove'))}</button>
          </div>
        `
        )
        .join('')
    : `<div style="color:var(--text-muted);font-size:12px">${esc(t('emptyDecisions'))}</div>`;

  pane.innerHTML = `
    <div class="panel-box">
      <div class="card-row-between">
        <div>
          <h3 style="margin:0;font-size:13px">${esc(t('adrTitle'))}</h3>
          <span style="font-size:11px;color:var(--text-muted)">${esc(t('adrSub'))}</span>
        </div>
        <button type="button" class="sm primary" id="btn-open-add-decision">${esc(t('btnAddDecision'))}</button>
      </div>
      <div style="display:flex;flex-direction:column;gap:6px">${decItems}</div>
    </div>

    <div class="panel-box">
      <div class="card-row-between">
        <div>
          <h3 style="margin:0;font-size:13px">${esc(t('specTitle'))}</h3>
          <span style="font-size:11px;color:var(--text-muted)">${esc(t('specSub', { hash: hashShort }))}</span>
        </div>
        <div class="btn-cluster">
          <button type="button" class="sm" id="btn-open-dash-md">${esc(t('btnOpenDashMd'))}</button>
          <button type="button" class="sm primary" id="btn-open-edit-spec">${esc(t('btnEditSpec'))}</button>
        </div>
      </div>
      <pre class="code-block">${esc(p.specText || p.specPreview || '')}</pre>
    </div>
  `;

  $('btn-open-add-decision')?.addEventListener('click', () => $('dlg-decision').showModal());
  $('btn-open-edit-spec')?.addEventListener('click', () => {
    $('inp-spec-content').value = p.specText || p.specPreview || '';
    $('dlg-spec').showModal();
  });
  $('btn-open-dash-md')?.addEventListener('click', async () => {
    if (!connected || !p.repoDir) return;
    const norm = p.repoDir.replace(/\\/g, '/');
    const uri = `file:///${norm.replace(/^\/+/, '')}/.relay/DASHBOARD.md`;
    try {
      await app.request(
        { method: 'com.google.antigravity/toggle-aux-pane', params: { tabType: 'fileView', uri } },
        { parse: (x) => x }
      );
    } catch {
      showToast(`${p.repoDir}/.relay/DASHBOARD.md`, 'ok');
    }
  });
}

function renderSettingsTab() {
  const t = tr.t;
  const pane = $('pane-settings');
  const p = state?.project;
  const models = p?.policy?.engine_models || {};
  const auto = state?.automation || {};
  const isWin = (auto.platform || state?.platform) === 'win32';

  const osSchedHtml = isWin
    ? `
      <div class="setup-box">
        <div class="card-row-between">
          <strong>${esc(t('schedWay2Win'))}</strong>
          <div class="btn-cluster">
            <button type="button" class="sm" data-copy-cmd="${esc(auto.schtasksCreate || '')}">${esc(t('btnCopyCreate'))}</button>
            <button type="button" class="sm" data-copy-cmd="${esc(auto.schtasksDelete || '')}">${esc(t('btnCopyDelete'))}</button>
          </div>
        </div>
        <pre class="code-block">${esc(auto.schtasksCreate || '')}</pre>
      </div>
      <div class="setup-box">
        <div class="card-row-between">
          <strong>${esc(t('schedWay2Unix'))}</strong>
          <button type="button" class="sm" data-copy-cmd="${esc(auto.cronEntry || '')}">${esc(t('btnCopyCron'))}</button>
        </div>
        <pre class="code-block">${esc(auto.cronEntry || '')}</pre>
      </div>
    `
    : `
      <div class="setup-box">
        <div class="card-row-between">
          <strong>${esc(t('schedWay2Unix'))}</strong>
          <button type="button" class="sm" data-copy-cmd="${esc(auto.cronEntry || '')}">${esc(t('btnCopyCron'))}</button>
        </div>
        <pre class="code-block">${esc(auto.cronEntry || '')}</pre>
      </div>
    `;

  pane.innerHTML = `
    <div class="panel-box">
      <h3 style="margin:0;font-size:13px">${esc(t('schedTitle'))}</h3>
      <div style="font-size:12px;color:var(--text-muted)">${esc(t('schedSub'))}</div>
      <div class="setup-box">
        <strong>${esc(t('schedWay1Title'))}</strong>
        <span style="color:var(--text-muted)">${esc(t('schedWay1Desc'))}</span>
      </div>
      ${osSchedHtml}
    </div>

    ${
      p
        ? `
      <div class="panel-box">
        <div class="card-row-between">
          <div>
            <h3 style="margin:0;font-size:13px">${esc(t('modelsTitle'))}</h3>
            <span style="font-size:11px;color:var(--text-muted)">${esc(t('modelsSub'))}</span>
          </div>
          <button type="button" class="sm primary" id="btn-save-models">${esc(t('btnSaveModels'))}</button>
        </div>
        <div class="settings-grid">
          <div class="field"><label>AGY Gemini (--model)</label><input type="text" class="mono-input" id="mdl-agy" value="${esc(models.agy || '')}" placeholder="gemini-4-neon" /></div>
          <div class="field"><label>AGY 3P (--model)</label><input type="text" class="mono-input" id="mdl-agy-3p" value="${esc(models['agy-3p'] || '')}" placeholder="claude-sonnet-5-5" /></div>
          <div class="field"><label>Codex CLI (-m)</label><input type="text" class="mono-input" id="mdl-codex" value="${esc(models.codex || '')}" placeholder="gpt-5.5" /></div>
          <div class="field"><label>Claude Code (--model)</label><input type="text" class="mono-input" id="mdl-claude" value="${esc(models.claude || '')}" placeholder="sonnet" /></div>
          <div class="field"><label>OpenCode (--model)</label><input type="text" class="mono-input" id="mdl-opencode" value="${esc(models.opencode || '')}" placeholder="anthropic/claude-sonnet-4-6" /></div>
        </div>
      </div>

      <div class="panel-box">
        <div class="card-row-between">
          <div>
            <h3 style="margin:0;font-size:13px">${esc(t('regTitle'))}</h3>
            <span style="font-size:11px;color:var(--text-muted)">${esc(t('regSub', { path: p.repoDir }))}</span>
          </div>
          <button type="button" class="sm danger-btn" id="btn-unregister-proj">${esc(t('btnUnregister'))}</button>
        </div>
      </div>
    `
        : ''
    }
  `;

  $('btn-save-models')?.addEventListener('click', async () => {
    const engine_models = {
      agy: $('mdl-agy').value.trim(),
      'agy-3p': $('mdl-agy-3p').value.trim(),
      codex: $('mdl-codex').value.trim(),
      claude: $('mdl-claude').value.trim(),
      opencode: $('mdl-opencode').value.trim(),
    };
    const res = await callTool('relay_update_policy', { repoDir: p.repoDir, engine_models });
    if (res) showToast(t('btnSaveModels') + ' ✓', 'ok');
  });

  $('btn-unregister-proj')?.addEventListener('click', async () => {
    await callTool('app_register_project', { repoDir: p.repoDir, unregister: true });
  });
}

function renderManualTab() {
  const t = tr.t;
  const pane = $('pane-manual');
  const sections = [
    ['manualSec1Title', 'manualSec1Body'],
    ['manualSec2Title', 'manualSec2Body'],
    ['manualSec3Title', 'manualSec3Body'],
    ['manualSec4Title', 'manualSec4Body'],
  ];

  pane.innerHTML = `
    <div style="display:flex;justify-content:flex-end">
      <button type="button" class="sm primary" id="btn-open-manual-file">${esc(t('btnOpenManualMd'))}</button>
    </div>
    ${sections
      .map(
        ([tk, bk]) => `
        <article class="panel-box">
          <h3 style="margin:0;font-size:13px">${esc(t(tk))}</h3>
          <div style="white-space:pre-line;font-size:12px;color:var(--text-main);line-height:1.6">${esc(t(bk))}</div>
        </article>
      `
      )
      .join('')}
  `;

  $('btn-open-manual-file')?.addEventListener('click', async () => {
    const manualUri = state?.manualUri || 'https://github.com/Raven49963/quota-relay/blob/main/docs/USER_MANUAL.md';
    if (!connected) {
      showToast(manualUri, 'ok');
      return;
    }
    try {
      await app.request(
        { method: 'com.google.antigravity/toggle-aux-pane', params: { tabType: 'fileView', uri: manualUri } },
        { parse: (x) => x }
      );
    } catch {
      showToast(manualUri, 'ok');
    }
  });
}

function render() {
  if (!state) return;
  renderHeaderAndKpis();
  renderQuotas();
  renderRoutingBanner();
  renderTasksTab();
  renderHandoffsTab();
  renderSpecTab();
  renderSettingsTab();
  renderManualTab();

  for (const name of ['tasks', 'handoffs', 'spec', 'settings', 'manual']) {
    $(`tab-${name}`).classList.toggle('active', activeTab === name);
    $(`pane-${name}`).classList.toggle('active', activeTab === name);
  }
}

/* ---------------- Modal Openers & Events ---------------- */

function openTaskModalForEdit(task = null) {
  const t = tr.t;
  $('inp-task-edit-id').value = task ? task.id : '';
  $('dlg-task-heading').textContent = task ? t('dlgEditTask', { id: task.id }) : t('dlgAddTask');
  $('inp-task-title').value = task ? task.title : '';
  $('inp-task-desc').value = task ? task.description || '' : '';
  $('inp-task-paths').value = task ? (task.allowed_paths || []).join(', ') : '';
  $('inp-task-verify').value = task ? (task.verify_cmds || []).join(' ;; ') : '';
  $('inp-task-deps').value = task ? (task.deps || []).join(', ') : '';
  $('inp-task-policy').value = task ? task.engine_policy || 'any' : 'any';

  const curModel = task?.model || '';
  const curEffort = task?.effort || '';
  const onlyMatch = /^only:(.+)$/.exec($('inp-task-policy').value);
  populateModelSelect($('inp-task-model-select'), curModel, onlyMatch ? onlyMatch[1] : null);
  populateEffortSelect($('inp-task-effort'), curEffort);
  $('inp-task-model-custom').value = $('inp-task-model-select').value === '__custom__' ? curModel : '';
  updateTaskModelHint();
  $('dlg-task').showModal();
}

function openDirectedRunModal(taskId) {
  runTargetTaskId = taskId;
  const task = state?.project?.tasks?.find((x) => x.id === taskId);
  $('run-task-id-label').textContent = taskId;
  $('inp-run-engine').value = '';
  populateModelSelect($('inp-run-model'), task?.model || '', null);
  populateEffortSelect($('inp-run-effort'), task?.effort || '');
  $('dlg-run-task').showModal();
}

function setupEvents() {
  $('toast-close').addEventListener('click', hideToast);

  $('sel-lang').addEventListener('change', (e) => {
    manualLang = e.target.value;
    resolveActiveLocale();
    applyStaticLabels();
    if (state) render();
    if (connected && state?.project?.repoDir) {
      callTool('relay_update_policy', { repoDir: state.project.repoDir, ui_locale: manualLang }, { silent: true });
    }
  });

  for (const name of ['tasks', 'handoffs', 'spec', 'settings', 'manual']) {
    $(`tab-${name}`).addEventListener('click', () => {
      activeTab = name;
      render();
    });
  }

  $('task-filters').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-filter]');
    if (!btn) return;
    taskFilter = btn.getAttribute('data-filter');
    renderTasksTab();
  });

  $('project-select').addEventListener('change', async (e) => {
    if (!e.target.value) return;
    await callTool('app_register_project', { repoDir: e.target.value });
  });

  $('btn-open-init').addEventListener('click', () => $('dlg-project').showModal());

  $('btn-refresh').addEventListener('click', async () => {
    const res = await callTool(
      'app_get_state',
      { repoDir: state?.project?.repoDir, forceProbe: true },
      { statusLabel: tr.t('statusProbing') }
    );
    if (res) showToast(tr.t('toastRefreshed'), 'ok');
  });

  $('btn-dry-run').addEventListener('click', async () => {
    const res = await callTool('relay_run_tick', { repoDir: state?.project?.repoDir, dryRun: true });
    const tick = res?.structuredContent?.lastTick;
    if (tick) {
      showToast(
        tick.selectedEngine ? `${tick.taskId} ➔ ${tick.selectedEngine} (${tick.routeReason || ''})` : tick.message || 'Idle',
        tick.selectedEngine ? 'ok' : 'warn'
      );
    }
  });

  $('btn-run-tick').addEventListener('click', async () => {
    const res = await callTool(
      'relay_run_tick',
      { repoDir: state?.project?.repoDir, dryRun: false },
      { statusLabel: tr.t('statusRunning') }
    );
    const tick = res?.structuredContent?.lastTick;
    if (tick) {
      const ok = tick.status === 'done' || tick.status === 'partial';
      showToast(`${tick.taskId || '-'} (${tick.selectedEngine || '-'}) ➔ ${tick.status}`, ok ? 'ok' : 'warn');
    }
  });

  $('btn-ai-plan').addEventListener('click', () => $('dlg-ai-plan').showModal());
  $('form-ai-plan').addEventListener('submit', async (e) => {
    if (e.submitter?.value === 'cancel') return;
    e.preventDefault();
    const goal = $('inp-ai-goal').value.trim();
    if (!goal || !connected || !hostCaps?.message) return;
    $('dlg-ai-plan').close('submit');
    try {
      await app.sendMessage({
        role: 'user',
        content: [
          {
            type: 'text',
            text: `Using relay-planner, decompose the following goal into .relay/SPEC.md and atomic tasks in ${state?.project?.repoDir || ''} (including allowed_paths, verify_cmds, and recommended model/effort per task):\n\n${goal}`,
          },
        ],
      });
      $('form-ai-plan').reset();
    } catch (err) {
      showToast(err?.message || 'Error', 'error');
    }
  });

  $('sel-strategy').addEventListener('change', (e) => {
    callTool('relay_update_policy', { repoDir: state?.project?.repoDir, scheduling_strategy: e.target.value });
  });
  $('sel-min-5h').addEventListener('change', (e) => {
    callTool('relay_update_policy', { repoDir: state?.project?.repoDir, min_five_hour_pct: Number(e.target.value) });
  });
  $('chk-cross-review').addEventListener('change', (e) => {
    callTool('relay_update_policy', { repoDir: state?.project?.repoDir, enable_cross_review: e.target.checked });
  });

  // Model & policy interactivity inside Task Modal
  $('inp-task-policy').addEventListener('change', () => {
    const onlyMatch = /^only:(.+)$/.exec($('inp-task-policy').value);
    const curModel =
      $('inp-task-model-select').value === '__custom__'
        ? $('inp-task-model-custom').value.trim()
        : $('inp-task-model-select').value;
    populateModelSelect($('inp-task-model-select'), curModel, onlyMatch ? onlyMatch[1] : null);
    updateTaskModelHint();
  });
  $('inp-task-model-select').addEventListener('change', updateTaskModelHint);
  $('inp-task-model-custom').addEventListener('input', updateTaskModelHint);

  // Sync run-task engine -> model filter
  $('inp-run-engine').addEventListener('change', () => {
    const eng = $('inp-run-engine').value || null;
    populateModelSelect($('inp-run-model'), '', eng);
  });

  $('btn-add-task').addEventListener('click', () => openTaskModalForEdit(null));

  document.addEventListener('click', async (e) => {
    const copyBtn = e.target.closest('[data-copy-cmd]');
    if (copyBtn) return copyText(copyBtn.getAttribute('data-copy-cmd'));

    const toggleEng = e.target.closest('[data-toggle-engine]');
    if (toggleEng && state?.project) {
      const id = toggleEng.getAttribute('data-toggle-engine');
      const cur = new Set(state.project.policy.disabled_engines || []);
      if (cur.has(id)) cur.delete(id);
      else cur.add(id);
      return callTool('relay_update_policy', { repoDir: state.project.repoDir, disabled_engines: [...cur] });
    }

    const clearCd = e.target.closest('[data-clear-cooldown]');
    if (clearCd) {
      return callTool('app_manage_contract', {
        repoDir: state?.project?.repoDir,
        action: 'clear_cooldown',
        engineId: clearCd.getAttribute('data-clear-cooldown'),
      });
    }

    const expBtn = e.target.closest('[data-expand-task]');
    if (expBtn) {
      const id = expBtn.getAttribute('data-expand-task');
      if (expandedTasks.has(id)) expandedTasks.delete(id);
      else expandedTasks.add(id);
      return renderTasksTab();
    }

    const moveBtn = e.target.closest('[data-move-task]');
    if (moveBtn && state?.project) {
      return callTool('app_manage_task', {
        repoDir: state.project.repoDir,
        action: moveBtn.getAttribute('data-dir') === 'up' ? 'move_up' : 'move_down',
        taskId: moveBtn.getAttribute('data-move-task'),
      });
    }

    const editBtn = e.target.closest('[data-edit-task]');
    if (editBtn && state?.project) {
      const task = state.project.tasks.find((x) => x.id === editBtn.getAttribute('data-edit-task'));
      if (task) openTaskModalForEdit(task);
      return;
    }

    const resetBtn = e.target.closest('[data-reset-task]');
    if (resetBtn && state?.project) {
      return callTool('app_manage_task', {
        repoDir: state.project.repoDir,
        action: 'update',
        taskId: resetBtn.getAttribute('data-reset-task'),
        patch: { status: 'pending' },
      });
    }

    const delTaskBtn = e.target.closest('[data-delete-task]');
    if (delTaskBtn && state?.project) {
      return callTool('app_manage_task', {
        repoDir: state.project.repoDir,
        action: 'delete',
        taskId: delTaskBtn.getAttribute('data-delete-task'),
      });
    }

    const resolveBtn = e.target.closest('[data-resolve-task]');
    if (resolveBtn) {
      resolveTargetId = resolveBtn.getAttribute('data-resolve-task');
      $('resolve-task-id').textContent = resolveTargetId;
      $('dlg-resolve').showModal();
      return;
    }

    const runTaskBtn = e.target.closest('[data-open-run-task]');
    if (runTaskBtn) return openDirectedRunModal(runTaskBtn.getAttribute('data-open-run-task'));

    const delDecBtn = e.target.closest('[data-del-decision]');
    if (delDecBtn && state?.project) {
      return callTool('app_manage_contract', {
        repoDir: state.project.repoDir,
        action: 'delete_decision',
        decisionId: delDecBtn.getAttribute('data-del-decision'),
      });
    }
  });

  $('form-task').addEventListener('submit', async (e) => {
    if (e.submitter?.value === 'cancel') return;
    e.preventDefault();
    const editId = $('inp-task-edit-id').value.trim();
    const title = $('inp-task-title').value.trim();
    if (!title) return;
    const rawModelSel = $('inp-task-model-select').value;
    const model = rawModelSel === '__custom__' ? $('inp-task-model-custom').value.trim() : rawModelSel;
    const effort = $('inp-task-effort').value;

    const payload = {
      title,
      description: $('inp-task-desc').value.trim(),
      allowed_paths: $('inp-task-paths').value.split(',').map((s) => s.trim()).filter(Boolean),
      verify_cmds: $('inp-task-verify').value.split(';;').map((s) => s.trim()).filter(Boolean),
      deps: $('inp-task-deps').value.split(',').map((s) => s.trim()).filter(Boolean),
      engine_policy: $('inp-task-policy').value,
      model,
      effort,
    };
    $('dlg-task').close('submit');

    if (editId) {
      await callTool('app_manage_task', {
        repoDir: state?.project?.repoDir,
        action: 'update',
        taskId: editId,
        patch: payload,
      });
    } else {
      await callTool('relay_add_task', { repoDir: state?.project?.repoDir, ...payload });
    }
    $('form-task').reset();
  });

  $('form-project').addEventListener('submit', async (e) => {
    if (e.submitter?.value === 'cancel') return;
    e.preventDefault();
    const repoDir = $('inp-proj-dir').value.trim();
    if (!repoDir) return;
    $('dlg-project').close('submit');
    await callTool('app_register_project', {
      repoDir,
      projectName: $('inp-proj-name').value.trim() || undefined,
      initIfMissing: true,
    });
    $('form-project').reset();
  });

  $('form-resolve').addEventListener('submit', async (e) => {
    if (e.submitter?.value === 'cancel') return;
    e.preventDefault();
    if (!resolveTargetId) return;
    const taskId = resolveTargetId;
    $('dlg-resolve').close('submit');
    await callTool('relay_resolve_blocker', {
      repoDir: state?.project?.repoDir,
      taskId,
      resolutionNote: $('inp-resolve-note').value.trim(),
      decisionScope: $('inp-resolve-scope').value.trim() || taskId,
      decisionRule: $('inp-resolve-rule').value.trim() || undefined,
      reopen: $('inp-resolve-reopen').checked,
    });
    $('form-resolve').reset();
  });

  $('form-spec').addEventListener('submit', async (e) => {
    if (e.submitter?.value === 'cancel') return;
    e.preventDefault();
    const specContent = $('inp-spec-content').value;
    $('dlg-spec').close('submit');
    await callTool('app_manage_contract', { repoDir: state?.project?.repoDir, action: 'update_spec', specContent });
  });

  $('form-decision').addEventListener('submit', async (e) => {
    if (e.submitter?.value === 'cancel') return;
    e.preventDefault();
    const rule = $('inp-dec-rule').value.trim();
    if (!rule) return;
    $('dlg-decision').close('submit');
    await callTool('app_manage_contract', {
      repoDir: state?.project?.repoDir,
      action: 'add_decision',
      scope: $('inp-dec-scope').value.trim(),
      rule,
    });
    $('form-decision').reset();
  });

  $('form-run-task').addEventListener('submit', async (e) => {
    if (e.submitter?.value === 'cancel') return;
    e.preventDefault();
    if (!runTargetTaskId) return;
    const taskId = runTargetTaskId;
    const engineOverride = $('inp-run-engine').value || undefined;
    const rawM = $('inp-run-model').value;
    const modelOverride = rawM && rawM !== '__custom__' ? rawM : undefined;
    const effortOverride = $('inp-run-effort').value || undefined;
    $('dlg-run-task').close('submit');
    const res = await callTool(
      'relay_run_tick',
      {
        repoDir: state?.project?.repoDir,
        taskIdOverride: taskId,
        engineOverride,
        modelOverride,
        effortOverride,
        dryRun: false,
      },
      { statusLabel: tr.t('statusRunning') }
    );
    const tick = res?.structuredContent?.lastTick;
    if (tick) {
      showToast(`${taskId} (${tick.selectedEngine || '-'}) ➔ ${tick.status}`, tick.status === 'done' ? 'ok' : 'warn');
    }
  });

  // Modern Web Guidance: light-dismiss fallback for <dialog closedby="any">
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const outside = (e, dialog) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
      let pressedOutside = false;
      dialog.addEventListener('pointerdown', (e) => { pressedOutside = outside(e, dialog); });
      dialog.addEventListener('pointerup', (e) => { if (pressedOutside && outside(e, dialog)) dialog.close(); });
    }
  }
  for (const dialog of document.querySelectorAll('dialog')) {
    dialog.addEventListener('close', () => { dialog.returnValue = ''; });
  }

  setInterval(() => {
    if (state && !busy) {
      renderQuotas();
      renderRoutingBanner();
    }
  }, 30000);
}

/* ---------------- MCP App Lifecycle ---------------- */

app.ontoolinput = () => {};
app.ontoolresult = (result) => {
  if (result?.structuredContent) {
    state = result.structuredContent;
    resolveActiveLocale();
    applyStaticLabels();
    render();
    updateLiveStatusPill(tr.t('statusReady'), 'ok');
    if (state.quotaStale) refreshQuotasInBackground();
  }
};
app.onhostcontextchanged = (ctx) => syncHostContext(ctx);

async function boot() {
  resolveActiveLocale();
  applyStaticLabels();
  setupEvents();

  const urlParams = new URLSearchParams(window.location.search);
  const deepTab = urlParams.get('tab');
  if (['tasks', 'handoffs', 'spec', 'settings', 'manual'].includes(deepTab)) {
    activeTab = deepTab;
  }
  const forcedTheme = urlParams.get('theme');
  if (forcedTheme === 'light' || forcedTheme === 'dark') {
    document.documentElement.setAttribute('data-theme', forcedTheme);
  }

  if (window.__RELAY_PREVIEW_DATA__) {
    state = window.__RELAY_PREVIEW_DATA__;
    resolveActiveLocale();
    applyStaticLabels();
    updateLiveStatusPill(tr.t('statusReady'), 'ok');
    render();
    return;
  }

  try {
    await app.connect();
    connected = true;
    hostCaps = app.getHostCapabilities() || {};
    syncHostContext(app.getHostContext());

    setTimeout(async () => {
      if (!state && connected) {
        const res = await callTool('app_get_state', { fast: true }, { silent: true });
        if (res?.structuredContent) {
          updateLiveStatusPill(tr.t('statusReady'), 'ok');
          if (res.structuredContent.quotaStale) refreshQuotasInBackground();
        }
      }
    }, 150);
  } catch {
    connected = false;
    updateLiveStatusPill(tr.t('statusOffline'), 'warn');
  }
}

boot();
