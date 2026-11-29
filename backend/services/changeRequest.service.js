import { Op, fn, col } from 'sequelize';
import { getNextRequestCode } from '../config/database.js';
import {
  sequelize,
  CatalogCategory,
  CatalogSubcategory,
  CatalogSubcategoryField,
  ChangeRequest,
  ChangeRequestApproval,
  ChangeManagerCategory,
  ChangeImplementerCategory,
  APPROVAL_DECISION_ID
} from '../models/index.js';
import { Employee } from '../models/Employee.js';
import { UserS8 } from '../models/UserS8.js';
import { IdentityResolver } from './identityResolver.service.js';
import { checkUserInUserTable } from './auth.service.js';
import { isRestrictedAction, ROLE } from '../config/constants.js';
import { APPROVAL_STAGE, isManagerReviewStage, isStage2ReviewStage, initialApprovalState } from '../config/approvalWorkflow.js';
import { addAuditLog } from './auditLog.service.js';
import { buildDateFilterClause } from '../utils/dateFilterUtils.js';
import { getApproverEmails, getImplementerEmails } from './userManagement.service.js';
import {
  sendChangeRequestCreatedEmail,
  sendChangeRequestApprovedEmail,
  sendChangeRequestImplementedEmail,
  sendChangeRequestRejectedEmail,
  sendManagerRejectionEmail
} from './mail.service.js';
import { enqueueNotification } from './notificationQueue.service.js';
import { APPROVER_ROLE } from '../config/approvalMatrix.js';
import {
  buildChangeRequestContext, resolveChain, currentStep, isChainComplete, actorMatchesStep,
  getStepApproverEmails, getNotifyEmails, actorCanDecideStep
} from './approvalChain.service.js';
import {
  serializeChangeRequest,
  serializeWorklistEntry
} from '../utils/serializers.js';

// Includes reused across change-request queries. employeeRecord/managerRecord
// back the model's virtual employeeName/employeeEmail/managerName/managerEmail
// getters -- any fetch that needs those must include these two.
const CR_INCLUDE = [
  { model: ChangeRequestApproval, as: 'approvals' },
  { model: Employee, as: 'employeeRecord' },
  { model: Employee, as: 'managerRecord' }
];

// Reverse lookup: decisionId -> its display code, for places that want the
// 'Pending'/'Approved'/'Rejected' string without joining ApprovalDecision.
const DECISION_CODE_BY_ID = {
  [APPROVAL_DECISION_ID.APPROVED]: 'Approved',
  [APPROVAL_DECISION_ID.REJECTED]: 'Rejected',
  [APPROVAL_DECISION_ID.PENDING]: 'Pending'
};

// The single place that answers "which employees.emp_id is this email?" --
// used everywhere we need to know who the currently acting person is in
// employee-directory terms (ownership, ticket authorship), since there is no
// stored requesterId/login-identity column on change_requests anymore.
const resolveEmployeeIdByEmail = async (email) => {
  const trimmed = (email || '').trim().toLowerCase();
  if (!trimmed) return null;
  const emp = await Employee.findOne({
    where: sequelize.where(sequelize.fn('LOWER', sequelize.col('email')), trimmed),
    attributes: ['empId']
  });
  return emp?.empId || null;
};

export const getChangeRequestsService = async () => {
  const rows = await ChangeRequest.findAll({
    include: CR_INCLUDE,
    order: [['id', 'DESC'], ['submittedAt', 'DESC'], ['createdAt', 'DESC']]
  });
  return rows.map(serializeChangeRequest);
};

