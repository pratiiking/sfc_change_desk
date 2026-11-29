// ────────────────────────────────────────────────────────────────
//  Approval chain: database-backed helpers used by the Travel, Pre-Spend and
//  Change Request services. The matching rules live in approvalChain.core.js.
// ────────────────────────────────────────────────────────────────
import { Op } from 'sequelize';
import { ROLE } from '../config/constants.js';
import { UserS8 } from '../models/UserS8.js';
import { CostApproverCategory } from '../models/index.js';
import { currentStep, isChainComplete, actorMatchesStep } from './approvalChain.core.js';

export * from './approvalChain.core.js';

const emailsOf = (users) =>
  Array.from(new Set(users.map((u) => (u.email || '').trim().toLowerCase()).filter(Boolean)));

/**
 * Users who may decide a step. A Cost Approver with category assignments only
 * decides those categories; one with none decides every category.
 */
export const getStepApprovers = async (step, category = null) => {
  if (!step) return [];
  const users = await UserS8.findAll({ where: { roleId: step.roleId }, raw: true });
  if (step.roleId !== ROLE.COST_APPROVER || !category) return users;

  const rows = await CostApproverCategory.findAll({
    where: { userId: { [Op.in]: users.map((u) => u.id) } },
    raw: true
  });
  const byUser = new Map();
  rows.forEach((r) => {
    if (!byUser.has(r.userId)) byUser.set(r.userId, []);
    byUser.get(r.userId).push(String(r.category).trim().toLowerCase());
  });
  const wanted = String(category).trim().toLowerCase();
  return users.filter((u) => !byUser.has(u.id) || byUser.get(u.id).includes(wanted));
};

export const getStepApproverEmails = async (step, category = null) =>
  emailsOf(await getStepApprovers(step, category));

/** Emails for the roles notified when a request is fully approved. */
export const getNotifyEmails = async (chain) => {
  const roleIds = (chain?.notify || []).map((n) => n.roleId).filter(Boolean);
  if (roleIds.length === 0) return [];
  return emailsOf(await UserS8.findAll({ where: { roleId: { [Op.in]: roleIds } }, raw: true }));
};

/**
 * Whether `actor` may decide the chain step awaiting a decision. Super Admin
 * may always decide. Everyone else must hold the step's role, and a Cost
 * Approver must be responsible for the request's category.
 */
export const actorCanDecideStep = async (chain, approvedSteps, actor, category = null) => {
  const step = currentStep(chain, approvedSteps);
  if (!step || !actor) return false;
  if (actor.isSuperAdmin) return true;
  if (actor.roleId !== step.roleId) return false;
  if (step.roleId !== ROLE.COST_APPROVER || !category) return true;

  const userId = Number(actor.userKey ?? actor.id);
  if (!Number.isInteger(userId)) return true;
  const rows = await CostApproverCategory.findAll({ where: { userId }, raw: true });
  if (rows.length === 0) return true;
  const wanted = String(category).trim().toLowerCase();
  return rows.some((r) => String(r.category).trim().toLowerCase() === wanted);
};

/** Short label for the step awaiting a decision, e.g. "Cost Approver (step 1 of 2)". */
export const describeCurrentStep = (chain, approvedSteps = 0) => {
  const step = currentStep(chain, approvedSteps);
  if (!step) return null;
  return `${step.roleLabel} (step ${step.step} of ${chain.steps.length})`;
};

export { isChainComplete, currentStep };
