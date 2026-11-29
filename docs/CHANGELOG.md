# Changelog

Chronological record of schema migrations and the architectural decisions behind them. Each entry
references the migration file(s) in `backend/migrations/` for the exact SQL. For current-state design,
see `architecture.md`; for practical gotchas arising from these changes, see `KT_Guide.md`.

## Identity consolidation

- **011** — `identities.employee_id` FK retargeted from `employees.id` to `employees.emp_id`.
- **012** — `users` table renamed to `hot_desk_users`, to disambiguate from this app's own identity
  system once it became clear the two were easy to confuse.
- **013** — `roles.id` converted from a human-readable slug (`role-1`, `role-2-change`, ...) to a real
  UUID primary key. Required a full rewrite of ~216 hardcoded role-slug literal comparisons across 28
  backend and frontend files, consolidated behind a single `ROLE` constants object
  (`config/constants.js` backend, `lib/permissions.lib.js` frontend — must stay byte-identical).
- **014** — `hot_desk_users.role` (free-text varchar) mapped to a real `role_id` FK. All existing rows
  defaulted to Admin except two people manually confirmed as Super Admin.
- **015** — `audit_logs` → `hot_desk_audit_logs`; dropped `hot_desk_users.role` (superseded by
  `role_id`).
- **016** — `hot_desk_users.given_name`/`family_name` → `first_name`/`last_name`; dropped
  `display_name` (never read anywhere — nothing concatenated first/last name into a stored display
  name, so there was nothing to preserve).