export const getFilteredChangeRequests = async ({
  userId = null,
  currentUser = null,
  isWorklist = false,
  actingUserId = null,
  status = null,
  dateFilter = null,
  startDate = null,
  endDate = null,
  searchQuery = null,
  organizationScope = false,
  page = 1,
  limit = 10
}) => {
  const p = Math.max(1, parseInt(page, 10) || 1);
  const l = Math.max(1, Math.min(100, parseInt(limit, 10) || 10));
  const offset = (p - 1) * l;

  const andClauses = [];

  if (userId && !isWorklist && !organizationScope) {
    const myEmployeeId = await resolveEmployeeIdByEmail(currentUser?.email);
    // No resolvable employee record for this login -> they own nothing, show
    // nothing (never fall through to showing everyone's requests).
    andClauses.push({ employeeId: myEmployeeId || '__no_match__' });
  }

  if (isWorklist) {
    andClauses.push({ status: { [Op.ne]: 'Draft' } });
    if (actingUserId) {
      const identityRes = await IdentityResolver.resolveByKey(actingUserId);
      const identity = identityRes.status === 'SUCCESS' ? identityRes.identity : null;
      const rolesList = identity?.rolesList || (identity?.roleId ? [identity.roleId] : []);
      const isSuperOrAdmin = Array.isArray(identity?.permissions) && identity.permissions.includes('changeRequest.decide');
      const isChangeManager = rolesList.includes(ROLE.CHANGE_MANAGER) || Boolean(identity?.isChangeManager) || (identity?.cmCategories && identity.cmCategories.length > 0);
      const isChangeImplementer = rolesList.includes(ROLE.CHANGE_IMPLEMENTER) || Boolean(identity?.isChangeImplementer) || (identity?.ciCategories && identity.ciCategories.length > 0);

      // Rule: In My Worklist, users with assigned categories see requests belonging to their categories
      // Super Admin and Change Admin have organization-wide visibility across all categories
      // Approval-matrix roles (IT Admin, Cost Approver, ...) see the requests whose chain names their role.
      const matrixRoleId = Object.values(APPROVER_ROLE).includes(identity?.roleId) ? identity.roleId : null;
      const matrixClause = matrixRoleId && /^[0-9a-f-]{36}$/i.test(matrixRoleId)
        ? sequelize.literal(`"ChangeRequest"."approval_chain"::text LIKE '%${matrixRoleId}%'`)
        : null;

      if (!organizationScope && !isSuperOrAdmin) {
        // category_role_assignments.user_id is a real INTEGER FK to
        // hot_desk_users.id -- any non-numeric candidate here (email,
        // "EMP-"/"S8-" prefixed strings, etc.) makes Postgres reject the
        // whole IN-list with "invalid input syntax for type integer"
        // instead of just not matching, so only numeric candidates may be
        // included.
        const userAliases = Array.from(new Set([
          actingUserId,
          ...(identity?.userKey ? [identity.userKey] : []),
          ...(identity?.id ? [String(identity.id)] : []),
          ...(Array.isArray(identity?.aliases) ? identity.aliases : []),
          ...(typeof actingUserId === 'string' && actingUserId.includes('-') ? [actingUserId.split('-')[1]] : [])
        ])).filter((v) => /^\d+$/.test(String(v)));

        const [cmAssignments, ciAssignments] = await Promise.all([
          ChangeManagerCategory.findAll({
            where: { userId: { [Op.in]: userAliases } },
            raw: true
          }),
          ChangeImplementerCategory.findAll({
            where: { userId: { [Op.in]: userAliases } },
            raw: true
          })
        ]);

        const cmCatIds = cmAssignments.map(a => a.categoryId);
        const ciCatIds = ciAssignments.map(a => a.categoryId);
        const assignedCategoryIds = Array.from(new Set([...cmCatIds, ...ciCatIds])).filter(Boolean);

        if (assignedCategoryIds.length > 0) {
          const assignedCategories = await CatalogCategory.findAll({
            where: {
              [Op.or]: [
                { id: { [Op.in]: assignedCategoryIds } },
                { name: { [Op.in]: assignedCategoryIds } }
              ]
            },
            raw: true
          });

          const categoryConditions = [];
          for (const c of assignedCategories) {
            categoryConditions.push({ category: c.name });
            categoryConditions.push({ category: { [Op.iLike]: `%${c.name}%` } });
            categoryConditions.push({ category: c.id });
          }
          for (const idOrName of assignedCategoryIds) {
            categoryConditions.push({ category: idOrName });
            categoryConditions.push({ category: { [Op.iLike]: `%${idOrName}%` } });
          }

          if (categoryConditions.length > 0) {
            andClauses.push({ [Op.or]: matrixClause ? [...categoryConditions, matrixClause] : categoryConditions });
          } else {
            andClauses.push(matrixClause || { id: 'NONE' });
          }
        } else {
          andClauses.push(matrixClause || { id: 'NONE' });
        }
      }
    }
  }

  if (dateFilter && dateFilter !== 'overall') {
    const dateClause = buildDateFilterClause(dateFilter, startDate, endDate);
    if (dateClause) andClauses.push(dateClause);
  }

  if (searchQuery && String(searchQuery).trim()) {
    const query = String(searchQuery).trim();
    andClauses.push({
      [Op.or]: [
        { id: { [Op.iLike]: `%${query}%` } },
        { title: { [Op.iLike]: `%${query}%` } },
        { category: { [Op.iLike]: `%${query}%` } },
        { subCategory: { [Op.iLike]: `%${query}%` } }
      ]
    });
  }

  const baseWhere = andClauses.length > 0 ? { [Op.and]: andClauses } : {};

  // Compute status counts
  const statusCounts = {
    All: 0,
    Pending: 0,
    Approved: 0,
    InProcess: 0,
    Implemented: 0,
    'In progress': 0,
    Rejected: 0,
    Draft: 0
  };

  const countRows = await ChangeRequest.findAll({
    where: baseWhere,
    attributes: ['status', [fn('COUNT', col('id')), 'count']],
    group: ['status'],
    raw: true
  });

  for (const row of countRows) {
    const st = (row.status || '').toLowerCase();
    const count = Number(row.count) || 0;

    statusCounts.All += count;

    if (st === 'pending' || st === 'submitted') statusCounts.Pending += count;
    else if (st === 'approved') {
      statusCounts.Approved += count;
      statusCounts.InProcess += count;
    }
    else if (st === 'implemented') {
      statusCounts.Implemented += count;
    }
    else if (st === 'in progress' || st === 'scheduled') {
      statusCounts['In progress'] += count;
      statusCounts.Implemented += count;
    }
    else if (st === 'rejected') statusCounts.Rejected += count;
    else if (st === 'draft') statusCounts.Draft += count;
  }

  let queryWhere = baseWhere;
  if (status && status.toLowerCase() !== 'all') {
    const stLower = status.toLowerCase();
    let statusClause;
    if (stLower === 'pending') {
      statusClause = { status: { [Op.iLike]: '%pending%' } };
    } else if (stLower === 'approved' || stLower === 'in process' || stLower === 'inprocess') {
      statusClause = { status: 'Approved' };
    } else if (stLower === 'in progress' || stLower === 'implemented') {
      statusClause = { status: { [Op.or]: ['In progress', 'Scheduled', 'Implemented'] } };
    } else if (stLower === 'rejected') {
      statusClause = { status: 'Rejected' };
    } else if (stLower === 'draft') {
      statusClause = { status: { [Op.iLike]: '%draft%' } };
    }

    if (statusClause) {
      queryWhere = andClauses.length > 0
        ? { [Op.and]: [...andClauses, statusClause] }
        : statusClause;
    }
  }

  const { count: total, rows } = await ChangeRequest.findAndCountAll({
    where: queryWhere,
    include: CR_INCLUDE,
    order: [['submittedAt', 'DESC'], ['createdAt', 'DESC'], ['id', 'DESC']],
    distinct: true,
    limit: l,
    offset
  });

  let userApprovalMap = new Map();
  let decidedByMap = new Map();
  let isSuperOrAdmin = true;
  let isChangeManager = false;
  let isChangeImplementer = false;
  let assignedCategoryIds = new Set();
  let actingUserEmail = '';
  let categoryNameToIdMap = new Map();
  let actingUserKeys = new Set();
  let identityRes = null;

  const pageRequestIds = rows.map((row) => row.id);
  const allDecidedApprovals = await ChangeRequestApproval.findAll({
    where: { changeRequestId: { [Op.in]: pageRequestIds }, decisionId: { [Op.ne]: APPROVAL_DECISION_ID.PENDING } }
  });
  // approverId is an employees.emp_id now, not a hot_desk_users userKey --
  // look these up directly rather than through IdentityResolver.resolveByKey,
  // which resolves login identities, not business-id lookups.
  const uniqueApproverIds = [...new Set(allDecidedApprovals.map((a) => a.approverId).filter(Boolean))];
  const approverEmployees = uniqueApproverIds.length > 0
    ? await Employee.findAll({ where: { empId: { [Op.in]: uniqueApproverIds } }, attributes: ['empId', 'name', 'email'], raw: true })
    : [];
  const approverIdentities = new Map(approverEmployees.map((emp) => [
    emp.empId,
    { displayName: emp.name, name: emp.name, email: emp.email }
  ]));

  let deciderInfoMap = new Map();
  for (const approval of allDecidedApprovals) {
    const iden = approverIdentities.get(approval.approverId);
    if (iden) {
      deciderInfoMap.set(approval.changeRequestId, {
        name: iden.displayName || iden.name,
        email: iden.email || null
      });
      decidedByMap.set(approval.changeRequestId, iden.displayName || iden.name);
    }
  }

  let cmCatIds = new Set();
  let ciCatIds = new Set();

  if (isWorklist && actingUserId) {
    actingUserKeys = new Set([actingUserId]);
    identityRes = await IdentityResolver.resolveByKey(actingUserId);

    // approverId is an employees.emp_id now -- look up "my own decision" by
    // that, not by the raw login key.
    const actingEmpId = identityRes.status === 'SUCCESS' ? identityRes.identity?.employeeBusinessId : null;
    const userApprovals = actingEmpId
      ? await ChangeRequestApproval.findAll({
          where: { approverId: actingEmpId, changeRequestId: { [Op.in]: pageRequestIds } }
        })
      : [];
    userApprovalMap = new Map(userApprovals.map((a) => [a.changeRequestId, DECISION_CODE_BY_ID[a.decisionId] || 'Pending']));

    if (identityRes.status === 'SUCCESS' && identityRes.identity) {
      const iden = identityRes.identity;
      if (iden.userKey) actingUserKeys.add(iden.userKey);
      if (iden.id) actingUserKeys.add(String(iden.id));
      if (iden.sourceId) actingUserKeys.add(String(iden.sourceId));
      if (iden.employeeBusinessId) actingUserKeys.add(iden.employeeBusinessId);
      if (Array.isArray(iden.aliases)) iden.aliases.forEach(a => actingUserKeys.add(a));
    }

    const roleId = identityRes.status === 'SUCCESS' ? identityRes.identity.roleId : null;
    const roleName = String(identityRes.identity?.role || '').toLowerCase();
    const identityPermissions = Array.isArray(identityRes.identity?.permissions) ? identityRes.identity.permissions : [];
    isSuperOrAdmin = identityPermissions.includes('changeRequest.decide');
    isChangeManager = roleId === ROLE.CHANGE_MANAGER || roleName.includes('manager') || (identityRes.identity?.cmCategories && identityRes.identity.cmCategories.length > 0);
    isChangeImplementer = roleId === ROLE.CHANGE_IMPLEMENTER || roleName.includes('implementer') || (identityRes.identity?.ciCategories && identityRes.identity.ciCategories.length > 0);

    const identity = identityRes.status === 'SUCCESS' ? identityRes.identity : null;
    cmCatIds = new Set(identity?.cmCategories ?? []);
    ciCatIds = new Set(identity?.ciCategories ?? []);
    assignedCategoryIds = new Set([...(identity?.cmCategories ?? []), ...(identity?.ciCategories ?? [])]);
    actingUserEmail = ((identityRes.status === 'SUCCESS' ? identityRes.identity?.email : '') || '').toLowerCase().trim();

    const allCategories = await CatalogCategory.findAll({ attributes: ['id', 'name'] });
    for (const c of allCategories) {
      categoryNameToIdMap.set(c.id, c.id);
      if (c.name) categoryNameToIdMap.set(c.name.toLowerCase().trim(), c.id);
    }
  }

  const data = rows.map((cr) => {
    const deciderInfo = deciderInfoMap.get(cr.id) || {};
    const crPlain = typeof cr.get === 'function' ? cr.get({ plain: true }) : { ...cr };
    const persisted = crPlain.customFieldValues && typeof crPlain.customFieldValues === 'object' ? crPlain.customFieldValues : {};
    const enrichedCr = {
      ...crPlain,
      approvedComment: persisted.approvedComment || crPlain.approvedComment,
      approvedBy: persisted.approvedBy || deciderInfo.name || crPlain.approvedBy,
      approvedByEmail: deciderInfo.email || crPlain.approvedByEmail || null,
      decidedBy: persisted.approvedBy || persisted.rejectedBy || deciderInfo.name || crPlain.decidedBy,
      decidedByEmail: deciderInfo.email || crPlain.decidedByEmail || null,
      rejectedComment: persisted.rejectedComment || crPlain.rejectedComment,
      rejectionReason: persisted.rejectionReason || persisted.rejectedComment || crPlain.rejectionReason,
      implementedComment: persisted.implementedComment || crPlain.implementedComment,
      implementedBy: persisted.implementedBy || crPlain.implementedBy || null,
      implementedByEmail: persisted.implementedByEmail || crPlain.implementedByEmail || null
    };
    const serialized = isWorklist ? serializeWorklistEntry(enrichedCr) : serializeChangeRequest(enrichedCr);

    if (isWorklist) {
      const myDecision = userApprovalMap.get(cr.id) || 'Pending';

      const resolvedCategoryId = cr.categoryId || categoryNameToIdMap.get((cr.category || '').toLowerCase().trim());
      const isCmCategoryAssigned = isSuperOrAdmin || (resolvedCategoryId ? cmCatIds.has(resolvedCategoryId) : false);
      const isCiCategoryAssigned = isSuperOrAdmin || (resolvedCategoryId ? ciCatIds.has(resolvedCategoryId) : false);

      const isSelfRequest = actingUserId ? (
        cr.employeeId && (typeof actingUserKeys !== 'undefined' && actingUserKeys.has(cr.employeeId))
      ) : false;

      const isStage1 = isManagerReviewStage(cr.approvalStage);
      const isStage2 = isStage2ReviewStage(cr.approvalStage, cr.status, 'Pending');

      const crManagerEmail = (cr.managerEmail || '').toLowerCase().trim();
      const isAssignedReportingManager = Boolean(actingUserEmail && crManagerEmail && actingUserEmail === crManagerEmail);

      // Requests with an approval-matrix chain: the role of the step awaiting a decision acts.
      const isChainStage2 = Boolean(cr.approvalChain) && !isStage1 && cr.status === 'Pending';
      const canAct = !isSelfRequest && (
        isChainStage2
          ? actorMatchesStep(cr.approvalChain, cr.approvalStep, identityRes?.identity)
          : isSuperOrAdmin
          ? (cr.status === 'Pending' || cr.status === 'Approved')
          : isStage1
            ? (isAssignedReportingManager && cr.status === 'Pending')
            : isStage2
              ? (isChangeManager && isCmCategoryAssigned && cr.status === 'Pending' && myDecision === 'Pending')
              : (isChangeImplementer && isCiCategoryAssigned && cr.status === 'Approved')
      );

      const decidedBy = persisted.approvedBy || persisted.rejectedBy || deciderInfo.name || decidedByMap.get(cr.id) || serialized.decidedBy || '—';
      const decidedByEmail = deciderInfo.email || serialized.approvedByEmail || serialized.decidedByEmail || null;
      return {
        ...serialized,
        approvedComment: persisted.approvedComment || serialized.approvedComment,
        approvedBy: persisted.approvedBy || deciderInfo.name || serialized.approvedBy,
        approvedByEmail: deciderInfo.email || serialized.approvedByEmail || null,
        rejectedComment: persisted.rejectedComment || serialized.rejectedComment,
        implementedComment: persisted.implementedComment || serialized.implementedComment,
        status: cr.status,
        approvalChain: cr.approvalChain || null,
        approvalStep: cr.approvalStep || 0,
        currentApprover: cr.approvalChain && !isStage1 && cr.status === 'Pending' ? (currentStep(cr.approvalChain, cr.approvalStep)?.roleLabel || null) : null,
        myDecision,
        decidedBy,
        decidedByEmail,
        canAct
      };
    }

    return {
      ...serialized,
      approvedComment: persisted.approvedComment || serialized.approvedComment,
      approvedBy: persisted.approvedBy || deciderInfo.name || serialized.approvedBy,
      approvedByEmail: deciderInfo.email || serialized.approvedByEmail || null,
      decidedBy: persisted.approvedBy || persisted.rejectedBy || deciderInfo.name || serialized.decidedBy,
      decidedByEmail: deciderInfo.email || serialized.decidedByEmail || null,
      rejectedComment: persisted.rejectedComment || serialized.rejectedComment,
      implementedComment: persisted.implementedComment || serialized.implementedComment
    };
  });

  const inProcessCount = statusCounts.InProcess || statusCounts.Approved || 0;

  const metrics = {
    pending: statusCounts.Pending || 0,
    approved: statusCounts.Approved || 0,
    inProcess: inProcessCount,
    rejected: statusCounts.Rejected || 0,
    implemented: statusCounts.Implemented || statusCounts['In progress'] || statusCounts['In Progress'] || 0
  };

  let actionableCount = 0;
  if (isWorklist && actingUserId) {
    const allWorklistRows = await ChangeRequest.findAll({
      where: baseWhere,
      attributes: ['id', 'status', 'approvalStage', 'approvalChain', 'approvalStep', 'category', 'employeeId', 'managerId'],
      raw: true
    });

    const uniqueManagerIds = [...new Set(allWorklistRows.map(r => r.managerId).filter(Boolean))];
    const managerRecords = uniqueManagerIds.length > 0
      ? await Employee.findAll({ where: { empId: { [Op.in]: uniqueManagerIds } }, attributes: ['empId', 'email'], raw: true })
      : [];
    const managerEmailByManagerId = new Map(managerRecords.map(m => [m.empId, m.email]));

    const allRowIds = allWorklistRows.map(r => r.id);
    const actingEmpId = identityRes?.status === 'SUCCESS' ? identityRes.identity?.employeeBusinessId : null;
    const userAllApprovals = actingEmpId
      ? await ChangeRequestApproval.findAll({
          where: { approverId: actingEmpId, changeRequestId: { [Op.in]: allRowIds } },
          raw: true
        })
      : [];
    const allUserApprovalMap = new Map(userAllApprovals.map(a => [a.changeRequestId, DECISION_CODE_BY_ID[a.decisionId] || 'Pending']));

    for (const cr of allWorklistRows) {
      const myDecision = allUserApprovalMap.get(cr.id) || 'Pending';
      const resolvedCategoryId = cr.categoryId || categoryNameToIdMap.get((cr.category || '').toLowerCase().trim());
      const isCmCategoryAssigned = isSuperOrAdmin || (resolvedCategoryId ? cmCatIds.has(resolvedCategoryId) : false);
      const isCiCategoryAssigned = isSuperOrAdmin || (resolvedCategoryId ? ciCatIds.has(resolvedCategoryId) : false);

      const isSelfRequest = actingUserId ? (
        cr.employeeId && (typeof actingUserKeys !== 'undefined' && actingUserKeys.has(cr.employeeId))
      ) : false;

      const isStage1 = isManagerReviewStage(cr.approvalStage);
      const isStage2 = isStage2ReviewStage(cr.approvalStage, cr.status, 'Pending');
      const crManagerEmail = (managerEmailByManagerId.get(cr.managerId) || '').toLowerCase().trim();
      const isAssignedReportingManager = Boolean(actingUserEmail && crManagerEmail && actingUserEmail === crManagerEmail);

      const isChainStage2 = Boolean(cr.approvalChain) && !isStage1 && cr.status === 'Pending';
      const canAct = !isSelfRequest && (
        isChainStage2
          ? actorMatchesStep(cr.approvalChain, cr.approvalStep, identityRes?.identity)
          : isSuperOrAdmin
          ? (cr.status === 'Pending' || cr.status === 'Approved')
          : isStage1
            ? (isAssignedReportingManager && cr.status === 'Pending')
            : isStage2
              ? (isChangeManager && isCmCategoryAssigned && cr.status === 'Pending' && myDecision === 'Pending')
              : (isChangeImplementer && isCiCategoryAssigned && cr.status === 'Approved')
      );

      if (canAct) actionableCount++;
    }
  }

  return {
    data,
    total,
    page: p,
    limit: l,
    totalPages: Math.max(1, Math.ceil(total / l)),
    statusCounts,
    metrics,
    actionableCount
  };
};

