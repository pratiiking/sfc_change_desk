import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTravelContext, buildPreSpendContext, buildChangeRequestContext, resolveChain
} from '../services/approvalChain.core.js';

const NOW = new Date('2026-11-29T10:00:00Z');
const day = (n) => new Date(NOW.getTime() + n * 86_400_000).toISOString().slice(0, 10);
const roles = (chain) => chain.steps.map((s) => s.roleKey);
const notify = (chain) => chain.notify.map((n) => n.roleKey);
const travel = (data) => resolveChain('travel', buildTravelContext(data, NOW));

test('flight domestic under 7 days goes to Board', () => {
  const c = travel({ travelMode: 'Flight', 'Flight type': 'Domestic', departureDate: day(3) });
  assert.deepEqual(roles(c), ['BOARD']);
  assert.deepEqual(notify(c), ['TRAVEL_MANAGER']);
});
test('flight domestic 7 days or more goes to Travel Approver', () => {
  assert.deepEqual(roles(travel({ travelMode: 'Flight', 'Flight type': 'Domestic', departureDate: day(7) })), ['TRAVEL_APPROVER']);
  assert.deepEqual(roles(travel({ travelMode: 'Flight', 'Flight type': 'Domestic', departureDate: day(20) })), ['TRAVEL_APPROVER']);
});
test('flight international always goes to Board', () => {
  assert.deepEqual(roles(travel({ travelMode: 'Flight', 'Flight type': 'International', departureDate: day(40) })), ['BOARD']);
});
test('flight with no scope is treated as domestic', () => {
  assert.deepEqual(roles(travel({ travelMode: 'Flight', departureDate: day(30) })), ['TRAVEL_APPROVER']);
});

const cab = (type, pax) => travel({ travelMode: 'Cab', 'Journey type': 'Inter-city', 'Cab type': type, 'Number of passengers': String(pax) });
test('intercity cab rules', () => {
  assert.deepEqual(roles(cab('Premium (Innova, etc.)', 4)), ['TRAVEL_APPROVER']);
  assert.deepEqual(roles(cab('SUV (Ertiga, etc.)', 2)), ['TRAVEL_APPROVER']);
  assert.deepEqual(roles(cab('SUV (Ertiga, etc.)', 3)), []);
  assert.deepEqual(roles(cab('Sedan (Dzire, Aura, etc.)', 1)), ['TRAVEL_APPROVER']);
  assert.deepEqual(roles(cab('Sedan (Dzire, Aura, etc.)', 2)), []);
  assert.deepEqual(roles(cab('Hatchback (WagonR, Swift etc.)', 1)), []);
  assert.deepEqual(notify(cab('Hatchback (WagonR, Swift etc.)', 1)), ['TRAVEL_MANAGER']);
});
test('local and airport cabs follow the same cab rules', () => {
  const c = (journey, type, pax) => travel({ travelMode: 'Cab', 'Journey type': journey, 'Cab type': type, 'Number of passengers': String(pax) });
  assert.deepEqual(roles(c('Local', 'Premium (Innova, etc.)', 1)), ['TRAVEL_APPROVER']);
  assert.deepEqual(roles(c('Airport Pickup', 'Sedan (Dzire, Aura, etc.)', 1)), ['TRAVEL_APPROVER']);
  assert.deepEqual(roles(c('Airport Drop', 'Sedan (Dzire, Aura, etc.)', 2)), []);
  assert.deepEqual(roles(c('Local', 'Hatchback (WagonR, Swift etc.)', 1)), []);
});
test('bus, hotel and train', () => {
  assert.deepEqual(roles(travel({ travelMode: 'Bus' })), []);
  assert.deepEqual(roles(travel({ travelMode: 'Hotel' })), []);
  assert.deepEqual(roles(travel({ travelMode: 'Train', travelClass: '3A' })), []);
  assert.deepEqual(roles(travel({ travelMode: 'Train', travelClass: 'AC Chair Car' })), []);
  assert.deepEqual(roles(travel({ travelMode: 'Train', travelClass: '2A' })), ['TRAVEL_APPROVER']);
  assert.deepEqual(roles(travel({ travelMode: 'Train', travelClass: 'Executive Chair Car' })), ['TRAVEL_APPROVER']);
});

