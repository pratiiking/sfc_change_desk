import { Op } from 'sequelize';
import { APPROVAL_STAGE, isManagerReviewStage, isStage2ReviewStage, initialApprovalState, storableDeciderRoleId } from '../config/approvalWorkflow.js';
import { TravelRequest } from '../models/TravelRequest.js';
import { TravelApproval, Role, ApprovalDecision, ApprovalStage, APPROVAL_DECISION_ID, APPROVAL_STAGE_ID } from '../models/index.js';
import { Employee } from '../models/Employee.js';
import { ROLE } from '../config/constants.js';
import { sequelize, getNextRequestCode } from '../config/database.js';
import { getTravelDeskApproverEmails, getTravelAdminEmails, getBoardMemberEmails } from './userManagement.service.js';
import {
  sendTravelCreatedEmail,
  sendTravelDecisionEmail,
  sendManagerRejectionEmail,
  sendMail
} from './mail.service.js';
import { enqueueNotification } from './notificationQueue.service.js';
import { buildDateFilterClause } from '../utils/dateFilterUtils.js';
import { addAuditLog } from './auditLog.service.js';
import {
  buildTravelContext, resolveChain, currentStep, isChainComplete, actorMatchesStep,
  getStepApproverEmails, getNotifyEmails, actorCanDecideStep
} from './approvalChain.service.js';

export const generateTravelCode = async (_tx = null) => {
  return await getNextRequestCode('TR', _tx);
};

// Every one of these keys (camelCase or the raw form-label variant) is
// already extracted onto a real column below -- storing them again inside
// bookingDetails duplicated the exact same value in two places. Only the
// genuinely mode-specific extras (airline preference, department/cost
// centre, cab type, multi-city legs, etc.) belong in the JSONB blob.
const BOOKING_DETAILS_REDUNDANT_KEYS = [
  'travelMode', 'category',
  'purpose', 'Purpose of visit',
  'tripType', 'Trip type', 'Journey type',
  'travelClass', 'Travel class', 'Bus type', 'Room type',
  'fromLocation', 'From', 'From station', 'Pickup location',
  'toLocation', 'To', 'To station', 'Final drop location', 'City / Location',
  'departureDate', 'Date of travel', 'Date of journey', 'Check-in date',
  'returnDate', 'Return / onward date', 'Return date', 'Check-out date',
  'preferredTimeSlot', 'Preferred departure time', 'Preferred time slot', 'Pickup time',
  'managerEmail', 'Manager',
  'certified', 'policyCertified', 'isShortNotice'
];

const stripRedundantBookingDetails = (raw) => {
  if (!raw || typeof raw !== 'object') return {};
  const cleaned = { ...raw };
  for (const key of BOOKING_DETAILS_REDUNDANT_KEYS) delete cleaned[key];
  return cleaned;
};

// The single place that answers "which employees.emp_id is this email?" --
// used everywhere we need to know who the currently acting person is in
// employee-directory terms, since there is no stored requesterId/login-
// identity column on travel_requests anymore.
const resolveEmployeeIdByEmail = async (email) => {
  const trimmed = (email || '').trim().toLowerCase();
  if (!trimmed) return null;
  const emp = await Employee.findOne({
    where: sequelize.where(sequelize.fn('LOWER', sequelize.col('email')), trimmed),
    attributes: ['empId']
  });
  return emp?.empId || null;
};