export const filterChangeRequestsByCategoryService = async (category, requesterId, page = 1, limit = 10, status = null) => {
  return getFilteredChangeRequests({
    userId: requesterId,
    status: status || (category !== 'all' ? category : null),
    page,
    limit
  });
};

const nextChangeRequestId = async (tx) => {
  return await getNextRequestCode('CR', tx);
};

// Resolves hot_desk_users rows to their employees.emp_id -- voters are
// recorded on ChangeRequestApproval by emp_id now, not by hot_desk_users.id,
// so this needs each voter's email to find their permanent employee record.
const resolveEmpIdsForUsers = async (userRows, tx) => {
  const emails = userRows.map((u) => (u.email || '').trim().toLowerCase()).filter(Boolean);
  if (emails.length === 0) return [];
  const { Employee } = await import('../models/Employee.js');
  const employees = await Employee.findAll({
    where: sequelize.where(sequelize.fn('LOWER', sequelize.col('email')), { [Op.in]: emails }),
    attributes: ['empId', 'email'],
    transaction: tx
  });
  return employees.map((e) => e.empId).filter(Boolean);
};

export async function getVotersForCategory(categoryId, tx) {
  const adminUsers = await UserS8.findAll({
    where: { roleId: { [Op.in]: [ROLE.SUPER_ADMIN, ROLE.ADMIN_LEGACY, ROLE.CHANGE_ADMIN] } },
    attributes: ['id', 'email'],
    transaction: tx
  });
  const adminKeys = await resolveEmpIdsForUsers(adminUsers, tx);

  let cmKeys = [];
  if (categoryId) {
    const cmAssignments = await ChangeManagerCategory.findAll({
      where: { categoryId },
      transaction: tx
    });
    const cmUserIds = cmAssignments.map((a) => a.userId);
    if (cmUserIds.length > 0) {
      const cmUsers = await UserS8.findAll({
        where: {
          id: { [Op.in]: cmUserIds },
          roleId: ROLE.CHANGE_MANAGER
        },
        attributes: ['id', 'email'],
        transaction: tx
      });
      cmKeys = await resolveEmpIdsForUsers(cmUsers, tx);
    }
  }

  const voterKeys = Array.from(new Set([...adminKeys, ...cmKeys]));
  return voterKeys.map((key) => ({ id: key, userKey: key }));
}