const ps = (category, subcategory = '') => resolveChain('prespend', buildPreSpendContext({ category, subcategory }));
test('pre-spend rules', () => {
  for (const cat of ['IT Hardware', 'Software & SaaS', 'Professional Services', 'Facilities & Housekeeping']) {
    assert.deepEqual(roles(ps(cat, 'Other')), ['COST_APPROVER'], cat);
  }
  const m = ps('Marketing & Event', 'Sponsorship');
  assert.deepEqual(roles(m), ['COST_APPROVER', 'BOARD']);
  assert.deepEqual(notify(m), ['FINANCE']);
  assert.deepEqual(roles(ps('Employee Welfare', 'Festival Gift')), ['COST_APPROVER', 'BOARD']);
  assert.deepEqual(roles(ps('Employee Welfare', 'Joining Kit')), ['COST_APPROVER']);
  assert.deepEqual(roles(ps('Employee Welfare', 'Other')), ['COST_APPROVER']);
  assert.deepEqual(roles(ps('Other Emergency Expenses', 'Medical Emergency')), ['COST_APPROVER', 'BOARD']);
});

const cr = (category, subCategory, actionRequired = '', customFieldValues = {}) =>
  resolveChain('cr', buildChangeRequestContext({ category, subCategory, actionRequired, customFieldValues }));
test('change request rules', () => {
  assert.deepEqual(roles(cr('IT Asset', 'Laptop / Desktop', 'Request for Procurement of Laptop / Desktop')), ['COST_APPROVER']);
  assert.deepEqual(roles(cr('IT Asset', 'Laptop / Desktop', 'Replace Existing Laptop / Desktop')), ['IT_ADMIN']);
  assert.deepEqual(roles(cr('IT Asset', 'Laptop / Desktop', 'Repair Request')), ['IT_ADMIN', 'COST_APPROVER']);
  assert.deepEqual(roles(cr('IT Asset', 'Other IT Hardware', 'Dispose Request')), ['IT_ADMIN', 'COST_APPROVER', 'BOARD']);
  assert.deepEqual(roles(cr('Office 365 & Collaboration', 'Mailbox')), ['IT_ADMIN']);
  const app = cr('Access & Security', 'Application Access');
  assert.deepEqual(roles(app), ['IT_SECURITY_APPROVER']);
  assert.deepEqual(notify(app), ['IT_ADMIN']);
  assert.deepEqual(roles(cr('Access & Security', 'Physical Access', 'Request Physical Access', { requestedAccess: 'Private SOC' })), ['SOC_MANAGER']);
  const gate = cr('Access & Security', 'Physical Access', 'Request Physical Access', { requestedAccess: 'Main gate' });
  assert.deepEqual(roles(gate), []);
  assert.deepEqual(notify(gate), ['IT_ADMIN']);
  assert.deepEqual(roles(cr('Network & Connectivity', 'VPN')), ['IT_SECURITY_APPROVER']);
  assert.deepEqual(roles(cr('Server & Infra', 'OS / Patching')), ['IT_SECURITY_APPROVER']);
  assert.deepEqual(roles(cr('Security Tools & Policies', 'Endpoint Agent')), ['IT_SECURITY_APPROVER']);
  assert.deepEqual(notify(cr('Security Tools & Policies', 'Endpoint Agent')), ['IT_ADMIN']);
  assert.deepEqual(roles(cr('IT Asset', 'Software', 'Install / Upgrade Software')), ['IT_ADMIN']);
  assert.deepEqual(roles(cr('IT Asset', 'License', 'Procure / Renew Software License')), ['COST_APPROVER']);
  assert.deepEqual(roles(cr('IT Asset', 'Other IT Hardware', 'Request for Allotment of IT Hardware / Accessories')), ['IT_ADMIN']);
  assert.deepEqual(roles(cr('IT Asset', 'Other IT Hardware', 'Return IT Asset')), ['IT_ADMIN']);
  assert.deepEqual(roles(cr('IT Asset', 'Other IT Asset Requests', 'Other')), ['IT_ADMIN']);
  assert.deepEqual(roles(cr('Access & Security', 'Other Access Requests', 'Other')), ['IT_SECURITY_APPROVER']);
  // matrix sub category names resolve directly, without an action
  assert.deepEqual(roles(cr('IT Asset', 'New Procurement')), ['COST_APPROVER']);
  assert.deepEqual(roles(cr('IT Asset', 'Replacement for Employee')), ['IT_ADMIN']);
  assert.deepEqual(roles(cr('IT Asset', 'Repair')), ['IT_ADMIN', 'COST_APPROVER']);
  assert.deepEqual(roles(cr('IT Asset', 'Scrap')), ['IT_ADMIN', 'COST_APPROVER', 'BOARD']);
  // the access area dropdown decides SOC routing
  assert.deepEqual(roles(cr('Access & Security', 'Physical Access', 'Request Physical Access', { accessArea: 'Private SOC' })), ['SOC_MANAGER']);
  assert.deepEqual(roles(cr('Access & Security', 'Physical Access', 'Request Physical Access', { accessArea: 'Other gates', requestedAccess: 'SOC corridor' })), []);
});
