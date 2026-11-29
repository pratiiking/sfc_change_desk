// ────────────────────────────────────────────────────────────────
//  Approval chain: pure logic (no database access).
//
//  Turns a request into a context, matches it against the approval matrix
//  (config/approvalMatrix.js) and returns the ordered approval steps plus the
//  roles to notify. Kept free of DB imports so every matrix row can be unit
//  tested (see tests/approvalChain.test.mjs).
// ────────────────────────────────────────────────────────────────
import { APPROVAL_RULES, APPROVER_ROLE, APPROVER_ROLE_LABEL } from '../config/approvalMatrix.js';

const norm = (v) => String(v ?? '').trim().toLowerCase();
const MS_PER_DAY = 86_400_000;

const startOfDay = (value) => {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
};

/** Whole calendar days from `now` to the travel date (negative if in the past). */
export const daysUntil = (travelDate, now = new Date()) => {
  const target = startOfDay(travelDate);
  const today = startOfDay(now);
  if (target === null || today === null) return null;
  return Math.round((target - today) / MS_PER_DAY);
};

const pick = (data, ...keys) => {
  for (const source of [data, data?.bookingDetails, data?.drafts]) {
    if (!source || typeof source !== 'object') continue;
    for (const key of keys) {
      const v = source[key];
      if (v !== undefined && v !== null && String(v).trim() !== '') return v;
    }
  }
  return '';
};

// ── Travel ────────────────────────────────────────────────────────
export const buildTravelContext = (data = {}, now = new Date()) => {
  const mode = norm(pick(data, 'travelMode', 'category')) || 'flight';
  const departure = pick(data, 'departureDate', 'Date of travel', 'Date of journey', 'Check-in date');
  const days = departure ? daysUntil(departure, now) : null;

  if (mode.startsWith('flight')) {
    const scopeRaw = norm(pick(data, 'flightScope', 'Flight type', 'Flight scope'));
    return {
      category: 'Flight',
      sub: scopeRaw.startsWith('int') ? 'International' : 'Domestic',
      // A missing date is treated as urgent so it cannot slip past the Board rule.
      daysBeforeTravel: days === null ? 0 : days
    };
  }

  if (mode.startsWith('cab')) {
    // Every cab (inter-city, local, airport) follows the cab rules in the matrix.
    const cab = norm(pick(data, 'Cab type', 'cabType', 'travelClass'));
    let sub = 'Hatchback';
    if (cab.includes('premium') || cab.includes('innova')) sub = 'Premium cab';
    else if (cab.includes('suv') || cab.includes('ertiga')) sub = 'Regular SUV';
    else if (cab.includes('sedan') || cab.includes('dzire') || cab.includes('aura')) sub = 'Sedan';
    const passengers = parseInt(pick(data, 'Number of passengers', 'passengers'), 10) || 1;
    return { category: 'Cab', sub, passengers };
  }

  if (mode.startsWith('bus')) return { category: 'Bus', sub: '' };

  if (mode.startsWith('train')) {
    const cls = norm(pick(data, 'travelClass', 'Travel class'));
    const premium = ['2a', '2ac', '1a', '1ac', 'executive'].some((k) => cls === k || cls.includes('executive') || cls.startsWith(k + ' '));
    return { category: 'Train', sub: premium ? '2AC / Executive Chair Car' : 'Standard' };
  }

  if (mode.startsWith('hotel')) return { category: 'Hotel Room', sub: '' };
  return null;
};

// ── Pre-Spend ─────────────────────────────────────────────────────
export const buildPreSpendContext = (data = {}) => {
  const category = String(data.category || '').trim();
  if (!category) return null;
  const subs = Array.isArray(data.subcategories) ? data.subcategories.filter(Boolean) : [];
  return { category, sub: String(data.subcategory || subs[0] || '').trim() };
};

// ── Change Request ────────────────────────────────────────────────
// The catalog's category and sub category names are not the matrix's names, so
// they are translated here. Anything with no matrix equivalent returns null and
// keeps the existing Change Manager workflow.
export const buildChangeRequestContext = ({ category = '', subCategory = '', actionRequired = '', customFieldValues = {} } = {}) => {
  const cat = norm(category);
  const sub = norm(subCategory);
  const action = norm(actionRequired);

  if (cat.includes('it asset')) {
    // The sub category name decides first (matrix names), then the action chosen on the form.
    const text = `${sub} ${action}`;
    if (text.includes('licen')) return { category: 'IT Asset', sub: 'License' };
    if (text.includes('install') || text.includes('upgrade')) return { category: 'IT Asset', sub: 'Software Install' };
    if (text.includes('new procurement') || text.includes('procure')) return { category: 'IT Asset', sub: 'New Procurement' };
    if (text.includes('replace')) return { category: 'IT Asset', sub: 'Replacement for Employee' };
    if (text.includes('repair')) return { category: 'IT Asset', sub: 'Repair' };
    if (text.includes('dispose') || text.includes('scrap')) return { category: 'IT Asset', sub: 'Scrap' };
    return { category: 'IT Asset', sub: 'Other IT Asset' };
  }
  if (cat.includes('office 365') || cat.includes('o365') || cat.includes('m365')) {
    return { category: 'O365', sub: '' };
  }
  if (cat.includes('access')) {
    if (sub.includes('application')) return { category: 'Access & Security', sub: 'Application Access' };
    if (sub.includes('physical')) {
      // The access area dropdown decides; older requests without it fall back to scanning the access fields.
      const area = norm(customFieldValues.accessArea);
      const gateText = area || norm([
        customFieldValues.gate, customFieldValues.requestedAccess,
        customFieldValues.currentAccess, customFieldValues.revokeAccess
      ].join(' '));
      return { category: 'Access & Security', sub: 'Physical Access', gate: gateText.includes('soc') ? 'soc' : 'other' };
    }
    return { category: 'Access & Security', sub: 'Other Access' };
  }
  if (cat.includes('security tool')) {
    return { category: 'Security Tools & Policies', sub: '' };
  }
  if (cat.includes('network') || cat.includes('server')) {
    return { category: 'Network, Server & IT', sub: '' };
  }
  return null;
};

