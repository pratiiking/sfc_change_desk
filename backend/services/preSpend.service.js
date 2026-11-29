import { Op, fn, col } from 'sequelize';
import { APPROVAL_STAGE, isManagerReviewStage, isStage2ReviewStage, initialApprovalState, storableDeciderRoleId } from '../config/approvalWorkflow.js';
import { PreSpendRequest } from '../models/PreSpendRequest.js';
import { PreSpendVendorQuote, PreSpendApproval, CostApproverCategory, Role, ApprovalDecision, ApprovalStage, APPROVAL_DECISION_ID, APPROVAL_STAGE_ID } from '../models/index.js';
import { Employee } from '../models/Employee.js';
import { ROLE } from '../config/constants.js';
import { sequelize, getNextRequestCode } from '../config/database.js';
import { getBoardMemberEmails, getPreSpendAdminEmails } from './userManagement.service.js';
import {
  sendPreSpendCreatedEmail,
  sendPreSpendDecisionEmail,
  sendManagerRejectionEmail
} from './mail.service.js';
import { enqueueNotification } from './notificationQueue.service.js';
import { buildDateFilterClause } from '../utils/dateFilterUtils.js';
import { uploadBase64ToAzureBlob } from '../utils/blobStorage.util.js';
import { addAuditLog } from './auditLog.service.js';
import {
  buildPreSpendContexts, resolveMergedChain, currentStep, isChainComplete,
  getStepApproverEmails, getNotifyEmails, actorCanDecideStep, actorMatchesStep
} from './approvalChain.service.js';

export const generatePreSpendCode = async (_tx = null) => {
  return await getNextRequestCode('PS', _tx);
};

// The single place that answers "which employees.emp_id is this email?" --
// used everywhere we need to know who the currently acting person is in
// employee-directory terms, since there is no stored requesterId/login-
// identity column on pre_spend_requests anymore.
const resolveEmployeeIdByEmail = async (email) => {
  const trimmed = (email || '').trim().toLowerCase();
  if (!trimmed) return null;
  const emp = await Employee.findOne({
    where: sequelize.where(sequelize.fn('LOWER', sequelize.col('email')), trimmed),
    attributes: ['empId']
  });
  return emp?.empId || null;
};

// Optional per-item amounts for a multi-item request. Keeps only selected sub categories with a positive number.
const normalizeBreakdown = (raw, selected = []) => {
  if (!Array.isArray(raw)) return null;
  const rows = raw
    .map((r) => ({ name: String(r?.name || '').trim(), amount: Number(r?.amount) }))
    .filter((r) => r.name && selected.includes(r.name) && Number.isFinite(r.amount) && r.amount > 0);
  return rows.length ? rows : null;
};

