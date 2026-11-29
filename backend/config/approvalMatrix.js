// ────────────────────────────────────────────────────────────────
//  Approval matrix
//
//  One rule per row of the Saint Fox approval matrix. A rule says, for a
//  request type / category / sub category (and an optional condition), which
//  roles approve after the reporting manager (in order, 0 to 3 steps) and
//  which roles are notified once the request is fully approved.
//
//  The reporting manager always approves first, so it is not listed.
//  A rule with an empty `approvers` list means the manager's approval is final.
//
//  Matching: the most specific matching rule wins (see approvalChain.service.js).
//  Rule fields:
//    module     'travel' | 'prespend' | 'cr'
//    category   request category, matched case-insensitively
//    sub        sub category, or '*' for any
//    when       optional predicate over the request context
//    approvers  role keys, in approval order
//    notify     role keys notified when the request is fully approved
// ────────────────────────────────────────────────────────────────
import { ROLE } from './constants.js';

// Role keys used by the rules below, mapped to hot_desk_roles ids.
export const APPROVER_ROLE = Object.freeze({
  BOARD: ROLE.BOARD,
  TRAVEL_APPROVER: ROLE.TRAVEL_APPROVER,
  COST_APPROVER: ROLE.COST_APPROVER,
  IT_ADMIN: ROLE.IT_ADMIN,
  SOC_MANAGER: ROLE.SOC_MANAGER,
  IT_SECURITY_APPROVER: ROLE.IT_SECURITY_APPROVER,
  FINANCE: ROLE.FINANCE,
  // The matrix's "Travel Desk (Travel Manager)" is the existing Travel Desk role,
  // renamed Travel Desk Manager. It books travel after approval.
  TRAVEL_MANAGER: ROLE.TRAVEL_ADMIN
});

export const APPROVER_ROLE_LABEL = Object.freeze({
  BOARD: 'Board',
  TRAVEL_APPROVER: 'Travel Desk Admin',
  COST_APPROVER: 'Cost Approver',
  IT_ADMIN: 'IT Admin',
  SOC_MANAGER: 'SOC Manager',
  IT_SECURITY_APPROVER: 'IT Security Approver',
  FINANCE: 'Finance',
  TRAVEL_MANAGER: 'Travel Desk Manager'
});

const TM = ['TRAVEL_MANAGER'];