// change_requests has no category-id column -- only subcategory_id and the
// category *name* -- so the category id has to be resolved before the
// category's Change Managers can be looked up.
const resolveCategoryIdForRequest = async (changeRequest, tx) => {
  if (changeRequest.subcategoryId) {
    const subcat = await CatalogSubcategory.findByPk(changeRequest.subcategoryId, { attributes: ['categoryId'], transaction: tx });
    if (subcat?.categoryId) return subcat.categoryId;
  }
  if (changeRequest.category) {
    const cat = await CatalogCategory.findOne({
      where: sequelize.where(sequelize.fn('LOWER', sequelize.col('name')), String(changeRequest.category).trim().toLowerCase()),
      attributes: ['id'],
      transaction: tx
    });
    if (cat) return cat.id;
  }
  return null;
};

// Resolves and stores the approval-matrix chain for a request. Returns the chain, or null
// when the matrix has no rule for this category (the legacy Change Manager flow then applies).
const applyApprovalChain = async (changeRequest, tx) => {
  const ctx = buildChangeRequestContext({
    category: changeRequest.category,
    subCategory: changeRequest.subCategory,
    actionRequired: changeRequest.customFieldValues?.actionRequired || '',
    customFieldValues: changeRequest.customFieldValues || {}
  });
  const chain = resolveChain('cr', ctx);
  changeRequest.approvalChain = chain;
  changeRequest.approvalStep = 0;
  await changeRequest.save({ transaction: tx });
  return chain;
};

const createApprovalSnapshot = async (changeRequest, tx) => {
  // Matrix requests record each step's decision as it happens, so no voter roster is pre-seeded.
  if (await applyApprovalChain(changeRequest, tx)) return;
  const categoryId = await resolveCategoryIdForRequest(changeRequest, tx);
  const voters = await getVotersForCategory(categoryId, tx);
  if (voters.length > 0) {
    await ChangeRequestApproval.bulkCreate(
      voters.map((v) => ({
        changeRequestId: changeRequest.id,
        approverId: v.id,
        decisionId: APPROVAL_DECISION_ID.PENDING
      })),
      { transaction: tx }
    );
  }
};

// Ownership is anchored to the employee directory, not the login session:
// does the acting user's own employeeId (resolved via IdentityResolver, which
// itself resolves off the employees table) match this request's employeeId?
const identityOwnsRequest = async (actorId, employeeId) => {
  if (!actorId || !employeeId) return false;
  const identityRes = await IdentityResolver.resolveByKey(String(actorId));
  if (identityRes.status !== 'SUCCESS') return false;
  return String(identityRes.identity.employeeBusinessId) === String(employeeId);
};

export const updateDraftChangeRequestService = async (id, actorId, payload = {}) => {
  const cr = await ChangeRequest.findByPk(id, { include: CR_INCLUDE });
  if (!cr) {
    const err = new Error(`Change Request ${id} not found`);
    err.statusCode = 404;
    throw err;
  }

  if (actorId && cr.employeeId && !(await identityOwnsRequest(actorId, cr.employeeId))) {
    const err = new Error('Unauthorized: You can only edit your own draft requests');
    err.statusCode = 403;
    throw err;
  }

  if (cr.status !== 'Draft') {
    const err = new Error('Integrity constraint: Only draft change requests can be edited');
    err.statusCode = 400;
    throw err;
  }

  let workflowId = cr.workflowId;
  let categoryName = payload.category || cr.category;
  let subCategoryName = payload.subCategory || cr.subCategory;

  if (payload.subcategoryId) {
    const subcat = await CatalogSubcategory.findByPk(payload.subcategoryId, {
      include: [
        { model: CatalogCategory, as: 'category' },
        { model: CatalogSubcategoryField, as: 'fields' }
      ]
    });
    if (subcat) {
      workflowId = subcat.workflowId || workflowId;
      categoryName = subcat.category?.name || categoryName;
      subCategoryName = subcat.name;
    }
  }

  if (payload.title) cr.title = payload.title;
  cr.category = categoryName;
  cr.subCategory = subCategoryName;
  if (payload.justification !== undefined) cr.justification = payload.justification;
  if (payload.startDate) cr.startDate = payload.startDate;
  if (payload.endDate) cr.endDate = payload.endDate;
  if (payload.risk) cr.risk = payload.risk;
  const empKey = actorId || payload.userKey;
  let empRecord = null;
  if (typeof empKey === 'string' && empKey.startsWith('EMP-')) {
    const empNumericId = parseInt(empKey.replace('EMP-', ''), 10);
    if (!isNaN(empNumericId)) empRecord = await Employee.findByPk(empNumericId);
  }
  if (!empRecord && (payload.currentUser?.email || cr.employeeEmail)) {
    const emailToLookup = (payload.currentUser?.email || cr.employeeEmail).trim().toLowerCase();
    if (emailToLookup) {
      empRecord = await Employee.findOne({
        where: sequelize.where(sequelize.fn('LOWER', sequelize.col('email')), emailToLookup)
      });
    }
  }
  if (empRecord) {
    if (empRecord.location && String(empRecord.location).trim()) {
      cr.location = String(empRecord.location).trim();
    }
    if (empRecord.empId && String(empRecord.empId).trim()) {
      cr.employeeId = String(empRecord.empId).trim();
    }
  } else if (payload.location && !payload.location.includes('Auto-fetched')) {
    cr.location = payload.location;
  }
  if (payload.managerEmail !== undefined) {
    const managerEmailInput = payload.managerEmail ? String(payload.managerEmail).trim() : '';
    if (managerEmailInput) {
      const requesterEmailForCheck = (empRecord?.email || payload.currentUser?.email || cr.employeeEmail || '').trim();
      if (requesterEmailForCheck && managerEmailInput.toLowerCase() === requesterEmailForCheck.toLowerCase()) {
        const err = new Error('You cannot name yourself as the reporting manager for your own change request.');
        err.statusCode = 400;
        throw err;
      }
      const mgrEmp = await Employee.findOne({
        where: sequelize.where(sequelize.fn('LOWER', sequelize.col('email')), managerEmailInput.toLowerCase())
      });
      if (!mgrEmp) {
        const err = new Error(`Selected manager "${managerEmailInput}" is not found in the employee directory.`);
        err.statusCode = 400;
        throw err;
      }
      if (mgrEmp.leftAt || mgrEmp.leftReason || mgrEmp.leftBy) {
        const err = new Error(`Selected manager "${managerEmailInput}" is inactive/exited.`);
        err.statusCode = 400;
        throw err;
      }
      cr.managerId = mgrEmp.empId;
    } else {
      cr.managerId = null;
    }
  }
  if (payload.customFieldValues) cr.customFieldValues = payload.customFieldValues;
  if (workflowId) cr.workflowId = workflowId;

  await cr.save();

  await addAuditLog({
    actorId: empRecord?.empId || null,
    action: 'CR Draft Updated',
    ref: id,
    detail: `Updated draft ${id}.`
  });

  const updated = await ChangeRequest.findByPk(id, { include: CR_INCLUDE });
  return serializeChangeRequest(updated);
};

export const submitDraftChangeRequestService = async (id, actorId = null) => {
  await sequelize.transaction(async (tx) => {
    const cr = await ChangeRequest.findByPk(id, { transaction: tx });
    if (!cr) {
      const err = new Error(`Change Request ${id} not found`);
      err.statusCode = 404;
      throw err;
    }

    if (actorId && !(await identityOwnsRequest(actorId, cr.employeeId))) {
      const err = new Error('Unauthorized: You can only submit your own draft requests');
      err.statusCode = 403;
      throw err;
    }
    if (cr.status !== 'Draft') {
      const err = new Error('Integrity constraint: Only draft requests can be submitted');
      err.statusCode = 400;
      throw err;
    }

    cr.status = 'Pending';
    Object.assign(cr, initialApprovalState((cr.approvalCycle || 0) + 1));
    cr.submittedAt = new Date();
    await cr.save({ transaction: tx });

    await createApprovalSnapshot(cr, tx);

    // Ownership was verified above, so the submitter is the request's own
    // employee -- the emp_id the audit log's actor_id FK expects.
    await addAuditLog(
      {
        actorId: cr.employeeId || null,
        action: 'Submitted Draft CR',
        ref: id,
        detail: `Submitted draft Change Request ${id} ${cr.title} for Manager review.`
      },
      tx
    );
  });

  const updated = await ChangeRequest.findByPk(id, { include: CR_INCLUDE });
  if (updated && updated.managerEmail) {
    enqueueNotification({
      module: 'cr',
      requestId: updated.id,
      approvalCycle: updated.approvalCycle,
      jobType: 'manager_invitation',
      recipientEmail: updated.managerEmail
    }).catch((err) => console.error('[mail] Queue manager invite failed:', err.message));
  }
  return serializeChangeRequest(updated);
};