// ── Matching ──────────────────────────────────────────────────────
const toStep = (roleKey, index) => ({
  step: index + 1,
  roleKey,
  roleId: APPROVER_ROLE[roleKey],
  roleLabel: APPROVER_ROLE_LABEL[roleKey] || roleKey
});

const toNotify = (roleKey) => ({
  roleKey,
  roleId: APPROVER_ROLE[roleKey],
  roleLabel: APPROVER_ROLE_LABEL[roleKey] || roleKey
});

/**
 * Finds the matrix rule for a request. The most specific match wins: a rule
 * naming a sub category beats a wildcard, and a rule with a condition beats
 * one without. Returns null when no rule applies.
 */
export const findRule = (moduleName, ctx, rules = APPROVAL_RULES) => {
  if (!ctx || !ctx.category) return null;
  const candidates = rules
    .filter((r) => r.module === moduleName && norm(r.category) === norm(ctx.category))
    .filter((r) => r.sub === '*' || norm(r.sub) === norm(ctx.sub))
    .filter((r) => !r.when || r.when(ctx))
    .map((r) => ({ r, score: (r.sub !== '*' ? 2 : 0) + (r.when ? 1 : 0) }))
    .sort((a, b) => b.score - a.score);
  return candidates.length ? candidates[0].r : null;
};

/**
 * Resolves the approval chain for a request context, or null when the matrix
 * has no rule for it. `steps` are the approvals after the reporting manager;
 * an empty list means the manager's approval completes the request.
 */
export const resolveChain = (moduleName, ctx, rules = APPROVAL_RULES) => {
  const rule = findRule(moduleName, ctx, rules);
  if (!rule) return null;
  return {
    ruleId: rule.id,
    label: rule.label,
    steps: rule.approvers.map(toStep),
    notify: (rule.notify || []).map(toNotify)
  };
};

/** The step awaiting a decision, given how many steps are already approved. */
export const currentStep = (chain, approvedSteps = 0) => {
  if (!chain || !Array.isArray(chain.steps)) return null;
  return chain.steps[approvedSteps] || null;
};

/** True once every step in the chain is approved (or the chain has none). */
export const isChainComplete = (chain, approvedSteps = 0) =>
  !chain || approvedSteps >= (chain.steps?.length || 0);

/** Synchronous role check for the step awaiting a decision (Super Admin always passes). */
export const actorMatchesStep = (chain, approvedSteps, actor) => {
  const step = currentStep(chain, approvedSteps);
  if (!step || !actor) return false;
  return Boolean(actor.isSuperAdmin) || actor.roleId === step.roleId;
};

/**
 * One request can cover several sub categories (for example Sponsorship, Print
 * and Gifts for a single event). Resolves each and merges them: the combined
 * chain contains every role any of them needs, in order of first appearance,
 * and the notify lists are combined.
 */
export const resolveMergedChain = (moduleName, contexts, rules = APPROVAL_RULES) => {
  const chains = (contexts || []).map((c) => resolveChain(moduleName, c, rules)).filter(Boolean);
  if (chains.length === 0) return null;
  if (chains.length === 1) return chains[0];
  const stepKeys = [];
  const notifyKeys = [];
  chains.forEach((c) => {
    c.steps.forEach((st) => { if (!stepKeys.includes(st.roleKey)) stepKeys.push(st.roleKey); });
    c.notify.forEach((n) => { if (!notifyKeys.includes(n.roleKey)) notifyKeys.push(n.roleKey); });
  });
  return {
    ruleId: chains.map((c) => c.ruleId).join('+'),
    label: chains.map((c) => c.label).join(' + '),
    steps: stepKeys.map(toStep),
    notify: notifyKeys.map(toNotify)
  };
};

/** Pre-Spend contexts, one per selected sub category (or one when none is chosen). */
export const buildPreSpendContexts = (data = {}) => {
  const category = String(data.category || '').trim();
  if (!category) return [];
  const subs = [
    ...(Array.isArray(data.subcategories) ? data.subcategories : []),
    ...(data.subcategory ? String(data.subcategory).split(',') : [])
  ].map((x) => String(x).trim()).filter(Boolean);
  const unique = Array.from(new Set(subs));
  return (unique.length ? unique : ['']).map((sub) => ({ category, sub }));
};
