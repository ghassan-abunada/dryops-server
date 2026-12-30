'use strict';
// ── Dory: spend controls (owner decisions 2026-12-01) ────────────────────────
//   • a daily question cap per person, by role
//   • a monthly company budget: alert at 80%, cheap model only at 100%
//   • heavy tasks (document reviews, report builds) for office roles and
//     owners only, with a small daily quota per person
// Pure: the caller passes the counts. Defaults are overridden by the
// dory_settings row (Settings → Dory).

const DEFAULTS = {
  enabled: true,
  // Owner 2026-12-30: "give Dory as many resources and access as safely
  // possible". Every role gets deep analysis (still only over its own
  // datasets and locations); December's 115 questions cost $1.80.
  daily_caps: { technician: 100, technician_2: 100, expansion_manager: 300, executive: 500, owner: 500, admin: 500 },
  monthly_budget_usd: 300,
  alert_pct: 80,
  heavy_daily_quota: 50,
  heavy_roles: ['admin', 'owner', 'executive', 'expansion_manager', 'technician', 'technician_2'],
};

function mergeSettings(row) {
  const s = row && typeof row === 'object' ? row : {};
  const n = (v, d) => (Number.isFinite(Number(v)) && Number(v) >= 0 && v !== null && v !== '' ? Number(v) : d);
  return {
    enabled: s.enabled !== false,
    daily_caps: { ...DEFAULTS.daily_caps, ...(s.daily_caps && typeof s.daily_caps === 'object' ? s.daily_caps : {}) },
    monthly_budget_usd: n(s.monthly_budget_usd, DEFAULTS.monthly_budget_usd),
    alert_pct: n(s.alert_pct, DEFAULTS.alert_pct),
    heavy_daily_quota: n(s.heavy_daily_quota, DEFAULTS.heavy_daily_quota),
    heavy_roles: Array.isArray(s.heavy_roles) && s.heavy_roles.length ? s.heavy_roles.map(String) : DEFAULTS.heavy_roles,
    model_fast: s.model_fast || null,
    model_strong: s.model_strong || null,
  };
}

// usage = { questionsToday, heavyToday, monthSpendUsd }
// → { allowed, reason?, message?, tier: 'normal' | 'cheap_only', remainingToday, alert }
function checkBudget(settings, role, usage, { heavy = false } = {}) {
  const cap = Number(settings.daily_caps[role] ?? settings.daily_caps.technician);
  const used = Number(usage.questionsToday) || 0;
  const spend = Number(usage.monthSpendUsd) || 0;
  const budget = settings.monthly_budget_usd;
  const overBudget = budget > 0 && spend >= budget;
  const base = {
    tier: overBudget ? 'cheap_only' : 'normal',
    remainingToday: Math.max(0, cap - used),
    alert: budget > 0 && spend >= (budget * settings.alert_pct) / 100,
  };
  if (!settings.enabled) return { ...base, allowed: false, reason: 'off', message: 'Dory is switched off right now.' };
  if (used >= cap) return { ...base, allowed: false, reason: 'daily_cap', message: `You've reached today's limit of ${cap} questions. It resets at midnight.` };
  if (heavy) {
    if (!settings.heavy_roles.includes(role)) return { ...base, allowed: false, reason: 'heavy_role', message: 'Document reviews and report builds are available to office roles and owners.' };
    if ((Number(usage.heavyToday) || 0) >= settings.heavy_daily_quota) return { ...base, allowed: false, reason: 'heavy_quota', message: `You've used today's ${settings.heavy_daily_quota} document reviews. They reset at midnight.` };
    if (overBudget) return { ...base, allowed: false, reason: 'budget', message: 'Document reviews are paused until next month: the company budget for Dory has been reached.' };
  }
  return { ...base, allowed: true };
}

module.exports = { DEFAULTS, mergeSettings, checkBudget };