const resolveUserId = async (idOrName, fallback = null) => {
  if (!idOrName) return fallback;
  if (typeof idOrName === 'string' && (idOrName.startsWith('S8-') || idOrName.startsWith('EMP-'))) {
    return idOrName;
  }
  const identity = await IdentityResolver.resolveByEmail(idOrName);
  if (identity.status === 'SUCCESS') {
    return identity.identity.userKey;
  }
  return idOrName || fallback;
};

export const createChangeRequestService = async (payload = {}) => {
  const id = await nextChangeRequestId();
  const risk = payload.risk || 'Medium';
  const status = 'Pending';
  const requesterId = await resolveUserId(payload.requesterId || payload.requester);
  const requesterRes = requesterId ? await IdentityResolver.resolveByKey(requesterId) : null;
  const requesterUser = requesterRes?.status === 'SUCCESS' ? requesterRes.identity : null;
  const requesterEmail = requesterUser?.email || payload.customFieldValues?.employeeEmail || payload.employeeEmail || '';

  const actionValue = payload.customFieldValues?.actionRequired || payload.actionRequired || '';
  if (isRestrictedAction(actionValue, payload.subcategoryId)) {
    const isSuperAdmin = Boolean(
      requesterUser?.isSuperAdmin ||
      requesterUser?.roleId === ROLE.SUPER_ADMIN ||
      requesterUser?.role === 'Super Admin' ||
      requesterUser?.role === 'ChangeDesk Super Admin'
    );
    const inTable = isSuperAdmin || (await checkUserInUserTable(requesterEmail, payload.employeeId || requesterUser?.employeeId));
    if (!inTable) {
      const err = new Error(`Action "${actionValue}" is restricted to accounts present in the user table or Super Admin.`);
      err.statusCode = 403;
      throw err;
    }
  }

  let workflowId = payload.workflowId;
  let categoryName = payload.category || 'Software Deployment';
  let subCategoryName = payload.subCategory || '';
  let targetCategoryId = payload.categoryId || null;

  if (payload.subcategoryId) {
    const subcat = await CatalogSubcategory.findByPk(payload.subcategoryId, {
      include: [
        { model: CatalogCategory, as: 'category' },
        { model: CatalogSubcategoryField, as: 'fields' }
      ]
    });
    if (subcat) {
      workflowId = subcat.workflowId || workflowId;
      categoryName = subcat.category?.name || categoryName;
      targetCategoryId = subcat.categoryId || subcat.category?.id || targetCategoryId;
      subCategoryName = subcat.name;

      const customValues = payload.customFieldValues || {};
      const actionVal = customValues.actionRequired || '';

      if (subcat.fields && Array.isArray(subcat.fields)) {
        for (const f of subcat.fields) {
          const applies = !f.appliesToActions || (Array.isArray(f.appliesToActions) && f.appliesToActions.includes(actionVal));
          if (f.isRequired && applies) {
            const val = customValues[f.fieldKey];
            if (val === undefined || val === null || String(val).trim() === '') {
              const err = new Error(`Field "${f.fieldLabel}" is required for action "${actionVal || 'selected action'}"`);
              err.statusCode = 400;
              throw err;
            }
          }
        }
      }
    }
  }

  if (!workflowId && categoryName) {
    const catHit = await CatalogCategory.findOne({
      where: {
        [Op.or]: [
          { name: categoryName },
          { id: categoryName },
          { name: { [Op.iLike]: categoryName } }
        ]
      },
      include: [{ model: CatalogSubcategory, as: 'subcategories' }]
    });
    if (catHit?.subcategories && catHit.subcategories.length > 0) {
      workflowId = catHit.subcategories[0].workflowId || workflowId;
    }
  }

  // employeeName/employeeEmail/managerName/managerEmail are never taken from the
  // client (payload/customFieldValues) -- they're always derived server-side via
  // employeeId/managerId joined to the employees table, so a requester can't
  // submit an identity other than their own authenticated one.
  const mergedCustomFields = { ...(payload.customFieldValues || {}) };

  let authoritativeLocation = '';
  let authoritativeEmpBusinessId = '';

  let empRecord = null;
  const empKey = payload.userKey || payload.requesterId || payload.currentUser?.userKey;

  if (typeof empKey === 'string' && empKey.startsWith('EMP-')) {
    const empNumericId = parseInt(empKey.replace('EMP-', ''), 10);
    if (!isNaN(empNumericId)) empRecord = await Employee.findByPk(empNumericId);
  } else if (payload.currentUser?.sourceId && payload.currentUser.identityType === 'EMPLOYEE') {
    empRecord = await Employee.findByPk(payload.currentUser.sourceId);
  }

  if (!empRecord && (payload.currentUser?.email || requesterEmail)) {
    const emailToLookup = (payload.currentUser?.email || requesterEmail).trim().toLowerCase();
    if (emailToLookup) {
      empRecord = await Employee.findOne({
        where: sequelize.where(sequelize.fn('LOWER', sequelize.col('email')), emailToLookup)
      });
    }
  }

  if (empRecord) {
    if (empRecord.location && String(empRecord.location).trim()) {
      authoritativeLocation = String(empRecord.location).trim();
    }
    if (empRecord.empId && String(empRecord.empId).trim()) {
      authoritativeEmpBusinessId = String(empRecord.empId).trim();
    }
  }

  const empIdToStore = authoritativeEmpBusinessId || (
    payload.employeeId && !payload.employeeId.startsWith('S8-') && !payload.employeeId.startsWith('EMP-')
      ? payload.employeeId
      : ''
  );

  let validManagerId = null;
  const managerEmailInput = payload.managerEmail ? String(payload.managerEmail).trim() : '';

  if (managerEmailInput) {
    const requesterEmailForCheck = (empRecord?.email || payload.currentUser?.email || requesterEmail || '').trim();
    if (requesterEmailForCheck && managerEmailInput.toLowerCase() === requesterEmailForCheck.toLowerCase()) {
      const err = new Error('You cannot name yourself as the reporting manager for your own change request.');
      err.statusCode = 400;
      throw err;
    }
    const mgrEmp = await Employee.findOne({
      where: sequelize.where(sequelize.fn('LOWER', sequelize.col('email')), managerEmailInput.toLowerCase())
    });
    if (!mgrEmp) {
      const err = new Error(`Selected manager "${managerEmailInput}" is not found in the employee directory.`);
      err.statusCode = 400;
      throw err;
    }
    if (mgrEmp.leftAt || mgrEmp.leftReason || mgrEmp.leftBy) {
      const err = new Error(`Selected manager "${managerEmailInput}" is inactive/exited.`);
      err.statusCode = 400;
      throw err;
    }
    validManagerId = mgrEmp.empId;
  }

  if (!empIdToStore) {
    const err = new Error('Unable to resolve your employee record. A Change Request cannot be created without a valid employee identity.');
    err.statusCode = 400;
    throw err;
  }

  const createdCR = await ChangeRequest.create({
    id,
    title: payload.title || 'Untitled change request',
    category: categoryName,
    subCategory: subCategoryName,
    subcategoryId: payload.subcategoryId || null,
    employeeId: empIdToStore,
    managerId: validManagerId,
    location: authoritativeLocation || (payload.location && !payload.location.includes('Auto-fetched') && !payload.location.includes('Not specified') ? payload.location : null),
    justification: payload.justification || '',
    startDate: payload.startDate || null,
    endDate: payload.endDate || null,
    status,
    ...initialApprovalState(),
    submittedAt: new Date(),
    closedAt: null,
    approverId: null,
    customFieldValues: mergedCustomFields
  });

  await createApprovalSnapshot(createdCR);

  await addAuditLog({
    actorId: requesterUser?.employeeBusinessId || null,
    action: 'Created Change Request',
    ref: id,
    detail: `Submitted ${id} ${payload.title || 'Untitled change request'} for Manager review.`
  });

  const created = await ChangeRequest.findByPk(id, { include: CR_INCLUDE });
  const serialized = serializeChangeRequest(created);

  // Enqueue initial Stage 1 Manager Invitation
  if (serialized.managerEmail) {
    enqueueNotification({
      module: 'cr',
      requestId: created.id,
      approvalCycle: created.approvalCycle,
      jobType: 'manager_invitation',
      recipientEmail: serialized.managerEmail
    }).catch((err) => console.error('[mail] Queue manager invite failed:', err.message));
  }

  return serialized;
};

export const getWorklistService = async (actingUserId = null, page = 1, limit = 10, status = null, dateFilter = null, searchQuery = null) => {
  return getFilteredChangeRequests({
    userId: null,
    isWorklist: true,
    actingUserId,
    status,
    dateFilter,
    searchQuery,
    page,
    limit
  });
};