export const createPreSpendService = async (data, user) => {
  const requestCode = await generatePreSpendCode();

  const requesterEmailInput = (user?.email || '').trim();
  const empRecord = requesterEmailInput
    ? await Employee.findOne({ where: sequelize.where(sequelize.fn('LOWER', sequelize.col('email')), requesterEmailInput.toLowerCase()) })
    : null;
  if (!empRecord) {
    const err = new Error('Unable to resolve your employee record. A Pre-Spend request cannot be created without a valid employee identity.');
    err.statusCode = 400;
    throw err;
  }
  const employeeId = empRecord.empId;

  let validManagerId = null;
  const managerEmailInput = data.managerEmail || data.Manager ? String(data.managerEmail || data.Manager).trim() : '';

  if (managerEmailInput) {
    if (managerEmailInput.toLowerCase() === requesterEmailInput.toLowerCase()) {
      const err = new Error('You cannot name yourself as the reporting manager for your own Pre-Spend request.');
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

  // Process vendor quotes: upload base64/file payloads to Azure Blob storage
  let processedVendors = [];
  if (Array.isArray(data.vendors) && data.vendors.length > 0) {
    processedVendors = await Promise.all(
      data.vendors.map(async (v) => {
        let fileUrl = v.fileUrl || null;

        // If fileData is present (base64 string), upload to Azure Blob
        if (v.fileData && typeof v.fileData === 'string' && (v.fileData.startsWith('data:') || v.fileData.length > 200)) {
          try {
            const uploadRes = await uploadBase64ToAzureBlob(v.fileData, v.fileName || `${v.name || 'vendor'}-quote.pdf`, 'pre-spend/quotes');
            if (uploadRes?.fileUrl) {
              fileUrl = uploadRes.fileUrl;
            }
          } catch (uploadErr) {
            console.error(`[Azure Blob] Failed to upload quote for vendor "${v.name}":`, uploadErr.message);
          }
        }

        return {
          name: v.name || '',
          amount: v.amount || '',
          date: v.date || '',
          fileName: v.fileName || (fileUrl ? 'quote.pdf' : ''),
          fileUrl: fileUrl,
          // Keep fileData only if upload failed and we still need fallback, else drop heavy base64
          ...(fileUrl ? {} : { fileData: v.fileData })
        };
      })
    );
  }

  // Approval matrix: who approves after the manager. null (no matrix rule) keeps the legacy flow.
  const subcategoryList = Array.isArray(data.subcategories) && data.subcategories.length
    ? data.subcategories.map((x) => String(x).trim()).filter(Boolean)
    : (data.subcategory ? [String(data.subcategory).trim()] : []);
  const approvalChain = resolveMergedChain('prespend', buildPreSpendContexts({ ...data, subcategories: subcategoryList }));

  const created = await PreSpendRequest.create({
    requestCode,
    employeeId,
    managerId: validManagerId,
    approvalChain,
    approvalStep: 0,
    expectedBusinessNextQuarter: data.expectedBusinessNextQuarter || data.expectedBusiness || null,
    subcategoryBreakdown: normalizeBreakdown(data.subcategoryBreakdown, subcategoryList),
    category: data.category || 'General',
    subcategory: subcategoryList.join(', '),
    itemDescription: data.buying || data.itemDescription || '',
    estimatedAmount: Number(data.amount || data.estimatedAmount || data.vendors?.[0]?.amount || 0),
    neededByDate: data.neededBy || data.neededByDate || null,
    costCentre: data.costCentre || '',
    budgetLine: data.budgetLine || '',
    businessJustification: data.justification || data.businessJustification || '',
    isUrgent: Boolean(data.urgent || data.isUrgent),
    urgentReason: data.urgentReason || '',
    commercialException: data.commercial?.exception || data.commercialException || '',
    commercialReason: data.commercial?.reason || data.commercialReason || '',
    commercialJustification: data.commercial?.justification || data.commercialJustification || '',
    policyCertified: Boolean(data.certified || data.policyCertified),
    ...initialApprovalState(),
  });

  if (processedVendors.length > 0) {
    const selectedVendorName = data.selectedVendor || processedVendors[0]?.name || '';
    await PreSpendVendorQuote.bulkCreate(processedVendors.map((v) => ({
      preSpendRequestId: created.id,
      name: v.name,
      amount: v.amount ? Number(v.amount) : null,
      quoteDate: v.date || null,
      fileName: v.fileName || null,
      fileUrl: v.fileUrl || null,
      isSelected: Boolean(v.name) && v.name === selectedVendorName
    })));
  }

  await addAuditLog({
    actorId: empRecord.empId,
    action: 'Created Pre-Spend Requisition',
    ref: requestCode,
    detail: `Submitted Pre-Spend requisition ${requestCode} for ${created.itemDescription || created.category} (Est. ${created.estimatedAmount || 0}) for Manager review.`
  });

  // Enqueue initial Stage 1 Manager Invitation
  if (validManagerId) {
    const mgrRecord = await Employee.findOne({ where: { empId: validManagerId }, attributes: ['email'] });
    if (mgrRecord?.email) {
      enqueueNotification({
        module: 'prespend',
        requestId: created.id,
        approvalCycle: created.approvalCycle,
        jobType: 'manager_invitation',
        recipientEmail: mgrRecord.email
      }).catch((err) => console.error('[mail] Queue pre-spend manager invite failed:', err.message));
    }
  }

  return created;
};

export const getPreSpendRequestsService = async ({ user, userId, isWorklist = false, isOrgWorklist = false, organizationScope = false, status, searchQuery, dateFilter, startDate, endDate, page = 1, limit = 10 }) => {
  const where = {};
  const andConditions = [];
  const currentUserId = user?.userKey || user?.id || userId || '';
  const currentUserEmail = (user?.email || '').toLowerCase().trim();
  const isOrgView = isOrgWorklist || organizationScope;

  const myEmployeeId = currentUserEmail ? await resolveEmployeeIdByEmail(currentUserEmail) : null;

  // Who can decide each stage is a property of the role (hot_desk_roles.authority),
  // not something re-derived from role IDs/names here -- granting/revoking a
  // role's authority to decide a stage is now a data change (migration 044),
  // not a code change. Computed once, reused for the per-item canAct below
  // and the aggregate actionableCount further down.
  const userPermissions = Array.isArray(user?.permissions) ? user.permissions : [];
  const canDecidePreSpendStage1 = userPermissions.includes('preSpend.stage1.decide');
  const canDecidePreSpendStage2 = userPermissions.includes('preSpend.stage2.decide');

  // A Cost Approver with category assignments only decides those categories.
  let myCostCategories = null;
  if (user?.roleId === ROLE.COST_APPROVER && Number.isInteger(Number(user?.userKey ?? user?.id))) {
    const rows = await CostApproverCategory.findAll({ where: { userId: Number(user.userKey ?? user.id) }, raw: true });
    if (rows.length > 0) myCostCategories = rows.map((x) => String(x.category).trim().toLowerCase());
  }
  const canDecideChainStep = (r) =>
    actorMatchesStep(r.approvalChain, r.approvalStep, user) &&
    (currentStep(r.approvalChain, r.approvalStep)?.roleId !== ROLE.COST_APPROVER ||
      !myCostCategories || myCostCategories.includes(String(r.category || '').trim().toLowerCase()));

  // 1. My Dashboard View (not worklist and not organization scope): Only requests raised by the logged-in user
  if (!isWorklist && !isOrgView && currentUserId) {
    andConditions.push({ employeeId: myEmployeeId || '__no_match__' });
  }

  if (status && status !== 'All') {
    if (status.toLowerCase() === 'pending') {
      where.status = { [Op.iLike]: '%Pending%' };
    } else if (status.toLowerCase() === 'approved') {
      where.status = { [Op.iLike]: '%Approved%' };
    } else if (status.toLowerCase() === 'rejected') {
      where.status = { [Op.iLike]: '%Rejected%' };
    } else if (status.toLowerCase() === 'implemented' || status.toLowerCase() === 'processed') {
      where.status = { [Op.iLike]: '%Processed%' };
    } else {
      where.status = { [Op.iLike]: `%${status}%` };
    }
  }

  if (searchQuery) {
    andConditions.push({
      [Op.or]: [
        { requestCode: { [Op.iLike]: `%${searchQuery}%` } },
        { itemDescription: { [Op.iLike]: `%${searchQuery}%` } },
        { category: { [Op.iLike]: `%${searchQuery}%` } },
        { '$employeeRecord.name$': { [Op.iLike]: `%${searchQuery}%` } }
      ]
    });
  }

  const dateClause = buildDateFilterClause(dateFilter, startDate, endDate);
  if (dateClause) {
    andConditions.push(dateClause);
  }

  if (andConditions.length > 0) {
    where[Op.and] = andConditions;
  }

  const safePage = Math.max(1, parseInt(page, 10) || 1);
  const safeLimit = Math.max(1, Math.min(100, parseInt(limit, 10) || 10));
  const offset = (safePage - 1) * safeLimit;
  const { rows, count } = await PreSpendRequest.findAndCountAll({
    where,
    include: [
      { model: Employee, as: 'employeeRecord' },
      { model: Employee, as: 'managerRecord' }
    ],
    subQuery: false,
    order: [['createdAt', 'DESC']],
    limit: safeLimit,
    offset
  });

  // vendorQuotes/approvalRecords are hasMany -- fetched separately for just
  // this page's rows, rather than joined into the paginated query above,
  // since a hasMany join combined with LIMIT/OFFSET (needed for the
  // $employeeRecord.name$ search filter above) would corrupt pagination.
  const pageIds = rows.map((r) => r.id);
  const [vendorQuotesByRequest, approvalsByRequest] = pageIds.length > 0
    ? await Promise.all([
        PreSpendVendorQuote.findAll({ where: { preSpendRequestId: { [Op.in]: pageIds } }, order: [['id', 'ASC']] }),
        PreSpendApproval.findAll({
          where: { preSpendRequestId: { [Op.in]: pageIds } },
          include: [
            { model: Employee, as: 'decider' },
            { model: Role, as: 'deciderRoleRecord' },
            { model: ApprovalDecision, as: 'decisionRecord' }
          ],
          order: [['decidedAt', 'ASC']]
        })
      ])
    : [[], []];
  const vendorQuoteMap = new Map();
  vendorQuotesByRequest.forEach((v) => {
    if (!vendorQuoteMap.has(v.preSpendRequestId)) vendorQuoteMap.set(v.preSpendRequestId, []);
    vendorQuoteMap.get(v.preSpendRequestId).push(v);
  });
  const approvalMap = new Map();
  approvalsByRequest.forEach((a) => {
    if (!approvalMap.has(a.preSpendRequestId)) approvalMap.set(a.preSpendRequestId, []);
    approvalMap.get(a.preSpendRequestId).push(a);
  });

  // Calculate summary metrics & category distributions within the scoped where (respecting dateClause, but without the status filter constraint so metric cards and tabs show overall counts)
  const scopedWhere = {};
  if (dateClause) {
    scopedWhere[Op.and] = [dateClause];
  }
  if (!isWorklist && !isOrgView && currentUserId) {
    scopedWhere.employeeId = myEmployeeId || '__no_match__';
  }

  const [statusAggregates, categoryAggregates] = await Promise.all([
    PreSpendRequest.findAll({
      where: scopedWhere,
      attributes: [
        'status',
        [fn('COUNT', col('id')), 'count'],
        [fn('SUM', col('estimated_amount')), 'totalAmount']
      ],
      group: ['status'],
      raw: true
    }),
    PreSpendRequest.findAll({
      where: scopedWhere,
      attributes: [
        'category',
        [fn('COUNT', col('id')), 'count']
      ],
      group: ['category'],
      raw: true
    })
  ]);

  let pending = 0;
  let approved = 0;
  let rejected = 0;
  let totalAmount = 0;

  statusAggregates.forEach((row) => {
    const s = (row.status || '').toLowerCase();
    const cnt = parseInt(row.count, 10) || 0;
    const amt = parseFloat(row.totalAmount) || 0;
    totalAmount += amt;

    if (s.includes('pending')) {
      pending += cnt;
    } else if (s.includes('approved') || s.includes('procured')) {
      approved += cnt;
    } else if (s.includes('rejected')) {
      rejected += cnt;
    }
  });

  const categoryCounts = {};
  categoryAggregates.forEach((row) => {
    const cat = row.category || 'Other';
    categoryCounts[cat] = parseInt(row.count, 10) || 0;
  });

  const formattedItems = rows.map(r => {
    const vendorQuotes = vendorQuoteMap.get(r.id) || [];
    const approvals = approvalMap.get(r.id) || [];
    const lastApproval = approvals[approvals.length - 1] || null;
    const approvedRecord = approvals.find(a => a.decisionRecord?.code === 'Approved');
    const rejectedRecord = approvals.find(a => a.decisionRecord?.code === 'Rejected');
    const fmtDate = (d) => d ? new Date(d).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : null;
    const selectedVendorQuote = vendorQuotes.find(v => v.isSelected) || vendorQuotes[0] || null;

    const isSelfItem = Boolean(myEmployeeId && r.employeeId === myEmployeeId);
    const isStage1Item = isManagerReviewStage(r.approvalStage);
    const isAssignedManager = Boolean(r.managerEmail && currentUserEmail && r.managerEmail.toLowerCase() === currentUserEmail);
    const isPendingItem = (r.status || '').toLowerCase().includes('pending');
    const canAct = isWorklist && isPendingItem && !isSelfItem && (
      isStage1Item
        ? (isAssignedManager || canDecidePreSpendStage1)
        : r.approvalChain
          ? canDecideChainStep(r)
          : canDecidePreSpendStage2
    );

    return {
      id: r.id,
      canAct,
      approvalChain: r.approvalChain || null,
      approvalStep: r.approvalStep || 0,
      currentApprover: r.approvalChain && !isStage1Item ? (currentStep(r.approvalChain, r.approvalStep)?.roleLabel || null) : null,
      expectedBusinessNextQuarter: r.expectedBusinessNextQuarter || null,
      subcategoryBreakdown: r.subcategoryBreakdown || null,
      requestCode: r.requestCode,
      category: r.category,
      subcategory: r.subcategory,
      buying: r.itemDescription,
      title: `${r.category} - ${r.itemDescription}`,
      itemDescription: r.itemDescription,
      amount: Number(r.estimatedAmount),
      estimatedAmount: Number(r.estimatedAmount),
      neededBy: r.neededByDate,
      neededByDate: r.neededByDate,
      costCentre: r.costCentre,
      budgetLine: r.budgetLine,
      justification: r.businessJustification,
      isUrgent: r.isUrgent,
      urgentReason: r.urgentReason,
      vendors: vendorQuotes.map(v => ({
        name: v.name,
        amount: v.amount,
        date: v.quoteDate,
        fileName: v.fileName,
        fileUrl: v.fileUrl
      })),
      selectedVendor: selectedVendorQuote?.name || null,
      commercial: {
        exception: r.commercialException,
        reason: r.commercialReason,
        justification: r.commercialJustification
      },
      status: r.status,
      approvalStage: r.approvalStage || APPROVAL_STAGE.MANAGER_REVIEW,
      managerName: r.managerName || null,
      managerEmail: r.managerEmail || null,
      policyCertified: r.policyCertified,
      comments: approvals.map((h, idx) => ({
        id: `act-${idx}`,
        authorName: h.decider?.name || 'Reviewer',
        authorRole: h.deciderRoleRecord?.name || 'Reporting Manager',
        text: h.comment || '',
        action: h.decisionRecord?.code,
        createdAt: h.decidedAt
      })),
      decidedBy: lastApproval?.decider?.name || null,
      decidedByEmail: lastApproval?.decider?.email || null,
      approvedComment: approvedRecord?.comment || null,
      approvedDate: fmtDate(approvedRecord?.decidedAt),
      rejectedComment: rejectedRecord?.comment || null,
      rejectionReason: rejectedRecord?.comment || null,
      closedDate: (lastApproval && r.status !== 'Pending Approval') ? fmtDate(lastApproval.decidedAt) : null,
      requesterName: r.requesterName,
      requesterEmail: r.requesterEmail,
      raisedDate: fmtDate(r.createdAt) || '—',
      raisedAt: r.createdAt,
      createdAt: r.createdAt,
      submittedAt: r.createdAt
    };
  });

  const totalCount = count || (pending + approved + rejected);

  // Calculate actionable count for worklist mode — over the FULL matching set, not
  // just the current page, so it doesn't silently undercount past the page size.
  let actionableCount = 0;
  if (isWorklist) {
    const exclusions = [];
    if (myEmployeeId) exclusions.push({ employeeId: { [Op.ne]: myEmployeeId } });

    // Same set of roles that hold preSpend.worklist.view (Super Admin, Board,
    // Admin, Pre-Spend Admin) -- counting every pending item as part of their
    // badge even though Pre-Spend Admin specifically can't decide any of them
    // (view-only), unchanged from the prior behavior.
    if (userPermissions.includes('preSpend.worklist.view')) {
      const actionableWhere = { status: { [Op.iLike]: '%Pending%' } };
      if (exclusions.length > 0) actionableWhere[Op.and] = exclusions;
      // Requests with a matrix chain count only for the role of the step awaiting a decision.
      const pendingRows = await PreSpendRequest.findAll({
        where: actionableWhere,
        attributes: ['approvalStage', 'approvalChain', 'approvalStep', 'category']
      });
      actionableCount = pendingRows.filter((r) =>
        isManagerReviewStage(r.approvalStage) || !r.approvalChain || canDecideChainStep(r)
      ).length;
    } else if (currentUserEmail) {
      // Line manager pending stage 1 reviews
      const actionableWhere = {
        status: { [Op.iLike]: '%Pending%' },
        '$managerRecord.email$': { [Op.iLike]: currentUserEmail }
      };
      if (exclusions.length > 0) actionableWhere[Op.and] = exclusions;
      actionableCount = await PreSpendRequest.count({
        where: actionableWhere,
        include: [{ model: Employee, as: 'managerRecord', attributes: [] }]
      });
    }
  }

  return {
    data: formattedItems,
    items: formattedItems,
    total: count,
    totalPages: Math.ceil(count / safeLimit) || 1,
    currentPage: safePage,
    metrics: {
      total: totalCount,
      pending,
      approved,
      rejected,
      totalAmount
    },
    categories: Object.entries(categoryCounts).map(([cat, cnt]) => ({
      category: cat,
      label: cat,
      count: cnt,
      percentage: totalCount > 0 ? Math.round((cnt / totalCount) * 100) : 0
    })),
    statusBreakdown: [
      { status: 'Pending', label: 'Pending Approvals', count: pending },
      { status: 'Approved', label: 'Approved', count: approved },
      { status: 'Rejected', label: 'Rejected', count: rejected }
    ],
    statusCounts: {
      All: totalCount,
      Pending: pending,
      Approved: approved,
      Rejected: rejected
    },
    actionableCount
  };
};

export const handlePreSpendActionService = async ({ id, action, comment, actor }) => {
  const actionComment = (comment || '').trim();
  if (!actionComment) {
    const err = new Error(`A non-empty comment is required to ${action} this Pre-Spend request.`);
    err.statusCode = 400;
    throw err;
  }

  return sequelize.transaction(async (transaction) => {
    return handlePreSpendActionWithinTransaction({ id, action, actionComment, actor, transaction });
  });
};

const handlePreSpendActionWithinTransaction = async ({ id, action, actionComment, actor, transaction }) => {
  // Row-locked read: a concurrent decision on the same request blocks here until the
  // first transaction commits, then sees the now-updated status and is rejected below
  // instead of silently overwriting the first reviewer's decision.
  const req = await PreSpendRequest.findByPk(id, { transaction, lock: transaction.LOCK.UPDATE });
  if (!req) {
    const err = new Error(`Pre-spend request ${id} not found`);
    err.statusCode = 404;
    throw err;
  }

  if (['Approved', 'Rejected'].includes(req.status)) {
    const err = new Error(`This pre-spend request has already been ${req.status.toLowerCase()} by another reviewer.`);
    err.statusCode = 409;
    throw err;
  }

  // Authorization Check -- driven by hot_desk_roles.authority, not role IDs/names.
  const actorPermissions = Array.isArray(actor?.permissions) ? actor.permissions : [];
  const canDecideStage1 = actorPermissions.includes('preSpend.stage1.decide');
  const canDecideStage2 = actorPermissions.includes('preSpend.stage2.decide');
  const canViewWorklist = actorPermissions.includes('preSpend.worklist.view');

  // req is row-locked (no include) -- resolve the employee/manager emails we
  // need for comparisons via direct lookups rather than the virtual getters.
  const actorEmail = (actor?.email || '').toLowerCase().trim();
  const [reqEmployeeRecord, reqManagerRecord] = await Promise.all([
    req.employeeId ? Employee.findOne({ where: { empId: req.employeeId }, attributes: ['name', 'email'] }) : null,
    req.managerId ? Employee.findOne({ where: { empId: req.managerId }, attributes: ['name', 'email'] }) : null
  ]);
  const reqEmail = (reqEmployeeRecord?.email || '').toLowerCase().trim();
  const deciderEmployeeId = actor?.employeeBusinessId || await resolveEmployeeIdByEmail(actor?.email);
  if (!deciderEmployeeId) {
    const err = new Error('Unable to resolve your employee record. Cannot record this decision.');
    err.statusCode = 400;
    throw err;
  }

  // Integrity Rule: Users cannot approve/reject their own requests
  if (
    (actor?.employeeBusinessId && req.employeeId && String(actor.employeeBusinessId) === String(req.employeeId)) ||
    (actorEmail && reqEmail && actorEmail === reqEmail)
  ) {
    const err = new Error('Separation of duties violation: You cannot approve or reject your own pre-spend request.');
    err.statusCode = 403;
    throw err;
  }

  const deciderRoleLabel = actor?.role || actor?.roleName || 'Approver';
  const approvalChain = req.approvalChain || null;

  // Writes the final decision (approved or rejected), the ledger row, the audit log and the notices.
  const finishRequest = async ({ stageId, stepIndex, finalAction }) => {
    const newStatus = finalAction === 'approve' ? 'Approved' : 'Rejected';

    req.status = newStatus;
    req.approvalStage = finalAction === 'approve' ? APPROVAL_STAGE.COMPLETED : APPROVAL_STAGE.REJECTED;
    await req.save({ transaction });

    await PreSpendApproval.create({
      preSpendRequestId: req.id,
      stageId,
      stepIndex,
      deciderId: deciderEmployeeId,
      deciderRoleId: storableDeciderRoleId(actor?.roleId),
      decisionId: finalAction === 'approve' ? APPROVAL_DECISION_ID.APPROVED : APPROVAL_DECISION_ID.REJECTED,
      comment: actionComment,
      decidedAt: new Date()
    }, { transaction });

    await addAuditLog({
      actorId: deciderEmployeeId,
      action: finalAction === 'approve' ? `Approved Pre-Spend (${deciderRoleLabel})` : `Rejected Pre-Spend (${deciderRoleLabel})`,
      ref: req.requestCode,
      detail: `${deciderRoleLabel} ${finalAction === 'approve' ? 'approved' : 'rejected'} Pre-Spend requisition ${req.requestCode}: "${actionComment || 'No comment'}"`
    }, transaction);

    // Notify Requester, Pre-Spend Admin, and Finance (FINANCE_NOTIFICATION_EMAIL if set)
    Promise.all([
      approvalChain ? Promise.resolve([]) : getPreSpendAdminEmails(),
      // Matrix notification, for example Finance for Marketing & Event.
      approvalChain && finalAction === 'approve' ? getNotifyEmails(approvalChain) : Promise.resolve([])
    ]).then(([adminEmails, notifyEmails]) => {
      const financeEmail = !approvalChain && process.env.FINANCE_NOTIFICATION_EMAIL ? [process.env.FINANCE_NOTIFICATION_EMAIL] : [];
      if (!approvalChain && !process.env.FINANCE_NOTIFICATION_EMAIL) {
        console.warn('[mail] FINANCE_NOTIFICATION_EMAIL is unset in backend environment. Continuing without finance copy.');
      }
      const ccRecipients = Array.from(new Set([...adminEmails, ...financeEmail, ...notifyEmails])).filter(Boolean);

      sendPreSpendDecisionEmail({
        preSpend: {
          ...(req.toJSON ? req.toJSON() : req),
          requesterEmail: reqEmployeeRecord?.email || null,
          requesterName: reqEmployeeRecord?.name || null,
          managerEmail: reqManagerRecord?.email || null,
          managerName: reqManagerRecord?.name || null
        },
        action: finalAction,
        comment: actionComment,
        deciderName: actor?.displayName || actor?.name || actor?.email || deciderRoleLabel,
        deciderRole: deciderRoleLabel,
        cc: ccRecipients
      }).catch((err) => console.error('[mail] pre-spend decision email failed:', err.message));
    }).catch((err) => console.error('[mail] Stage 2 decision notify error:', err.message));

    return req;

  };

  const isStage1 = isManagerReviewStage(req.approvalStage);
  const isStage2 = isStage2ReviewStage(req.approvalStage, req.status, 'Pending Approval');

  if (isStage1) {
    // Stage 1: Reporting Manager review
    const managerEmailLower = (reqManagerRecord?.email || '').toLowerCase().trim();
    const isAssignedManager = Boolean(managerEmailLower && actorEmail && managerEmailLower === actorEmail);

    if (!isAssignedManager && !canDecideStage1) {
      const err = new Error('Unauthorized: This pre-spend requisition is awaiting approval from the assigned reporting manager.');
      err.statusCode = 403;
      throw err;
    }

    if (action === 'reject') {
      req.status = 'Rejected';
      req.approvalStage = APPROVAL_STAGE.REJECTED;
      await req.save({ transaction });

      await PreSpendApproval.create({
        preSpendRequestId: req.id,
        stageId: APPROVAL_STAGE_ID.MANAGER_REVIEW,
        deciderId: deciderEmployeeId,
        deciderRoleId: storableDeciderRoleId(actor?.roleId),
        decisionId: APPROVAL_DECISION_ID.REJECTED,
        comment: actionComment,
        decidedAt: new Date()
      }, { transaction });

      sendManagerRejectionEmail({
        module: 'prespend',
        requestCode: req.requestCode,
        title: req.itemDescription,
        requesterEmail: reqEmployeeRecord?.email || null,
        requesterName: reqEmployeeRecord?.name || null,
        managerName: actor?.displayName || actor?.name || 'Manager',
        managerEmail: actor?.email,
        comment: actionComment
      }).catch((err) => console.error('[mail] manager rejection notify failed:', err.message));

      await addAuditLog({
        actorId: deciderEmployeeId,
        action: 'Rejected Pre-Spend (Manager)',
        ref: req.requestCode,
        detail: `Reporting Manager rejected Pre-Spend requisition ${req.requestCode}: "${actionComment || 'No comment'}"`
      }, transaction);

      return req;
    }

    if (action === 'approve' && approvalChain && isChainComplete(approvalChain, 0)) {
      // Matrix: the manager's approval is the only one this request needs.
      return finishRequest({ stageId: APPROVAL_STAGE_ID.MANAGER_REVIEW, stepIndex: null, finalAction: 'approve' });
    }

    if (action === 'approve') {
      req.status = 'Pending Approval';
      req.approvalStage = APPROVAL_STAGE.STAGE_2_REVIEW;
      req.approvalStep = 0;
      await req.save({ transaction });

      await PreSpendApproval.create({
        preSpendRequestId: req.id,
        stageId: APPROVAL_STAGE_ID.MANAGER_REVIEW,
        deciderId: deciderEmployeeId,
        deciderRoleId: storableDeciderRoleId(actor?.roleId),
        decisionId: APPROVAL_DECISION_ID.APPROVED,
        comment: actionComment,
        decidedAt: new Date()
      }, { transaction });

      await addAuditLog({
        actorId: deciderEmployeeId,
        action: 'Approved Pre-Spend (Manager)',
        ref: req.requestCode,
        detail: `Reporting Manager approved Pre-Spend requisition ${req.requestCode} and forwarded to Board review.`
      }, transaction);

      // Notify Board members (Stage 2 approvers) & send view-only copy to Pre-Spend Admin
      Promise.all([
        approvalChain ? getStepApproverEmails(currentStep(approvalChain, 0), req.category) : getBoardMemberEmails(),
        getPreSpendAdminEmails()
      ]).then(([boardEmails, adminEmails]) => {
        const approverEmails = approvalChain ? boardEmails : (boardEmails.length ? boardEmails : adminEmails);
        sendPreSpendCreatedEmail({
          preSpend: req.toJSON ? req.toJSON() : req,
          requesterName: reqEmployeeRecord?.name || null,
          requesterEmail: reqEmployeeRecord?.email || null,
          approverEmails
        });
      }).catch((err) => console.error('[mail] pre-spend Stage 2 notify failed:', err.message));

      return req;
    }
  }

  // Stage 2. With an approval-matrix chain, the step's role decides. Requests created
  // before the matrix have no chain and use the permission checks below.
  if (approvalChain) {
    if (!(await actorCanDecideStep(approvalChain, req.approvalStep, actor, req.category))) {
      const step = currentStep(approvalChain, req.approvalStep);
      const err = new Error(`Unauthorized: this pre-spend requisition is waiting for ${step ? step.roleLabel : 'an approver'}.`);
      err.statusCode = 403;
      throw err;
    }
    const stepIndex = req.approvalStep + 1;
    if (action === 'approve' && !isChainComplete(approvalChain, stepIndex)) {
      req.approvalStep = stepIndex;
      await req.save({ transaction });
      await PreSpendApproval.create({
        preSpendRequestId: req.id,
        stageId: APPROVAL_STAGE_ID.STAGE_2_REVIEW,
        stepIndex,
        deciderId: deciderEmployeeId,
        deciderRoleId: storableDeciderRoleId(actor?.roleId),
        decisionId: APPROVAL_DECISION_ID.APPROVED,
        comment: actionComment,
        decidedAt: new Date()
      }, { transaction });
      await addAuditLog({
        actorId: deciderEmployeeId,
        action: `Approved Pre-Spend (${deciderRoleLabel})`,
        ref: req.requestCode,
        detail: `${deciderRoleLabel} approved step ${stepIndex} of ${approvalChain.steps.length} for Pre-Spend requisition ${req.requestCode}.`
      }, transaction);
      getStepApproverEmails(currentStep(approvalChain, stepIndex), req.category).then((approverEmails) => {
        sendPreSpendCreatedEmail({
          preSpend: req.toJSON ? req.toJSON() : req,
          requesterName: reqEmployeeRecord?.name || null,
          requesterEmail: reqEmployeeRecord?.email || null,
          approverEmails
        });
      }).catch((err) => console.error('[mail] pre-spend next-step notify failed:', err.message));
      return req;
    }
    return finishRequest({ stageId: APPROVAL_STAGE_ID.STAGE_2_REVIEW, stepIndex, finalAction: action });
  }

  // Stage 2: anyone holding preSpend.stage2.decide (Board, Admin, Super Admin).
  // Pre-Spend Admin only holds worklist.view, so it stays view-only here.
  if (!canDecideStage2) {
    if (canViewWorklist) {
      const err = new Error('View-only access: Pre-Spend Admin cannot decide Stage 2. Pre-Spend requires Board Member approval.');
      err.statusCode = 403;
      throw err;
    }
    const err = new Error('Unauthorized: Only Board Members, Admins, or Super Admins can authorize Stage 2 Pre-Spend requisitions.');
    err.statusCode = 403;
    throw err;
  }

  return finishRequest({ stageId: APPROVAL_STAGE_ID.STAGE_2_REVIEW, stepIndex: null, finalAction: action });
};

export const getPastVendorBySubcategoryService = async (subcategory = '', category = '') => {
  if (!subcategory && !category) return null;

  const where = {};
  if (subcategory) {
    where.subcategory = { [Op.iLike]: `%${subcategory.trim()}%` };
  }
  if (category) {
    where.category = { [Op.iLike]: `%${category.trim()}%` };
  }

  // Find the most recent approved or submitted pre-spend request with vendor information
  const pastReq = await PreSpendRequest.findOne({
    where,
    include: [{ model: PreSpendVendorQuote, as: 'vendorQuotes' }],
    order: [['createdAt', 'DESC']]
  });

  if (!pastReq) return null;

  const quotes = Array.isArray(pastReq.vendorQuotes) ? pastReq.vendorQuotes : [];
  const preferredVendor = quotes.find(v => v.isSelected) || quotes[0] || null;

  if (!preferredVendor) return null;

  const quoteDate = preferredVendor.quoteDate || (pastReq.createdAt ? new Date(pastReq.createdAt).toISOString().split('T')[0] : '');

  return {
    vendorName: preferredVendor.name,
    vendorAmount: Number(preferredVendor.amount || pastReq.estimatedAmount || 0),
    subcategory: pastReq.subcategory || subcategory,
    category: pastReq.category || category,
    quoteDate,
    requestCode: pastReq.requestCode,
    status: pastReq.status
  };
};

