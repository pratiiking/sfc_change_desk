BEGIN;

-- ────────────────────────────────────────────────────────────────
-- Approval matrix (docs/Approval_Matrix.xlsx, docs/Hello (change management).docx)
--
-- 1. Role changes
--    - "Travel Desk Admin" is renamed "Travel Desk Manager" (it books travel
--      after approval). Its id is unchanged, so existing assignments stay.
--    - New "Travel Desk Admin" (Travel Approver in the matrix) approves travel.
--    - New roles: Cost Approver, IT Admin, SOC Manager, IT Security Approver,
--      Finance (notify only).
--    - Board can now see the Change Request worklist (Scrap approvals).
--    - The Admin role is retired (deleted only when no one holds it).
-- 2. Each request table stores its approval chain and the number of approved steps.
--    Rows created before this migration have approval_chain NULL and keep the
--    two-stage flow.
-- 3. Cost Approvers can be assigned categories.
-- 4. Pre-Spend requests store "Expected Business in the next quarter" and an optional
--    amount per selected sub category (one Marketing & Event approval, several items).
-- ────────────────────────────────────────────────────────────────

-- 1. Roles ---------------------------------------------------------
UPDATE public.hot_desk_roles
SET name = 'Travel Desk Manager',
    description = 'Receives approved travel requests and books them. Travel Desk operations.'
WHERE id = 'ce1292e3-6159-40e9-acd5-97b760881d73';

INSERT INTO public.hot_desk_roles (id, name, description, authority, rank) VALUES
  ('be6bf70c-f0d3-43b0-b6bb-f27490a18cf6', 'Travel Desk Admin',
   'Approves travel requests that need a second approval, such as flights 7 days or more ahead and premium cabs.',
   '["dashboard.export", "settings.users.manage", "settings.roles.view", "travel.worklist.view"]'::jsonb, 4),
  ('0059ec96-44fc-4c67-9345-df210d7be388', 'Cost Approver',
   'Approves Pre-Spend requests and IT Asset cost approvals for the categories assigned to this role.',
   '["preSpend.worklist.view", "changeRequest.worklist.view"]'::jsonb, 5),
  ('86a17617-45c0-4091-8d36-d58ab50e97ea', 'IT Admin',
   'Approves IT Asset and O365 change requests and is notified of access requests.',
   '["changeRequest.worklist.view"]'::jsonb, 5),
  ('07deeabb-d44d-486a-ba59-c2f3b3d6b359', 'SOC Manager',
   'Approves physical access requests for the SOC and Private SOC.',
   '["changeRequest.worklist.view"]'::jsonb, 5),
  ('f2da78c3-7d82-41ee-a819-401d4dc5b3e9', 'IT Security Approver',
   'Approves Application Access and Network, Server and IT change requests.',
   '["changeRequest.worklist.view"]'::jsonb, 5),
  ('cd26d5b1-711e-4fd0-a476-3030460df68c', 'Finance',
   'Notified of approved Marketing and Event spend. View only.',
   '["preSpend.worklist.view"]'::jsonb, 6)
ON CONFLICT (id) DO NOTHING;

UPDATE public.hot_desk_roles
SET authority = authority || '["changeRequest.worklist.view"]'::jsonb
WHERE id = '3417e445-d172-4c97-ab04-e10b8b87b3ce'
  AND NOT (authority ? 'changeRequest.worklist.view');

-- Retire Admin only if nobody holds it. If anyone does, reassign them in
-- Settings first, then re-run this statement.
DELETE FROM public.hot_desk_roles r
WHERE r.id = 'a121824e-e101-4bb9-8d97-e321434c4741'
  AND NOT EXISTS (SELECT 1 FROM public.hot_desk_users u WHERE u.role_id = r.id);

-- 2. Approval chain on each request table ----------------------------
ALTER TABLE public.change_requests
  ADD COLUMN IF NOT EXISTS approval_chain jsonb,
  ADD COLUMN IF NOT EXISTS approval_step smallint NOT NULL DEFAULT 0;
ALTER TABLE public.pre_spend_requests
  ADD COLUMN IF NOT EXISTS approval_chain jsonb,
  ADD COLUMN IF NOT EXISTS approval_step smallint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS expected_business_next_quarter text,
  ADD COLUMN IF NOT EXISTS subcategory_breakdown jsonb;
ALTER TABLE public.travel_requests
  ADD COLUMN IF NOT EXISTS approval_chain jsonb,
  ADD COLUMN IF NOT EXISTS approval_step smallint NOT NULL DEFAULT 0;

-- Which chain step each recorded decision belongs to (NULL for the manager
-- decision and for decisions made before this migration).
ALTER TABLE public.pre_spend_approvals ADD COLUMN IF NOT EXISTS step_index smallint;
ALTER TABLE public.travel_approvals ADD COLUMN IF NOT EXISTS step_index smallint;

-- 3. Cost Approver category assignments --------------------------------
CREATE TABLE IF NOT EXISTS public.cost_approver_categories (
  id serial PRIMARY KEY,
  user_id integer NOT NULL REFERENCES public.hot_desk_users(id) ON DELETE CASCADE,
  category character varying(120) NOT NULL,
  UNIQUE (user_id, category)
);

COMMIT;