export const applyWorklistActionService = async ({ id, action, rejectionReason = '', comment = '', actorId = null } = {}) => {
  const actionComment = comment || rejectionReason || '';
  const targetCR = await ChangeRequest.findByPk(id, { include: CR_INCLUDE });
  if (!targetCR) {
    const err = new Error(`Change Request ${id} not found.`);
    err.statusCode = 404;
    throw err;
  }
  const identityRes = await IdentityResolver.resolveByKey(actorId);
  const actorName = identityRes.status === 'SUCCESS' ? identityRes.identity.displayName : 'Approver';
  const actorRoleName = identityRes.status === 'SUCCESS' ? identityRes.identity.role : 'Approver';
  const roleId = identityRes.status === 'SUCCESS' ? identityRes.identity.roleId : null;
  const identity = identityRes.status === 'SUCCESS' ? identityRes.identity : null;

  if (['approve', 'reject'].includes(action) && targetCR.status !== 'Pending') {
    const err = new Error(`Invalid lifecycle transition: Cannot ${action} a ${targetCR.status} request.`);
    err.statusCode = 400;
    throw err;
  }
  if (action === 'implement' && targetCR.status !== 'Approved') {
    const err = new Error('Invalid lifecycle transition: Only approved requests can be implemented.');
    err.statusCode = 400;
    throw err;
  }

  const isSelf = (identity?.employeeBusinessId && targetCR.employeeId && targetCR.employeeId === identity.employeeBusinessId) ||
    (identity?.email && targetCR.employeeEmail && targetCR.employeeEmail.toLowerCase() === identity.email.toLowerCase());

  if (isSelf) {
    const err = new Error(`Self-approval prohibited: You cannot ${action} your own Change Request (${id}).`);
    err.statusCode = 403;
    throw err;
  }
  const rolesList = identity?.rolesList || [roleId].filter(Boolean);
  const isAdminOrSuperAdmin = Array.isArray(identity?.permissions) && identity.permissions.includes('changeRequest.decide');
  const isChangeManager = rolesList.includes(ROLE.CHANGE_MANAGER) || Boolean(identity?.isChangeManager) || (identity?.cmCategories && identity.cmCategories.length > 0);
  const isChangeImplementer = rolesList.includes(ROLE.CHANGE_IMPLEMENTER) || Boolean(identity?.isChangeImplementer) || (identity?.ciCategories && identity.ciCategories.length > 0);
  const cmAssignedCategoryIds = identityRes.status === 'SUCCESS' ? (identityRes.identity.cmCategories || []) : [];

  if (action === 'implement') {
    let canImplement = isAdminOrSuperAdmin;
    if (!canImplement && isChangeImplementer) {
      let ciAssignedIds = identity?.ciCategories || [];
      if (!ciAssignedIds || ciAssignedIds.length === 0) {
        // Same INTEGER-column constraint as the userAliases lookup above --
        // only a real numeric hot_desk_users.id may be queried here.
        const numericCandidates = Array.from(new Set([actorId, identity?.userKey].filter(Boolean)))
          .filter((v) => /^\d+$/.test(String(v)));
        const assignments = numericCandidates.length === 0 ? [] : await ChangeImplementerCategory.findAll({
          where: { userId: { [Op.in]: numericCandidates } }
        });
        ciAssignedIds = assignments.map(a => a.categoryId);
      }

      const assignedCategories = await CatalogCategory.findAll({
        where: { id: { [Op.in]: ciAssignedIds } }
      });
      const categoryNames = assignedCategories.map(c => c.name.toLowerCase().trim());
      const crCategory = (targetCR.category || '').toLowerCase().trim();
      const crCategoryId = targetCR.categoryId || '';

      canImplement = ciAssignedIds.includes(crCategoryId) || categoryNames.some(cn => crCategory.includes(cn) || cn.includes(crCategory));
    }

    if (!canImplement) {
      const err = new Error('Unauthorized: Only Admins, Super Admins, or assigned Change Implementers can mark a Change Request as Implemented.');
      err.statusCode = 403;
      throw err;
    }

    await sequelize.transaction(async (tx) => {
      const cr = await ChangeRequest.findByPk(id, { transaction: tx, lock: tx.LOCK?.UPDATE });
      if (!cr) {
        const err = new Error(`Change Request ${id} not found.`);
        err.statusCode = 404;
        throw err;
      }
      if (cr.status !== 'Approved') {
        const err = new Error(`Cannot implement request: Current status is ${cr.status}, must be Approved.`);
        err.statusCode = 400;
        throw err;
      }

      cr.status = 'Implemented';
      cr.closedAt = new Date();
      const existingComments = Array.isArray(cr.comments) ? [...cr.comments] : [];
      if (actionComment) {
        existingComments.push({
          id: `cmt-${Date.now()}`,
          authorName: actorName,
          authorRole: actorRoleName,
          text: actionComment,
          action: 'Implemented',
          createdAt: new Date().toISOString()
        });
        cr.comments = existingComments;
        const currentCustom = cr.customFieldValues && typeof cr.customFieldValues === 'object' ? { ...cr.customFieldValues } : {};
        currentCustom.comments = existingComments;
        currentCustom.implementedComment = actionComment;
        currentCustom.implementedBy = actorName;
        currentCustom.implementedByEmail = identity?.email || null;
        cr.customFieldValues = currentCustom;
        if (typeof cr.changed === 'function') cr.changed('customFieldValues', true);
      }
      await cr.save({ transaction: tx });
      await addAuditLog({ actorId: identity?.employeeBusinessId || null, action: 'CR Implemented', ref: id, detail: `Marked Change Request ${id} as Implemented. Comment: ${actionComment || 'None'}` }, tx);
    });

    ChangeRequest.findByPk(id, { include: CR_INCLUDE })
      .then((updatedCR) => {
        if (updatedCR) {
          const serialized = serializeChangeRequest(updatedCR);
          sendChangeRequestImplementedEmail({
            cr: serialized,
            requesterName: serialized.employeeName || serialized.requester,
            requesterEmail: serialized.employeeEmail || serialized.requesterEmail,
            implementerName: actorName,
            implementerEmail: identity?.email,
            implementedComment: actionComment,
            managerEmail: serialized.managerEmail
          }).catch((err) => console.error('[mail] implement notification failed:', err.message));
        }
      })
      .catch((err) => console.error('[mail] fetch updated CR for implement notification failed:', err.message));

    return { id, action: 'implement', status: 'Implemented', closedAt: new Date(), implementedComment: actionComment };
  }

  // Mandatory comment enforcement server-side
  if (!actionComment || !actionComment.trim()) {
    const err = new Error(`A non-empty comment is required to ${action} this Change Request.`);
    err.statusCode = 400;
    throw err;
  }

  const isStage1 = isManagerReviewStage(targetCR.approvalStage);
  const isStage2 = isStage2ReviewStage(targetCR.approvalStage, targetCR.status, 'Pending');

  if (isStage1) {
    // Stage 1: Manager Review
    // Actor must be the assigned manager or resolved via email token
    const managerEmailLower = (targetCR.managerEmail || '').toLowerCase().trim();
    const actorEmailLower = (identity?.email || '').toLowerCase().trim();
    const isAssignedManager = Boolean(managerEmailLower && actorEmailLower && managerEmailLower === actorEmailLower);

    if (!isAssignedManager && !isAdminOrSuperAdmin) {
      const err = new Error('Unauthorized: This request is awaiting approval from the assigned reporting manager.');
      err.statusCode = 403;
      throw err;
    }

    if (action === 'reject') {
      await sequelize.transaction(async (tx) => {
        const cr = await ChangeRequest.findByPk(id, { transaction: tx, lock: tx.LOCK?.UPDATE });
        if (cr.status !== 'Pending') {
          const err = new Error(`This change request has already been decided (current status: ${cr.status}).`);
          err.statusCode = 409;
          throw err;
        }
        cr.status = 'Rejected';
        cr.approvalStage = APPROVAL_STAGE.REJECTED;
        cr.closedAt = new Date();
        cr.rejectionReason = actionComment;
        const existingComments = Array.isArray(cr.comments) ? [...cr.comments] : [];
        existingComments.push({
          id: `cmt-${Date.now()}`,
          authorName: actorName,
          authorRole: 'Reporting Manager',
          text: actionComment,
          action: 'Rejected by Manager',
          createdAt: new Date().toISOString()
        });
        cr.comments = existingComments;
        const currentCustom = cr.customFieldValues && typeof cr.customFieldValues === 'object' ? { ...cr.customFieldValues } : {};
        currentCustom.comments = existingComments;
        currentCustom.rejectedComment = actionComment;
        currentCustom.rejectedBy = actorName;
        currentCustom.rejectionReason = actionComment;
        cr.customFieldValues = currentCustom;
        if (typeof cr.changed === 'function') cr.changed('customFieldValues', true);
        await cr.save({ transaction: tx });

        await addAuditLog({
          actorId: identity?.employeeBusinessId || null,
          action: 'CR Rejected by Manager',
          ref: id,
          detail: `Manager ${actorName} (${identity?.email}) rejected Change Request ${id}. Reason: ${actionComment}`
        }, tx);
      });

      // Notify requester with "Rejected by Manager" subject
      sendManagerRejectionEmail({
        module: 'cr',
        requestCode: id,
        title: targetCR.title,
        requesterEmail: targetCR.employeeEmail || targetCR.requesterEmail,
        requesterName: targetCR.employeeName || targetCR.requester,
        managerName: actorName,
        managerEmail: identity?.email,
        comment: actionComment
      }).catch((err) => console.error('[mail] manager rejection notify failed:', err.message));

      return { id, action: 'reject', status: 'Rejected', rejectionReason: actionComment, comment: actionComment };
    }

    if (action === 'approve') {
      await sequelize.transaction(async (tx) => {
        const cr = await ChangeRequest.findByPk(id, { transaction: tx, lock: tx.LOCK?.UPDATE });
        if (cr.status !== 'Pending' || !isManagerReviewStage(cr.approvalStage)) {
          const err = new Error(`This change request has already been decided (current status: ${cr.status}).`);
          err.statusCode = 409;
          throw err;
        }
        // Matrix: a request whose chain has no steps is fully approved by the manager.
        const managerApprovalIsFinal = Boolean(cr.approvalChain) && isChainComplete(cr.approvalChain, 0);
        cr.status = managerApprovalIsFinal ? 'Approved' : 'Pending';
        cr.approvalStage = managerApprovalIsFinal ? APPROVAL_STAGE.COMPLETED : APPROVAL_STAGE.STAGE_2_REVIEW;
        cr.approvalStep = 0;
        const existingComments = Array.isArray(cr.comments) ? [...cr.comments] : [];
        existingComments.push({
          id: `cmt-${Date.now()}`,
          authorName: actorName,
          authorRole: 'Reporting Manager',
          text: actionComment,
          action: 'Manager Approved',
          createdAt: new Date().toISOString()
        });
        cr.comments = existingComments;
        const currentCustom = cr.customFieldValues && typeof cr.customFieldValues === 'object' ? { ...cr.customFieldValues } : {};
        currentCustom.comments = existingComments;
        currentCustom.managerApprovedComment = actionComment;
        currentCustom.managerApprovedBy = actorName;
        currentCustom.managerApprovedAt = new Date().toISOString();
        cr.customFieldValues = currentCustom;
        if (typeof cr.changed === 'function') cr.changed('customFieldValues', true);
        await cr.save({ transaction: tx });

        await addAuditLog({
          actorId: identity?.employeeBusinessId || null,
          action: 'CR Manager Approved',
          ref: id,
          detail: `Manager ${actorName} (${identity?.email}) approved Change Request ${id}. Comment: ${actionComment}`
        }, tx);
      });

      const stage1Chain = targetCR.approvalChain || null;
      if (stage1Chain && isChainComplete(stage1Chain, 0)) {
        // Fully approved by the manager: tell the requester, the implementers and the matrix notify roles.
        ChangeRequest.findByPk(id, { include: CR_INCLUDE }).then(async (updatedCR) => {
          if (!updatedCR) return;
          const serialized = serializeChangeRequest(updatedCR);
          const [implementerEmails, notifyEmails] = await Promise.all([
            getImplementerEmails(serialized.categoryId || serialized.category),
            getNotifyEmails(stage1Chain)
          ]);
          await sendChangeRequestApprovedEmail({
            cr: serialized,
            requesterName: serialized.employeeName || serialized.requester,
            requesterEmail: serialized.employeeEmail || serialized.requesterEmail,
            approverName: actorName,
            approverEmail: identity?.email,
            approvalComment: actionComment,
            implementerEmails: Array.from(new Set([...(implementerEmails || []), ...notifyEmails])),
            managerEmail: serialized.managerEmail
          });
        }).catch((err) => console.error('[mail] manager-final approval notification failed:', err.message));
        return { id, action: 'approve', status: 'Approved', approvalStage: APPROVAL_STAGE.COMPLETED, comment: actionComment };
      }

      // Advance to Stage 2: Notify the first matrix approver, or the Change Managers / Admins
      const categoryTarget = targetCR.categoryId || targetCR.category;
      (stage1Chain
        ? getStepApproverEmails(currentStep(stage1Chain, 0), targetCR.category)
        : getApproverEmails(categoryTarget)
      ).then(async (approverEmails) => {
        const updatedCR = await ChangeRequest.findByPk(id, { include: CR_INCLUDE });
        const serialized = serializeChangeRequest(updatedCR);
        await sendChangeRequestCreatedEmail({
          cr: serialized,
          requesterName: serialized.employeeName || serialized.requester,
          approverEmails
        });
      }).catch((err) => console.error('[mail] Stage 2 invite notification failed:', err.message));

      return { id, action: 'approve', status: 'Pending', approvalStage: APPROVAL_STAGE.STAGE_2_REVIEW, comment: actionComment };
    }
  }

  // Stage 2. A request with an approval-matrix chain is decided by the role of the step
  // awaiting a decision; older requests have no chain and use the Change Manager rules below.
  const approvalChain = targetCR.approvalChain || null;
  if (approvalChain) {
    if (!identity || !(await actorCanDecideStep(approvalChain, targetCR.approvalStep, identity, targetCR.category))) {
      const waiting = currentStep(approvalChain, targetCR.approvalStep);
      const err = new Error(`Unauthorized: this request is waiting for ${waiting ? waiting.roleLabel : 'an approver'}.`);
      err.statusCode = 403;
      throw err;
    }

    const nextStep = (targetCR.approvalStep || 0) + 1;
    if (action === 'approve' && !isChainComplete(approvalChain, nextStep)) {
      const stepEmpId = identity?.employeeBusinessId || null;
      await sequelize.transaction(async (t) => {
        const cr = await ChangeRequest.findByPk(id, { transaction: t, lock: t.LOCK?.UPDATE });
        if (cr.status !== 'Pending' || cr.approvalStep !== targetCR.approvalStep) {
          const err = new Error('This step has already been decided by another approver.');
          err.statusCode = 409;
          throw err;
        }
        cr.approvalStep = nextStep;
        const existingComments = Array.isArray(cr.comments) ? [...cr.comments] : [];
        existingComments.push({
          id: `cmt-${Date.now()}`,
          authorName: actorName,
          authorRole: actorRoleName,
          text: actionComment,
          action: `Approved (step ${nextStep} of ${approvalChain.steps.length})`,
          createdAt: new Date().toISOString()
        });
        cr.comments = existingComments;
        const custom = cr.customFieldValues && typeof cr.customFieldValues === 'object' ? { ...cr.customFieldValues } : {};
        custom.comments = existingComments;
        cr.customFieldValues = custom;
        if (typeof cr.changed === 'function') cr.changed('customFieldValues', true);
        await cr.save({ transaction: t });
        if (stepEmpId) {
          await ChangeRequestApproval.create(
            { changeRequestId: id, approverId: stepEmpId, decisionId: APPROVAL_DECISION_ID.APPROVED, decidedAt: new Date() },
            { transaction: t }
          );
        }
        await addAuditLog({
          actorId: stepEmpId,
          action: 'CR Step Approved',
          ref: id,
          detail: `${actorRoleName} ${actorName} approved step ${nextStep} of ${approvalChain.steps.length} for ${id}. Comment: ${actionComment}`
        }, t);
      });

      getStepApproverEmails(currentStep(approvalChain, nextStep), targetCR.category).then(async (approverEmails) => {
        const updatedCR = await ChangeRequest.findByPk(id, { include: CR_INCLUDE });
        await sendChangeRequestCreatedEmail({
          cr: serializeChangeRequest(updatedCR),
          requesterName: updatedCR.employeeName,
          approverEmails
        });
      }).catch((err) => console.error('[mail] next-step approver notification failed:', err.message));

      return { id, action: 'approve', status: 'Pending', approvalStage: APPROVAL_STAGE.STAGE_2_REVIEW, approvalStep: nextStep, comment: actionComment };
    }
  }

  // Stage 2: Change Manager / Admin Review
  if (!approvalChain && !isAdminOrSuperAdmin && !isChangeManager) {
    const err = new Error('Unauthorized: Only authorized Change Desk Admins or Change Managers can decide Stage 2.');
    err.statusCode = 403;
    throw err;
  }

  if (!approvalChain && isChangeManager && !isAdminOrSuperAdmin) {
    let cmAssignedIds = cmAssignedCategoryIds;
    if (!cmAssignedIds || cmAssignedIds.length === 0) {
      // Same INTEGER-column constraint as the userAliases lookup above --
      // only a real numeric hot_desk_users.id may be queried here.
      const numericCandidates = Array.from(new Set([actorId, identity?.userKey].filter(Boolean)))
        .filter((v) => /^\d+$/.test(String(v)));
      const assignments = numericCandidates.length === 0 ? [] : await ChangeManagerCategory.findAll({
        where: { userId: { [Op.in]: numericCandidates } }
      });
      cmAssignedIds = assignments.map(a => a.categoryId);
    }

    const assignedCategories = await CatalogCategory.findAll({
      where: { id: { [Op.in]: cmAssignedIds } }
    });
    const categoryNames = assignedCategories.map(c => c.name.toLowerCase().trim());
    const crCategory = (targetCR.category || '').toLowerCase().trim();
    const crCategoryId = targetCR.categoryId || '';

    const isAssigned = cmAssignedIds.includes(crCategoryId) || categoryNames.some(cn => crCategory.includes(cn) || cn.includes(crCategory));

    if (!isAssigned) {
      const err = new Error('Unauthorized: Change Managers can only perform actions on tickets in their assigned categories.');
      err.statusCode = 403;
      throw err;
    }
  }

  if (action === 'sendback') {
    await sequelize.transaction(async (tx) => {
      const cr = await ChangeRequest.findByPk(id, { transaction: tx });
      if (cr) {
        cr.status = 'Draft';
        cr.approvalStage = APPROVAL_STAGE.DRAFT;
        await cr.save({ transaction: tx });
        await ChangeRequestApproval.destroy({ where: { changeRequestId: id }, transaction: tx });
        await addAuditLog({ actorId: identity?.employeeBusinessId || null, action: 'CR Sent Back', ref: id, detail: `Sent back ${id} to draft.` }, tx);
      }
    });
    return { id, action, status: 'Draft' };
  }

  const decision = action === 'approve' ? 'Approved' : 'Rejected';
  const decisionId = action === 'approve' ? APPROVAL_DECISION_ID.APPROVED : APPROVAL_DECISION_ID.REJECTED;
  const finalStatus = decision;

  // approverId is an employees.emp_id now, matching the pre-seeded voter
  // roster (which is also emp_id-based -- see getVotersForCategory).
  const deciderEmpId = identity?.employeeBusinessId || null;

  await sequelize.transaction(async (t) => {
    const [updatedCount] = await ChangeRequestApproval.update(
      { decisionId, decidedAt: new Date() },
      { where: { changeRequestId: id, approverId: deciderEmpId, decisionId: APPROVAL_DECISION_ID.PENDING }, transaction: t }
    );

    if (updatedCount === 0) {
      const existing = await ChangeRequestApproval.findOne({
        where: { changeRequestId: id, approverId: deciderEmpId },
        transaction: t
      });
      if (!existing) {
        await ChangeRequestApproval.create(
          { changeRequestId: id, approverId: deciderEmpId, decisionId, decidedAt: new Date() },
          { transaction: t }
        );
      } else {
        await existing.update({ decisionId, decidedAt: new Date() }, { transaction: t });
      }
    }

    // Other still-Pending voter rows for this CR are intentionally left
    // Pending -- this is first-decision-wins, not a quorum vote; whoever
    // acted first above is the one decision that counts.

    const changeRequest = await ChangeRequest.findByPk(id, { transaction: t, lock: t.LOCK?.UPDATE });
    if (changeRequest && changeRequest.status !== 'Pending') {
      const err = new Error(`This change request has already been decided (current status: ${changeRequest.status}).`);
      err.statusCode = 409;
      throw err;
    }
    if (changeRequest) {
      changeRequest.status = finalStatus;
      changeRequest.approvalStage = finalStatus === 'Approved' ? APPROVAL_STAGE.COMPLETED : APPROVAL_STAGE.REJECTED;
      if (finalStatus === 'Rejected') {
        changeRequest.closedAt = new Date();
        changeRequest.rejectionReason = actionComment || 'This change request was rejected during Change Manager review.';
      }
      const existingComments = Array.isArray(changeRequest.comments) ? [...changeRequest.comments] : [];
      if (actionComment) {
        existingComments.push({
          id: `cmt-${Date.now()}`,
          authorName: actorName,
          authorRole: actorRoleName,
          text: actionComment,
          action: finalStatus,
          createdAt: new Date().toISOString()
        });
        changeRequest.comments = existingComments;
      }
      const currentCustom = changeRequest.customFieldValues && typeof changeRequest.customFieldValues === 'object'
        ? { ...changeRequest.customFieldValues }
        : {};
      if (actionComment) currentCustom.comments = existingComments;
      if (finalStatus === 'Approved') {
        currentCustom.approvedComment = actionComment;
        currentCustom.approvedBy = actorName;
        currentCustom.approvedDate = new Date().toISOString();
      } else if (finalStatus === 'Rejected') {
        currentCustom.rejectionReason = actionComment;
        currentCustom.rejectedComment = actionComment;
        currentCustom.rejectedBy = actorName;
        currentCustom.rejectedDate = new Date().toISOString();
      }
      changeRequest.customFieldValues = currentCustom;
      if (typeof changeRequest.changed === 'function') changeRequest.changed('customFieldValues', true);
      await changeRequest.save({ transaction: t });
    }

    await addAuditLog(
      {
        action: `CR ${decision}`,
        ref: changeRequest ? changeRequest.id : id,
        detail: `${decision} by first responder approver ${actorName} (${deciderEmpId || 'unknown'}). Comment: ${actionComment || 'None'}`,
        // hot_desk_audit_logs.actor_id is an FK to employees.emp_id, not the
        // raw login key (a hot_desk_users.id) that actorId holds.
        actorId: deciderEmpId
      },
      t
    );
  });

  ChangeRequest.findByPk(id, { include: CR_INCLUDE })
    .then(async (updatedCR) => {
      if (!updatedCR) return;
      const serialized = serializeChangeRequest(updatedCR);

      if (decision === 'Approved') {
        const categoryTarget = serialized.categoryId || serialized.category;
        const implementerEmailsBase = await getImplementerEmails(categoryTarget);
        // Matrix notify roles (for example IT Admin) are told alongside the implementers.
        const matrixNotify = approvalChain ? await getNotifyEmails(approvalChain) : [];
        const implementerEmails = Array.from(new Set([...(implementerEmailsBase || []), ...matrixNotify]));

        await sendChangeRequestApprovedEmail({
          cr: serialized,
          requesterName: serialized.employeeName || serialized.requester,
          requesterEmail: serialized.employeeEmail || serialized.requesterEmail,
          approverName: actorName,
          approverEmail: identity?.email,
          approvalComment: actionComment,
          implementerEmails,
          managerEmail: serialized.managerEmail
        });
      } else if (decision === 'Rejected') {
        await sendChangeRequestRejectedEmail({
          cr: serialized,
          requesterName: serialized.employeeName || serialized.requester,
          requesterEmail: serialized.employeeEmail || serialized.requesterEmail,
          decidedBy: actorName,
          decidedByEmail: identity?.email,
          rejectionReason: actionComment,
          managerEmail: serialized.managerEmail
        });
      }
    })
    .catch((err) => console.error('[mail] decision notification failed:', err.message));

  return {
    id,
    action,
    status: finalStatus,
    approvedComment: decision === 'Approved' ? actionComment : undefined,
    rejectedComment: decision === 'Rejected' ? actionComment : undefined,
    rejectionReason: decision === 'Rejected' ? actionComment : undefined,
    comment: actionComment,
    decidedBy: actorName
  };
};