export const createTravelService = async (data, user) => {
  const requestCode = await generateTravelCode();
  const departureDate = data.departureDate || data['Date of travel'] || data['Date of journey'] || data['Check-in date'] || null;
  const travelMode = data.travelMode || data.category || 'Flight';
  const isFlight = travelMode.toLowerCase() === 'flight' || travelMode.toLowerCase() === 'flights';
  const isCab = travelMode.toLowerCase() === 'cab' || travelMode.toLowerCase() === 'cabs';

  // Determine if Board Approval is required:
  let isShortNotice = Boolean(data.isShortNotice);
  if (isFlight) {
    const flightClass = String(data.travelClass || data['Travel class'] || data.bookingDetails?.['Travel class'] || 'Economy').toLowerCase();
    if (flightClass.includes('premium') || flightClass.includes('business')) {
      isShortNotice = true;
    } else if (departureDate && !isShortNotice) {
      const depTime = new Date(departureDate).getTime();
      const nowTime = new Date().getTime();
      const diffDays = (depTime - nowTime) / (1000 * 60 * 60 * 24);
      if (diffDays < 7) {
        isShortNotice = true;
      }
    }
  }

  if (isCab) {
    const bookingDetails = data.bookingDetails || data.drafts || data || {};
    const passengers = parseInt(bookingDetails['Number of passengers'] || data.passengers || data['Number of passengers'] || '1', 10) || 1;
    const cabTypeStr = String(data.travelClass || bookingDetails['Cab type'] || data['Cab type'] || 'Hatchback').toLowerCase();

    if (cabTypeStr.includes('premium') || cabTypeStr.includes('innova')) {
      isShortNotice = true;
    } else if (cabTypeStr.includes('suv') || cabTypeStr.includes('ertiga')) {
      if (passengers < 3) {
        isShortNotice = true;
      }
    } else if (cabTypeStr.includes('sedan') || cabTypeStr.includes('dzire') || cabTypeStr.includes('aura')) {
      if (passengers < 2) {
        isShortNotice = true;
      }
    }
  }

  const travellerEmailInput = (user?.email || '').trim();
  const empRecord = travellerEmailInput
    ? await Employee.findOne({ where: sequelize.where(sequelize.fn('LOWER', sequelize.col('email')), travellerEmailInput.toLowerCase()) })
    : null;
  if (!empRecord) {
    const err = new Error('Unable to resolve your employee record. A Travel request cannot be created without a valid employee identity.');
    err.statusCode = 400;
    throw err;
  }
  const employeeId = empRecord.empId;

  let validManagerId = null;
  const managerEmailInput = data.managerEmail || data.Manager ? String(data.managerEmail || data.Manager).trim() : '';

  if (managerEmailInput) {
    if (managerEmailInput.toLowerCase() === travellerEmailInput.toLowerCase()) {
      const err = new Error('You cannot name yourself as the reporting manager for your own Travel request.');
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

  // Approval matrix: who approves after the manager. null (no matrix rule) keeps the legacy flow.
  const approvalChain = resolveChain('travel', buildTravelContext({ ...data, travelMode, departureDate }));
  if (approvalChain) isShortNotice = approvalChain.steps.some((st) => st.roleKey === 'BOARD');

  const created = await TravelRequest.create({
    requestCode,
    employeeId,
    managerId: validManagerId,
    approvalChain,
    approvalStep: 0,
    travelMode,
    purpose: data.purpose || data['Purpose of visit'] || '',
    tripType: data.tripType || data['Trip type'] || data['Journey type'] || '',
    travelClass: data.travelClass || data['Travel class'] || data['Bus type'] || data['Room type'] || '',
    fromLocation: data.fromLocation || data.From || data['From station'] || data['Pickup location'] || '',
    toLocation: data.toLocation || data.To || data['To station'] || data['Final drop location'] || data['City / Location'] || '',
    departureDate,
    returnDate: data.returnDate || data['Return / onward date'] || data['Return date'] || data['Check-out date'] || null,
    preferredTimeSlot: data.preferredTimeSlot || data['Preferred departure time'] || data['Preferred time slot'] || data['Pickup time'] || '',
    isShortNotice,
    bookingDetails: stripRedundantBookingDetails(data.bookingDetails || data.drafts || data),
    policyCertified: Boolean(data.certified || data.policyCertified),
    ...initialApprovalState(),
    status: 'Pending Approval'
  });

  await addAuditLog({
    actorId: empRecord.empId,
    action: 'Created Travel Reservation',
    ref: requestCode,
    detail: `Submitted Travel request ${requestCode} for ${empRecord.name} (${created.travelMode}: ${created.fromLocation || 'Origin'} → ${created.toLocation || 'Destination'}) for Manager review.`
  });

  // Enqueue initial Stage 1 Manager Invitation
  if (validManagerId) {
    const mgrRecord = await Employee.findOne({ where: { empId: validManagerId }, attributes: ['email'] });
    if (mgrRecord?.email) {
      enqueueNotification({
        module: 'travel',
        requestId: created.id,
        approvalCycle: created.approvalCycle,
        jobType: 'manager_invitation',
        recipientEmail: mgrRecord.email
      }).catch((err) => console.error('[mail] Queue travel manager invite failed:', err.message));
    }
  }

  return created;
};

export const getTravelRequestsService = async ({ user, userId, isWorklist = false, isOrgWorklist = false, organizationScope = false, status, searchQuery, dateFilter, startDate, endDate, page = 1, limit = 10 }) => {
  const where = {};
  const andConditions = [];
  const currentUserId = user?.userKey || user?.id || userId || '';
  const currentUserEmail = (user?.email || '').toLowerCase().trim();
  const isOrgView = isOrgWorklist || organizationScope;

  const myEmployeeId = currentUserEmail ? await resolveEmployeeIdByEmail(currentUserEmail) : null;

  // Same authority check handleTravelActionWithinTransaction enforces for the
  // real action -- computed once here and reused for both the per-item canAct
  // below and the aggregate actionableCount further down, so the Worklist
  // button's visibility can never drift from what the backend actually allows.
  const userPermissions = Array.isArray(user?.permissions) ? user.permissions : [];
  const canDecideStage1 = userPermissions.includes('travel.stage1.decide');
  const canDecideStage2Standard = userPermissions.includes('travel.stage2.decide.standard');
  const canDecideStage2ShortNotice = userPermissions.includes('travel.stage2.decide.shortNotice');
  const canViewWorklist = userPermissions.includes('travel.worklist.view');

  // 1. My Dashboard View (not worklist and not organization scope): Only requests raised by the logged-in user
  if (!isWorklist && !isOrgView && currentUserId) {
    andConditions.push({ employeeId: myEmployeeId || '__no_match__' });
  }

  if (status && status !== 'All') {
    if (status.toLowerCase() === 'pending') {
      where.status = { [Op.iLike]: '%Pending%' };
    } else if (status.toLowerCase() === 'approved') {
      where.status = { [Op.or]: [{ [Op.iLike]: '%Approved%' }, { [Op.iLike]: '%Booked%' }, { [Op.iLike]: '%Ticketed%' }] };
    } else if (status.toLowerCase() === 'rejected') {
      where.status = { [Op.iLike]: '%Rejected%' };
    } else if (status.toLowerCase() === 'implemented' || status.toLowerCase() === 'completed') {
      where.status = { [Op.or]: [{ [Op.iLike]: '%Completed%' }, { [Op.iLike]: '%Booked%' }, { [Op.iLike]: '%Ticketed%' }] };
    } else {
      where.status = { [Op.iLike]: `%${status}%` };
    }
  }

  if (searchQuery) {
    andConditions.push({
      [Op.or]: [
        { requestCode: { [Op.iLike]: `%${searchQuery}%` } },
        { '$employeeRecord.name$': { [Op.iLike]: `%${searchQuery}%` } },
        { travelMode: { [Op.iLike]: `%${searchQuery}%` } },
        { purpose: { [Op.iLike]: `%${searchQuery}%` } },
        { fromLocation: { [Op.iLike]: `%${searchQuery}%` } },
        { toLocation: { [Op.iLike]: `%${searchQuery}%` } }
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
  const { rows, count } = await TravelRequest.findAndCountAll({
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

  // approvalRecords is hasMany -- fetched separately for just this page's
  // rows, rather than joined into the paginated query above, since a hasMany
  // join combined with LIMIT/OFFSET (needed for the $employeeRecord.name$
  // search filter above) would corrupt pagination.
  const pageIds = rows.map((r) => r.id);
  const approvalsByRequest = pageIds.length > 0
    ? await TravelApproval.findAll({
        where: { travelRequestId: { [Op.in]: pageIds } },
        include: [
          { model: Employee, as: 'decider' },
          { model: Role, as: 'deciderRoleRecord' },
          { model: ApprovalDecision, as: 'decisionRecord' }
        ],
        order: [['decidedAt', 'ASC']]
      })
    : [];
  const approvalMap = new Map();
  approvalsByRequest.forEach((a) => {
    if (!approvalMap.has(a.travelRequestId)) approvalMap.set(a.travelRequestId, []);
    approvalMap.get(a.travelRequestId).push(a);
  });

  // Calculate high-level summary counts strictly within the scoped where (respecting dateClause without restricting by status filter)
  const scopedWhere = {};
  if (dateClause) {
    scopedWhere[Op.and] = [dateClause];
  }
  if (!isWorklist && !isOrgView && currentUserId) {
    scopedWhere.employeeId = myEmployeeId || '__no_match__';
  }

  const allItems = await TravelRequest.findAll({ where: scopedWhere, attributes: ['status', 'travelMode'] });

  let pending = 0;
  let approved = 0;
  let rejected = 0;

  const modeCounts = {};
  allItems.forEach(item => {
    const s = (item.status || '').toLowerCase();
    if (s.includes('pending')) pending++;
    else if (s.includes('approved') || s.includes('booked') || s.includes('ticketed')) approved++;
    else if (s.includes('rejected')) rejected++;

    const m = item.travelMode || 'Flight';
    modeCounts[m] = (modeCounts[m] || 0) + 1;
  });

  const formattedItems = rows.map(r => {
    const approvals = approvalMap.get(r.id) || [];
    const lastApproval = approvals[approvals.length - 1] || null;
    const approvedRecord = approvals.find(a => a.decisionRecord?.code === 'Approved');
    const rejectedRecord = approvals.find(a => a.decisionRecord?.code === 'Rejected');
    const fmtDate = (d) => d ? new Date(d).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : null;

    const isSelfItem = Boolean(myEmployeeId && r.employeeId === myEmployeeId);
    const isStage1Item = isManagerReviewStage(r.approvalStage);
    const isAssignedManager = Boolean(r.managerEmail && currentUserEmail && r.managerEmail.toLowerCase() === currentUserEmail);
    const isPendingItem = (r.status || '').toLowerCase().includes('pending');
    const canAct = isWorklist && isPendingItem && !isSelfItem && (
      isStage1Item
        ? (isAssignedManager || canDecideStage1)
        : r.approvalChain
          ? actorMatchesStep(r.approvalChain, r.approvalStep, user)
        : r.isShortNotice
          ? canDecideStage2ShortNotice // short-notice/premium requires Board-level authorization
          : (canDecideStage2Standard || canDecideStage2ShortNotice)
    );

    const canBook = isWorklist && r.status === 'Approved' && !isSelfItem && canBookTravel(user);

    return {
      id: r.id,
      canAct,
      canBook,
      requestCode: r.requestCode,
      travellerName: r.travellerName,
      travellerEmail: r.travellerEmail,
      // There is no dedicated department column -- it's one of the
      // mode-specific extras that only ever lived inside bookingDetails.
      department: r.bookingDetails?.['Department / Cost Centre'] || r.bookingDetails?.department || null,
      travelMode: r.travelMode,
      category: r.travelMode,
      title: `${r.travelMode}: ${r.fromLocation || ''} → ${r.toLocation || ''}`,
      purpose: r.purpose,
      tripType: r.tripType,
      travelClass: r.travelClass,
      fromLocation: r.fromLocation,
      toLocation: r.toLocation,
      departureDate: r.departureDate,
      returnDate: r.returnDate,
      preferredTimeSlot: r.preferredTimeSlot,
      isShortNotice: r.isShortNotice,
      approvalChain: r.approvalChain || null,
      approvalStep: r.approvalStep || 0,
      currentApprover: r.approvalChain && !isManagerReviewStage(r.approvalStage) ? (currentStep(r.approvalChain, r.approvalStep)?.roleLabel || null) : null,
      bookingDetails: r.bookingDetails || {},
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
      createdAt: r.createdAt,
      submittedAt: r.createdAt
    };
  });

  return {
    data: formattedItems,
    items: formattedItems,
    total: count,
    totalPages: Math.ceil(count / safeLimit) || 1,
    currentPage: safePage,
    metrics: {
      total: allItems.length,
      pending,
      approved,
      rejected
    },
    categories: Object.entries(modeCounts).map(([mode, cnt]) => ({
      category: mode,
      label: mode,
      count: cnt,
      percentage: allItems.length > 0 ? Math.round((cnt / allItems.length) * 100) : 0
    })),
    statusBreakdown: [
      { status: 'Pending', label: 'Pending Approvals', count: pending },
      { status: 'Approved', label: 'Approved / Booked', count: approved },
      { status: 'Rejected', label: 'Rejected', count: rejected }
    ],
    statusCounts: {
      All: allItems.length,
      Pending: pending,
      Approved: approved,
      Rejected: rejected
    },
    actionableCount: await (async () => {
      const awaitingBooking = isWorklist && canBookTravel(user)
        ? await TravelRequest.count({ where: { status: 'Approved', ...(myEmployeeId ? { employeeId: { [Op.ne]: myEmployeeId } } : {}) } })
        : 0;
      return awaitingBooking + await (async () => {
      // Over the FULL matching set, not just the current page, so it doesn't
      // silently undercount past the page size.
      if (!isWorklist) return 0;

      if (!canViewWorklist) {
        if (currentUserEmail) {
          const managerWhere = {
            status: { [Op.iLike]: '%Pending%' },
            '$managerRecord.email$': { [Op.iLike]: currentUserEmail }
          };
          const exclusions = [];
          if (myEmployeeId) exclusions.push({ employeeId: { [Op.ne]: myEmployeeId } });
          if (exclusions.length > 0) managerWhere[Op.and] = exclusions;
          return TravelRequest.count({
            where: managerWhere,
            include: [{ model: Employee, as: 'managerRecord', attributes: [] }]
          });
        }
        return 0;
      }

      const exclusions = [];
      if (myEmployeeId) exclusions.push({ employeeId: { [Op.ne]: myEmployeeId } });

      const actionableWhere = { status: { [Op.iLike]: '%Pending%' } };
      if (exclusions.length > 0) actionableWhere[Op.and] = exclusions;

      // Requests with an approval-matrix chain are actionable only by the role of the
      // step awaiting a decision; older requests keep the permission-based rule.
      const pendingRows = await TravelRequest.findAll({
        where: actionableWhere,
        attributes: ['approvalStage', 'approvalChain', 'approvalStep', 'isShortNotice']
      });
      return pendingRows.filter((r) => {
        if (isManagerReviewStage(r.approvalStage)) return canDecideStage1;
        if (r.approvalChain) return actorMatchesStep(r.approvalChain, r.approvalStep, user);
        return canDecideStage2ShortNotice || !r.isShortNotice;
      }).length;
      })();
    })()
  };
};

// Booking: once a request is fully approved the Travel Desk Manager books it and marks it Booked.
// Only the Travel Desk Manager role (and Super Admin) may do this.
export const canBookTravel = (actor) => Boolean(actor?.isSuperAdmin || actor?.roleId === ROLE.TRAVEL_ADMIN);

const bookTravelRequest = async ({ req, actionComment, actor, transaction }) => {
  if (!canBookTravel(actor)) {
    const err = new Error('Unauthorized: only the Travel Desk Manager can mark a travel request as Booked.');
    err.statusCode = 403;
    throw err;
  }
  if (req.status !== 'Approved') {
    const err = new Error(req.status === 'Booked'
      ? 'This travel request is already marked as Booked.'
      : `Only an approved travel request can be booked (current status: ${req.status}).`);
    err.statusCode = req.status === 'Booked' ? 409 : 400;
    throw err;
  }
  const [requester, bookerEmpId] = await Promise.all([
    Employee.findOne({ where: { empId: req.employeeId }, attributes: ['name', 'email'] }),
    actor?.employeeBusinessId || resolveEmployeeIdByEmail(actor?.email)
  ]);
  if (!bookerEmpId) {
    const err = new Error('Unable to resolve your employee record. Cannot record this booking.');
    err.statusCode = 400;
    throw err;
  }
  if (String(bookerEmpId) === String(req.employeeId)) {
    const err = new Error('Separation of duties violation: you cannot book your own travel request.');
    err.statusCode = 403;
    throw err;
  }

  req.status = 'Booked';
  req.bookingDetails = {
    ...(req.bookingDetails || {}),
    booking: {
      reference: actionComment,
      bookedBy: actor?.displayName || actor?.name || actor?.email || 'Travel Desk',
      bookedByEmail: actor?.email || null,
      bookedAt: new Date().toISOString()
    }
  };
  if (typeof req.changed === 'function') req.changed('bookingDetails', true);
  await req.save({ transaction });

  await addAuditLog({
    actorId: bookerEmpId,
    action: 'Booked Travel',
    ref: req.requestCode,
    detail: `Travel Desk booked Travel request ${req.requestCode}. Booking details: "${actionComment}"`
  }, transaction);

  if (requester?.email) {
    sendMail({
      to: requester.email,
      includeSuperAdmins: false,
      subject: `Booked: Travel Booking Request ${req.requestCode}`,
      text: `Hi ${requester.name || ''},\n\nYour travel request ${req.requestCode} (${req.travelMode}: ${req.fromLocation || ''} to ${req.toLocation || ''}) has been booked by the Travel Desk.\n\nBooking details: ${actionComment}\n`
    }).catch((err) => console.error('[mail] travel booked notice failed:', err.message));
  }
  return req;
};

export const handleTravelActionService = async ({ id, action, comment, actor }) => {
  const actionComment = (comment || '').trim();
  if (!actionComment) {
    const err = new Error(`A non-empty comment is required to ${action} this Travel request.`);
    err.statusCode = 400;
    throw err;
  }

  return sequelize.transaction(async (transaction) => {
    return handleTravelActionWithinTransaction({ id, action, actionComment, actor, transaction });
  });
};

const handleTravelActionWithinTransaction = async ({ id, action, actionComment, actor, transaction }) => {
  // Row-locked read: a concurrent decision on the same request blocks here until the
  // first transaction commits, then sees the now-updated status and is rejected below
  // instead of silently overwriting the first reviewer's decision.
  const req = await TravelRequest.findByPk(id, { transaction, lock: transaction.LOCK.UPDATE });
  if (!req) {
    const err = new Error(`Travel request ${id} not found`);
    err.statusCode = 404;
    throw err;
  }

  if (action === 'book') {
    return bookTravelRequest({ req, actionComment, actor, transaction });
  }

  if (['Approved', 'Rejected', 'Booked'].includes(req.status)) {
    const err = new Error(`This travel request has already been ${req.status.toLowerCase()} by another reviewer.`);
    err.statusCode = 409;
    throw err;
  }

  // Authorization Check -- driven by hot_desk_roles.authority, not role IDs/names.
  const actorPermissions = Array.isArray(actor?.permissions) ? actor.permissions : [];
  const canDecideStage1 = actorPermissions.includes('travel.stage1.decide');
  const canDecideStage2Standard = actorPermissions.includes('travel.stage2.decide.standard');
  const canDecideStage2ShortNotice = actorPermissions.includes('travel.stage2.decide.shortNotice');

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
    const err = new Error('Separation of duties violation: You cannot approve or reject your own travel request.');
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

    await TravelApproval.create({
      travelRequestId: req.id,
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
      action: finalAction === 'approve' ? 'Approved Travel' : 'Rejected Travel',
      ref: req.requestCode,
      detail: `${deciderRoleLabel} ${finalAction === 'approve' ? 'approved' : 'rejected'} Travel request ${req.requestCode}: "${actionComment || 'No comment'}"`
    }, transaction);

    // Notify Traveller, Travel Admin, and Finance (FINANCE_NOTIFICATION_EMAIL if set)
    Promise.all([
      approvalChain ? Promise.resolve([]) : getTravelAdminEmails(),
      // Matrix notification: the roles told once a request is fully approved (Travel Desk Manager).
      approvalChain && finalAction === 'approve' ? getNotifyEmails(approvalChain) : Promise.resolve([])
    ]).then(([adminEmails, notifyEmails]) => {
      const financeEmail = !approvalChain && process.env.FINANCE_NOTIFICATION_EMAIL ? [process.env.FINANCE_NOTIFICATION_EMAIL] : [];
      if (!approvalChain && !process.env.FINANCE_NOTIFICATION_EMAIL) {
        console.warn('[mail] FINANCE_NOTIFICATION_EMAIL is unset in backend environment. Continuing without finance copy.');
      }
      const ccRecipients = Array.from(new Set([...adminEmails, ...financeEmail, ...notifyEmails])).filter(Boolean);

      sendTravelDecisionEmail({
        travelReq: {
          ...(req.toJSON ? req.toJSON() : req),
          travellerEmail: reqEmployeeRecord?.email || null,
          travellerName: reqEmployeeRecord?.name || null,
          managerEmail: reqManagerRecord?.email || null,
          managerName: reqManagerRecord?.name || null
        },
        action: finalAction,
        comment: actionComment,
        deciderName: actor?.displayName || actor?.name || actor?.email || 'Approver',
        deciderRole: deciderRoleLabel,
        cc: ccRecipients
      }).catch((err) => console.error('[mail] travel decision email failed:', err.message));
    }).catch((err) => console.error('[mail] Stage 2 travel decision notify error:', err.message));

    return req;

  };

  const isStage1 = isManagerReviewStage(req.approvalStage);
  const isStage2 = isStage2ReviewStage(req.approvalStage, req.status, 'Pending Approval');

  if (isStage1) {
    // Stage 1: Reporting Manager Review
    const managerEmailLower = (reqManagerRecord?.email || '').toLowerCase().trim();
    const isAssignedManager = Boolean(managerEmailLower && actorEmail && managerEmailLower === actorEmail);

    if (!isAssignedManager && !canDecideStage1) {
      const err = new Error('Unauthorized: This travel request is awaiting approval from the assigned reporting manager.');
      err.statusCode = 403;
      throw err;
    }

    if (action === 'reject') {
      req.status = 'Rejected';
      req.approvalStage = APPROVAL_STAGE.REJECTED;
      await req.save({ transaction });

      await TravelApproval.create({
        travelRequestId: req.id,
        stageId: APPROVAL_STAGE_ID.MANAGER_REVIEW,
        deciderId: deciderEmployeeId,
        deciderRoleId: storableDeciderRoleId(actor?.roleId),
        decisionId: APPROVAL_DECISION_ID.REJECTED,
        comment: actionComment,
        decidedAt: new Date()
      }, { transaction });

      sendManagerRejectionEmail({
        module: 'travel',
        requestCode: req.requestCode,
        title: `${req.fromLocation} → ${req.toLocation}`,
        requesterEmail: reqEmployeeRecord?.email || null,
        requesterName: reqEmployeeRecord?.name || null,
        managerName: actor?.displayName || actor?.name || 'Manager',
        managerEmail: actor?.email,
        comment: actionComment
      }).catch((err) => console.error('[mail] travel manager rejection notify failed:', err.message));

      await addAuditLog({
        actorId: deciderEmployeeId,
        action: 'Rejected Travel (Manager)',
        ref: req.requestCode,
        detail: `Reporting Manager rejected Travel request ${req.requestCode}: "${actionComment || 'No comment'}"`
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

      await TravelApproval.create({
        travelRequestId: req.id,
        stageId: APPROVAL_STAGE_ID.MANAGER_REVIEW,
        deciderId: deciderEmployeeId,
        deciderRoleId: storableDeciderRoleId(actor?.roleId),
        decisionId: APPROVAL_DECISION_ID.APPROVED,
        comment: actionComment,
        decidedAt: new Date()
      }, { transaction });

      await addAuditLog({
        actorId: deciderEmployeeId,
        action: 'Approved Travel (Manager)',
        ref: req.requestCode,
        detail: `Reporting Manager approved Travel request ${req.requestCode} and forwarded to Travel Desk.`
      }, transaction);

      // Notify the holders of the first approval step (or the legacy Stage 2 approvers)
      (approvalChain
        ? getStepApproverEmails(currentStep(approvalChain, 0))
        : getTravelDeskApproverEmails(req.isShortNotice)
      ).then((approverEmails) => {
        sendTravelCreatedEmail({
          travelReq: req.toJSON ? req.toJSON() : req,
          requesterName: reqEmployeeRecord?.name || null,
          requesterEmail: reqEmployeeRecord?.email || null,
          approverEmails,
          isShortNotice: req.isShortNotice
        });
      }).catch((err) => console.error('[mail] travel Stage 2 notify failed:', err.message));

      return req;
    }
  }

  // Stage 2. With an approval-matrix chain, the step's role decides. Requests created
  // before the matrix have no chain and use the permission checks below.
  if (approvalChain) {
    if (!(await actorCanDecideStep(approvalChain, req.approvalStep, actor))) {
      const step = currentStep(approvalChain, req.approvalStep);
      const err = new Error(`Unauthorized: this travel request is waiting for ${step ? step.roleLabel : 'an approver'}.`);
      err.statusCode = 403;
      throw err;
    }
    const stepIndex = req.approvalStep + 1;
    if (action === 'approve' && !isChainComplete(approvalChain, stepIndex)) {
      req.approvalStep = stepIndex;
      await req.save({ transaction });
      await TravelApproval.create({
        travelRequestId: req.id,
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
        action: 'Approved Travel (Step)',
        ref: req.requestCode,
        detail: `${deciderRoleLabel} approved step ${stepIndex} of ${approvalChain.steps.length} for Travel request ${req.requestCode}.`
      }, transaction);
      getStepApproverEmails(currentStep(approvalChain, stepIndex)).then((approverEmails) => {
        sendTravelCreatedEmail({
          travelReq: req.toJSON ? req.toJSON() : req,
          requesterName: reqEmployeeRecord?.name || null,
          requesterEmail: reqEmployeeRecord?.email || null,
          approverEmails,
          isShortNotice: req.isShortNotice
        });
      }).catch((err) => console.error('[mail] travel next-step notify failed:', err.message));
      return req;
    }
    return finishRequest({ stageId: APPROVAL_STAGE_ID.STAGE_2_REVIEW, stepIndex: stepIndex, finalAction: action });
  }

  // Stage 2: gated by travel.stage2.decide.standard / .shortNotice.
  if (req.isShortNotice) {
    if (!canDecideStage2ShortNotice) {
      const err = new Error('This booking requires Board authorization (Premium/Business class or short-notice booking).');
      err.statusCode = 403;
      throw err;
    }
  } else {
    if (!canDecideStage2Standard && !canDecideStage2ShortNotice) {
      const err = new Error('Unauthorized: Only Travel Admins, Admins, or Board Members can decide Stage 2 travel requests.');
      err.statusCode = 403;
      throw err;
    }
  }

  return finishRequest({ stageId: APPROVAL_STAGE_ID.STAGE_2_REVIEW, stepIndex: null, finalAction: action });
};
