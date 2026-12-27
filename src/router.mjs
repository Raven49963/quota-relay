/**
 * Quota-aware, vendor-diverse engine router.
 * Supports:
 *   - High-watermark gating (5h & weekly)
 *   - Earliest-Reset-First (prioritize draining quota buckets that reset soonest)
 *   - Role-affinity & explicit engine_policy
 *   - Cross-vendor Review (review_of_engine -> prefer another vendor)
 *   - Cross-engine Debug Failover (last_failed_engine -> prefer another engine)
 */

import { DEFAULT_POLICY, inferEngineForModel } from './schema.mjs';
import { ENGINE_DEFS } from './engines.mjs';

function parseResetMs(iso) {
  if (!iso) return Number.POSITIVE_INFINITY;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : Number.POSITIVE_INFINITY;
}

export function selectEngineForTask({
  task,
  policy = {},
  quotas = {},
  engineOverride = null,
}) {
  const cfg = { ...DEFAULT_POLICY, ...policy };
  const now = Date.now();
  const isReview = task?.role === 'review';
  const min5h = isReview ? cfg.min_review_five_hour_pct : cfg.min_five_hour_pct;
  const minWeekly = cfg.min_weekly_pct;
  const disabledSet = new Set(cfg.disabled_engines || []);
  const order = cfg.engine_order || DEFAULT_POLICY.engine_order;

  const taskPolicy = engineOverride ? `only:${engineOverride}` : task?.engine_policy || 'any';
  const modelOwner = !engineOverride && task?.model ? inferEngineForModel(task.model) : null;
  const effectivePolicy =
    taskPolicy === 'any' && modelOwner ? `only:${modelOwner}` : taskPolicy;
  const onlyMatch = /^only:(.+)$/.exec(effectivePolicy);
  const firstMatch = /^(.+)_first$/.exec(effectivePolicy);

  const evaluations = [];

  for (const engineId of Object.keys(ENGINE_DEFS)) {
    const q = quotas[engineId];
    const def = ENGINE_DEFS[engineId];
    const has5hCap =
      q?.hasFiveHourCap !== undefined
        ? Boolean(q.hasFiveHourCap)
        : typeof q?.fiveHourRemainingPct === 'number';
    const quotaModel =
      q?.quotaModel ||
      (q?.probeMode === 'passive' ? 'passive' : has5hCap ? 'dual_window' : 'weekly_only');

    const entry = {
      engineId,
      label: def.label,
      vendor: def.vendor,
      probeMode: q?.probeMode || def.probeMode,
      quotaModel,
      hasFiveHourCap: has5hCap,
      eligible: false,
      skipReason: null,
      fiveHourRemainingPct: q?.fiveHourRemainingPct ?? null,
      fiveHourResetAt: q?.fiveHourResetAt ?? null,
      weeklyRemainingPct: q?.weeklyRemainingPct ?? null,
      weeklyResetAt: q?.weeklyResetAt ?? null,
      score: 0,
    };

    if (onlyMatch && engineId !== onlyMatch[1]) {
      entry.skipReason = `restricted to ${onlyMatch[1]}`;
      evaluations.push(entry);
      continue;
    }

    if (disabledSet.has(engineId) && !engineOverride) {
      entry.skipReason = 'disabled by policy';
      evaluations.push(entry);
      continue;
    }

    if (!q || !q.installed || q.status === 'not_installed') {
      entry.skipReason = 'not installed';
      evaluations.push(entry);
      continue;
    }

    if (q.status !== 'ok') {
      entry.skipReason = q.error || `probe ${q.status}`;
      evaluations.push(entry);
      continue;
    }

    if (q.cooldownUntil && Date.parse(q.cooldownUntil) > now) {
      entry.skipReason = `cooldown until ${q.cooldownUntil}`;
      evaluations.push(entry);
      continue;
    }

    if (q.probeMode === 'active') {
      // Only enforce 5-hour floor on plans that actually have a 5-hour bucket!
      if ((has5hCap && !Number.isFinite(q.fiveHourRemainingPct)) ||
          (!has5hCap && !Number.isFinite(q.weeklyRemainingPct) && quotaModel !== 'shared_or_payg')) {
        entry.skipReason = 'missing quota data';
        evaluations.push(entry);
        continue;
      }
      if (
        has5hCap &&
        typeof q.fiveHourRemainingPct === 'number' &&
        q.fiveHourRemainingPct < min5h
      ) {
        entry.skipReason = `5h quota ${q.fiveHourRemainingPct}% < ${min5h}% threshold`;
        evaluations.push(entry);
        continue;
      }
      if (typeof q.weeklyRemainingPct === 'number' && q.weeklyRemainingPct < minWeekly) {
        entry.skipReason = `weekly quota ${q.weeklyRemainingPct}% < ${minWeekly}% threshold`;
        evaluations.push(entry);
        continue;
      }
    }

    entry.eligible = true;
    evaluations.push(entry);
  }

  const eligible = evaluations.filter((e) => e.eligible);
  if (eligible.length === 0) {
    const summary = evaluations
      .map((e) => `${e.engineId}: ${e.skipReason}`)
      .join('; ');
    return {
      selected: null,
      candidates: evaluations,
      reason: `No eligible engine available (${summary})`,
    };
  }

  const reviewOfVendor = task?.review_of_engine
    ? ENGINE_DEFS[task.review_of_engine]?.vendor || null
    : null;
  const lastFailedEngine = task?.last_failed_engine || null;

  eligible.sort((a, b) => {
    // 1. Explicit `<engine>_first` task affinity
    if (firstMatch) {
      const pref = firstMatch[1];
      if (a.engineId === pref && b.engineId !== pref) return -1;
      if (b.engineId === pref && a.engineId !== pref) return 1;
    }

    // 2. Heterogeneous Cross-Review: strictly prefer a DIFFERENT vendor from the implementer
    if (isReview && reviewOfVendor) {
      const aDiff = a.vendor !== reviewOfVendor ? 1 : 0;
      const bDiff = b.vendor !== reviewOfVendor ? 1 : 0;
      if (aDiff !== bDiff) return bDiff - aDiff;
    }

    // 3. Cross-engine Debug Failover: penalize the engine that just failed this task
    if (lastFailedEngine) {
      const aPen = a.engineId === lastFailedEngine ? 1 : 0;
      const bPen = b.engineId === lastFailedEngine ? 1 : 0;
      if (aPen !== bPen) return aPen - bPen;
    }

    // 4. Prefer active-subscription pools over passive fallback (e.g. OpenCode) unless fixed_order
    if (cfg.scheduling_strategy !== 'fixed_order') {
      const aActive = a.probeMode === 'active' ? 1 : 0;
      const bActive = b.probeMode === 'active' ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
    }

    // 5. Primary quota scheduling strategy
    if (cfg.scheduling_strategy === 'earliest_reset_first') {
      const aReset = parseResetMs(a.fiveHourResetAt || a.weeklyResetAt);
      const bReset = parseResetMs(b.fiveHourResetAt || b.weeklyResetAt);
      if (aReset !== bReset) return aReset - bReset;
      const aPct = a.fiveHourRemainingPct ?? a.weeklyRemainingPct ?? -1;
      const bPct = b.fiveHourRemainingPct ?? b.weeklyRemainingPct ?? -1;
      if (aPct !== bPct) return bPct - aPct;
    } else if (cfg.scheduling_strategy === 'highest_quota_first') {
      const aPct = a.fiveHourRemainingPct ?? a.weeklyRemainingPct ?? -1;
      const bPct = b.fiveHourRemainingPct ?? b.weeklyRemainingPct ?? -1;
      if (aPct !== bPct) return bPct - aPct;
    }

    // 6. Tie-breaker: configured engine_order
    const aIdx = order.indexOf(a.engineId);
    const bIdx = order.indexOf(b.engineId);
    return (aIdx === -1 ? 999 : aIdx) - (bIdx === -1 ? 999 : bIdx);
  });

  const winner = eligible[0];
  let reason = `Selected ${winner.engineId} (${cfg.scheduling_strategy})`;
  if (isReview && reviewOfVendor && winner.vendor !== reviewOfVendor) {
    reason += `, heterogeneous review vs ${task.review_of_engine}`;
  } else if (lastFailedEngine && winner.engineId !== lastFailedEngine) {
    reason += `, cross-engine debug failover from ${lastFailedEngine}`;
  } else if (!winner.hasFiveHourCap && winner.probeMode === 'active') {
    reason +=
      typeof winner.weeklyRemainingPct === 'number'
        ? `, no 5h window reported (weekly=${winner.weeklyRemainingPct}%)`
        : `, no 5h window reported (${winner.quotaModel})`;
  } else if (winner.fiveHourResetAt) {
    reason += `, 5h=${winner.fiveHourRemainingPct}% resets=${winner.fiveHourResetAt}`;
  }

  return {
    selected: winner,
    candidates: evaluations,
    reason,
  };
}