export const addChangeRequestCommentService = async ({ id, commentText, actorId = null } = {}) => {
  if (!commentText || !commentText.trim()) {
    const err = new Error('Comment text cannot be empty.');
    err.statusCode = 400;
    throw err;
  }
  const identityRes = await IdentityResolver.resolveByKey(actorId);
  const actorName = identityRes.status === 'SUCCESS' ? identityRes.identity.displayName : 'User';
  const actorRoleName = identityRes.status === 'SUCCESS' ? identityRes.identity.role : 'User';
  const identityPermissions = identityRes.status === 'SUCCESS' && Array.isArray(identityRes.identity.permissions) ? identityRes.identity.permissions : [];
  const isAdminOrSuperAdmin = identityPermissions.includes('changeRequest.decide');
  if (!isAdminOrSuperAdmin) {
    const err = new Error('Unauthorized: Only Admins and Super Admins can post comments.');
    err.statusCode = 403;
    throw err;
  }

  const cr = await ChangeRequest.findByPk(id, { include: CR_INCLUDE });
  if (!cr) {
    const err = new Error(`Change Request ${id} not found.`);
    err.statusCode = 404;
    throw err;
  }

  const currentCustom = cr.customFieldValues && typeof cr.customFieldValues === 'object' ? { ...cr.customFieldValues } : {};
  const existingComments = Array.isArray(currentCustom.comments) ? [...currentCustom.comments] : [];

  const newComment = {
    id: `cmt-${Date.now()}`,
    authorId: actorId,
    authorName: actorName,
    authorRole: actorRoleName,
    text: commentText.trim(),
    createdAt: new Date().toISOString()
  };

  existingComments.push(newComment);
  currentCustom.comments = existingComments;

  cr.customFieldValues = currentCustom;
  cr.changed('customFieldValues', true);
  await cr.save();

  await addAuditLog({
    actorId: identityRes.status === 'SUCCESS' ? identityRes.identity.employeeBusinessId : null,
    action: 'Comment Added',
    ref: id,
    detail: `Added comment to CR ${id}: "${commentText.trim().substring(0, 50)}..."`
  });

  return serializeChangeRequest(cr);
};