// Context fields the conditions read (built by approvalChain.service.js):
//   travel: mode, scope ('domestic' | 'international'), daysBeforeTravel,
//           cabType ('premium' | 'suv' | 'sedan' | 'hatchback'), passengers,
//           trainClass ('premium' for 2A / 1A / Executive Chair Car, else 'standard')
export const APPROVAL_RULES = [
  // ── Travel Booking ──────────────────────────────────────────────
  { id: 'travel-flight-dom-short', module: 'travel', category: 'Flight', sub: 'Domestic', label: 'Flight, Domestic, less than 7 days', when: (c) => c.daysBeforeTravel < 7, approvers: ['BOARD'], notify: TM },
  { id: 'travel-flight-dom-long', module: 'travel', category: 'Flight', sub: 'Domestic', label: 'Flight, Domestic, 7 days or more', when: (c) => c.daysBeforeTravel >= 7, approvers: ['TRAVEL_APPROVER'], notify: TM },
  { id: 'travel-flight-intl', module: 'travel', category: 'Flight', sub: 'International', label: 'Flight, International', approvers: ['BOARD'], notify: TM },

  { id: 'travel-cab-premium', module: 'travel', category: 'Cab', sub: 'Premium cab', label: 'Cab, Premium cab', approvers: ['TRAVEL_APPROVER'], notify: TM },
  { id: 'travel-cab-suv-small', module: 'travel', category: 'Cab', sub: 'Regular SUV', label: 'Cab, Regular SUV, fewer than 3 passengers', when: (c) => c.passengers < 3, approvers: ['TRAVEL_APPROVER'], notify: TM },
  { id: 'travel-cab-suv-large', module: 'travel', category: 'Cab', sub: 'Regular SUV', label: 'Cab, Regular SUV, 3 or more passengers', when: (c) => c.passengers >= 3, approvers: [], notify: TM },
  { id: 'travel-cab-sedan-small', module: 'travel', category: 'Cab', sub: 'Sedan', label: 'Cab, Sedan, fewer than 2 passengers', when: (c) => c.passengers < 2, approvers: ['TRAVEL_APPROVER'], notify: TM },
  { id: 'travel-cab-sedan-large', module: 'travel', category: 'Cab', sub: 'Sedan', label: 'Cab, Sedan, 2 or more passengers', when: (c) => c.passengers >= 2, approvers: [], notify: TM },
  { id: 'travel-cab-hatchback', module: 'travel', category: 'Cab', sub: 'Hatchback', label: 'Cab, Hatchback', approvers: [], notify: TM },

  { id: 'travel-bus', module: 'travel', category: 'Bus', sub: '*', label: 'Bus', approvers: [], notify: TM },
  { id: 'travel-train-premium', module: 'travel', category: 'Train', sub: '2AC / Executive Chair Car', label: 'Train, 2AC or Executive Chair Car', approvers: ['TRAVEL_APPROVER'], notify: TM },
  { id: 'travel-train', module: 'travel', category: 'Train', sub: '*', label: 'Train', approvers: [], notify: TM },
  { id: 'travel-hotel', module: 'travel', category: 'Hotel Room', sub: '*', label: 'Hotel Room', approvers: [], notify: TM },

  // ── Pre-spend Request ───────────────────────────────────────────
  { id: 'ps-it-hardware', module: 'prespend', category: 'IT Hardware', sub: '*', label: 'IT Hardware', approvers: ['COST_APPROVER'], notify: [] },
  { id: 'ps-software', module: 'prespend', category: 'Software & SaaS', sub: '*', label: 'Software & SaaS', approvers: ['COST_APPROVER'], notify: [] },
  { id: 'ps-services', module: 'prespend', category: 'Professional Services', sub: '*', label: 'Professional Services', approvers: ['COST_APPROVER'], notify: [] },
  { id: 'ps-marketing', module: 'prespend', category: 'Marketing & Event', sub: '*', label: 'Marketing & Event', approvers: ['COST_APPROVER', 'BOARD'], notify: ['FINANCE'] },
  { id: 'ps-facilities', module: 'prespend', category: 'Facilities & Housekeeping', sub: '*', label: 'Facilities & HK', approvers: ['COST_APPROVER'], notify: [] },
  // Not in the sheet: Other Emergency Expenses gets the same financial control as Marketing & Event.
  { id: 'ps-emergency', module: 'prespend', category: 'Other Emergency Expenses', sub: '*', label: 'Other Emergency Expenses', approvers: ['COST_APPROVER', 'BOARD'], notify: [] },
  { id: 'ps-welfare-gift', module: 'prespend', category: 'Employee Welfare', sub: 'Festival Gift', label: 'Employee Welfare, Festival Gift', approvers: ['COST_APPROVER', 'BOARD'], notify: [] },
  { id: 'ps-welfare', module: 'prespend', category: 'Employee Welfare', sub: '*', label: 'Employee Welfare', approvers: ['COST_APPROVER'], notify: [] },

  // ── Change Request ──────────────────────────────────────────────
  { id: 'cr-asset-new', module: 'cr', category: 'IT Asset', sub: 'New Procurement', label: 'IT Asset, New Procurement', approvers: ['COST_APPROVER'], notify: [] },
  { id: 'cr-asset-replace', module: 'cr', category: 'IT Asset', sub: 'Replacement for Employee', label: 'IT Asset, Replacement for Employee', approvers: ['IT_ADMIN'], notify: [] },
  { id: 'cr-asset-repair', module: 'cr', category: 'IT Asset', sub: 'Repair', label: 'IT Asset, Repair', approvers: ['IT_ADMIN', 'COST_APPROVER'], notify: [] },
  { id: 'cr-asset-scrap', module: 'cr', category: 'IT Asset', sub: 'Scrap', label: 'IT Asset, Scrap', approvers: ['IT_ADMIN', 'COST_APPROVER', 'BOARD'], notify: [] },
  // Not in the sheet: software and licence requests, hardware allotment/returns, other access and security tools.
  { id: 'cr-asset-license', module: 'cr', category: 'IT Asset', sub: 'License', label: 'IT Asset, Software licence procure or renew', approvers: ['COST_APPROVER'], notify: [] },
  { id: 'cr-asset-software', module: 'cr', category: 'IT Asset', sub: 'Software Install', label: 'IT Asset, Software install or upgrade', approvers: ['IT_ADMIN'], notify: [] },
  { id: 'cr-asset-other', module: 'cr', category: 'IT Asset', sub: 'Other IT Asset', label: 'IT Asset, Allotment, return or other', approvers: ['IT_ADMIN'], notify: [] },
  { id: 'cr-o365', module: 'cr', category: 'O365', sub: '*', label: 'O365', approvers: ['IT_ADMIN'], notify: [] },
  { id: 'cr-access-app', module: 'cr', category: 'Access & Security', sub: 'Application Access', label: 'Access & Security, Application Access', approvers: ['IT_SECURITY_APPROVER'], notify: ['IT_ADMIN'] },
  { id: 'cr-access-soc', module: 'cr', category: 'Access & Security', sub: 'Physical Access', label: 'Access & Security, Physical Access, SOC or Private SOC', when: (c) => c.gate === 'soc', approvers: ['SOC_MANAGER'], notify: ['IT_ADMIN'] },
  { id: 'cr-access-gates', module: 'cr', category: 'Access & Security', sub: 'Physical Access', label: 'Access & Security, Physical Access, other gates', approvers: [], notify: ['IT_ADMIN'] },
  { id: 'cr-access-other', module: 'cr', category: 'Access & Security', sub: 'Other Access', label: 'Access & Security, Other access requests', approvers: ['IT_SECURITY_APPROVER'], notify: ['IT_ADMIN'] },
  { id: 'cr-security-tools', module: 'cr', category: 'Security Tools & Policies', sub: '*', label: 'Security Tools & Policies', approvers: ['IT_SECURITY_APPROVER'], notify: ['IT_ADMIN'] },
  { id: 'cr-network', module: 'cr', category: 'Network, Server & IT', sub: '*', label: 'Network, Server & IT', approvers: ['IT_SECURITY_APPROVER'], notify: ['IT_ADMIN'] }
];