- **017** — Dropped `hot_desk_users.login_type` (unused, constant value across every row).
- **021** — `roles` table renamed to `hot_desk_roles`.
- **022** — Dropped 7 FK constraints pointing at the `identities` table (`change_requests`,
  `change_request_approvals`, `pre_spend_requests`, `travel_requests`, `hot_desk_audit_logs`,
  `category_role_assignments`'s `requester_id`/`approver_id`/`actor_id`/`user_id` columns).
  `identities` was never kept in sync after a one-time backfill script, so these constraints had begun
  silently rejecting legitimate writes for anyone added since. This was discovered as a live bug
  (Change Request submission failing with an FK violation) and fixed the same day.
- **023** — **`change_user` table dropped**, fully merged into `hot_desk_users` as the single user/role
  table. Added `status`/`designation`/`invited_by` columns to `hot_desk_users` for parity with what
  `change_user` had. Remapped the 3 real, still-matched `category_role_assignments` rows to
  `hot_desk_users.id`; deleted 29 already-orphaned rows that predated this and had never resolved to
  anything live. `IdentityResolver` and the entire Settings "Manage Users" backend
  (`userManagement.service.js`) rewritten to read/write `hot_desk_users` instead.
- **024** — `category_role_assignments.user_id` converted from varchar (holding stringified IDs with
  `EMP-`/`S8-` alias prefixes) to a real integer FK → `hot_desk_users.id`. Let the EMP-/S8- alias
  normalization logic in 4 service functions be deleted — there's only one real ID format now.

## Role hierarchy

- **025** — Added `hot_desk_roles.rank` (lower = more authority), to enforce that a user can only
  create/modify/delete accounts — and only *grant* roles — strictly below their own rank. Built as a
  real DB column rather than a hardcoded JS map specifically so it can't drift the way the role-name
  maps already had (see "Fixed bugs" below).
- **026** — Revised rank ordering: Admin promoted above the three module admins (was previously the
  same rank as Change Desk Admin), Change Manager promoted above Change Implementer (was previously
  the same rank). Pure data change, took effect immediately with no code touched.
- **027** — Replaced `hot_desk_roles.permissions`'s decorative display labels with real, namespaced
  permission keys, and replaced every backend `requireRole([...])` route guard (9 route files) with
  `requirePermission(key)`, which checks `req.user.permissions` — resolved live from this column by
  `IdentityResolver`, not a hardcoded role-ID list baked into each route. Editing a role's permissions
  via Settings now genuinely changes what it can do. Assignments reproduce exactly the access each
  role already had (a faithfulness pass, not an access expansion). Frontend route/tab visibility
  (`permissions.lib.js`) is a separate, not-yet-converted UX layer — the backend guards are the real
  boundary regardless of what the frontend shows.
- **028** — Rebuilt `hot_desk_roles.permissions` to actually reflect each role's own description text
  instead of the narrow access-preserving set from 027: granted `dashboard.export` to Admin and the
  three module admins (matching their descriptions' "Export Reports" language), and granted
  `settings.users.manage` to ranks 1-4 (Super Admin, Board, Admin, module admins), so they can reach
  the Settings user-management screen — ranks 5-7 remain excluded. Split out a new
  `settings.roles.view` (read-only role list) from `settings.roles.manage` (editing a role's own
  permissions — stays Super-Admin-only). Frontend's `SettingsRoute` guard, sidebar visibility, and
  `settings.page.jsx`'s internal gates switched from a hardcoded `isSuperAdmin` check to
  `user.permissions.includes('settings.users.manage')`.

## Dead weight removed

- **018** — `app_config` table dropped. Of its 4 keys, only `cr_approval_comments` was real (and that
  data already lived natively in `change_requests.custom_field_values` — the read path was switched to
  read from there directly). `dashboard_stats`/`worklist_metrics`/`report_metrics` were write-only or
  fully orphaned, never actually consumed by the frontend.
- **019** — Dropped `hot_desk_users.is_active` (never read) and `change_requests.active_step` (always
  hardcoded to `1`, never read with any other value). Also removed a dead, broken
  `GET /catalog/categories/:id/subcategories` route — broken because it selected columns
  (`sla`/`description`) that no longer existed on `catalog_subcategories`, and dead because the
  frontend only ever consumed subcategories nested inside the categories response, never this endpoint.
- **020** — Dropped `notification_jobs.payload`. It stored the fully pre-rendered email HTML at enqueue
  time; switched to rendering from the live request row at send time instead (the worker already
  re-fetches that row anyway, for stage/cycle eligibility checks), removing the need to freeze and
  store the rendered content at all.

## Approval matrix (migration 050)

- **050** — Approval matrix and role changes. Renamed *Travel Desk Admin* to *Travel Desk Manager* (same
  id); added *Travel Desk Admin* (travel approver), *Cost Approver*, *IT Admin*, *SOC Manager*, *IT
  Security Approver* and *Finance*; Board gets the Change Request worklist; retired *Admin* (deleted only
  if unused). Added `approval_chain` / `approval_step` to `change_requests`, `pre_spend_requests` and
  `travel_requests`; `step_index` to `pre_spend_approvals` and `travel_approvals`;
  `pre_spend_requests.expected_business_next_quarter` and `subcategory_breakdown`; new
  `cost_approver_categories` table. Idempotent.
- Code: `config/approvalMatrix.js`, `services/approvalChain.core.js` / `.service.js`; Travel, Pre-Spend
  and Change Request services run the chain; Settings assigns Cost Approver categories
  (`/settings/cost-approver-categories/:userId`); `data/seed.js` role list kept in step with the migration
  (the server upserts it on boot).
- Frontend: Pre-Spend drops *Travel & Hospitality*, adds *Other* to every category, multi-select
  sub categories and *Expected Business in the Next Quarter* for Marketing & Event; Travel form gets a
  Domestic/International field and matrix-based approval notice; Visitor Appointment location is a
  dropdown for everyone; worklist shows who a request is waiting on.
- Travel **Booked** step: `book` action for the Travel Desk Manager after approval (reference required,
  audit-logged, traveller emailed). Super Admin can now grant Super Admin. Marketing & Event keeps one
  combined approval and records an optional amount per selected item.
- Tests: `backend/tests/approvalChain.test.mjs` covers every matrix row.

## Catalog names (migration 051)

- **051** — Change Request catalog matches the matrix: *Office 365 & Collaboration* renamed *O365*;
  *Server & Infra* merged into *Network, Server & IT* (sub categories moved, Change Manager/Implementer
  assignments repointed and de-duplicated, `change_requests.category` rewritten so history stays together);
  Physical Access gains a required *Access Area* dropdown (`f-physacc-area`). Idempotent. `data/seed.js`,
  the dashboard/metrics category lists and the catalog/settings/form pages were updated to match.
- Added matrix rules for Other Emergency Expenses, Security Tools, IT Asset software/licence/other, Other
  Access, and every cab type (see `architecture.md` §3b).

## Fixed bugs

- **Manager decisions failed for plain reporting managers.** A manager with no elevated role resolves to
  the code-only sentinel `roleId = 'role-employee'`, which was written into the uuid column
  `decider_role_id` on Travel and Pre-Spend ledgers, so the first manager approval raised a server error.
  `storableDeciderRoleId` (`config/approvalWorkflow.js`) now stores null for anything that is not a real
  role id.

- **`travel_requests.booking_details` double-storage.** Canonical columns (`fromLocation`,
  `travelClass`, etc.) were extracted from the raw submitted form at creation time, but the raw form
  was *also* kept in full inside `booking_details` for every mode except multi-city flights — so the
  same value was persisted twice under two different labels. Generalized the existing
  multi-city-only stripping logic to run for every travel mode.
- **`ROLE_LOOKUP_MAP['admin']` silently coercing "Admin" into "Change Desk Admin."** Leftover from
  when the two were the same role; `normalizeRole()` was rewriting every attempt to set someone's role
  to "Admin" back into `CHANGE_ADMIN` before saving, so the update API reported success while silently
  not changing anything. Fixed alongside the equivalent `ROLE_ID_TO_NAME`/`APP_ROLE_MAP`/legacy
  `'role-2'` slug entries that had the identical problem.
