BEGIN;

-- ────────────────────────────────────────────────────────────────
-- Change Request catalog: match the approval matrix names.
--   - "Office 365 & Collaboration" is renamed "O365".
--   - "Server & Infra" is merged into "Network, Server & IT" (the former
--     "Network & Connectivity"). Its sub categories move over, Change Manager /
--     Implementer assignments are repointed, and existing requests keep their
--     history under the new category name.
--   - Physical Access gets an "Access Area" dropdown (SOC / Private SOC / Other
--     gates), so SOC routing no longer depends on free text.
-- Idempotent: safe to run again.
-- ────────────────────────────────────────────────────────────────

-- 1. O365 ------------------------------------------------------------
UPDATE public.catalog_categories SET name = 'O365' WHERE id = 'cat-o365';
UPDATE public.change_requests SET category = 'O365' WHERE category = 'Office 365 & Collaboration';

-- 2. Network, Server & IT --------------------------------------------
UPDATE public.catalog_categories
SET name = 'Network, Server & IT',
    description = 'Firewall rules, proxy/URL access, VPN, server setup and OS patching'
WHERE id = 'cat-net';

UPDATE public.catalog_subcategories SET category_id = 'cat-net' WHERE category_id = 'cat-srv';

-- Anyone assigned to both categories keeps a single assignment.
DELETE FROM public.category_role_assignments a
USING public.category_role_assignments b
WHERE a.category_id = 'cat-srv' AND b.category_id = 'cat-net'
  AND a.user_id = b.user_id AND a.type = b.type;

UPDATE public.category_role_assignments
SET category_id = 'cat-net', id = replace(id, 'cat-srv', 'cat-net')
WHERE category_id = 'cat-srv';

UPDATE public.change_requests
SET category = 'Network, Server & IT'
WHERE category IN ('Server & Infra', 'Network & Connectivity', 'cat-srv', 'cat-net');

DELETE FROM public.catalog_categories c
WHERE c.id = 'cat-srv'
  AND NOT EXISTS (SELECT 1 FROM public.catalog_subcategories s WHERE s.category_id = 'cat-srv');

-- 3. Physical Access: Access Area dropdown ---------------------------------
UPDATE public.catalog_subcategory_fields
SET sort_order = sort_order + 1
WHERE subcategory_id = 'subcat-acc-phys' AND sort_order >= 1
  AND NOT EXISTS (SELECT 1 FROM public.catalog_subcategory_fields WHERE id = 'f-physacc-area');

INSERT INTO public.catalog_subcategory_fields
  (id, subcategory_id, field_key, field_label, field_type, is_required, sort_order, applies_to_actions, options)
SELECT 'f-physacc-area', 'subcat-acc-phys', 'accessArea', 'Access Area', 'dropdown', true, 1,
       '["Request Physical Access", "Modify Physical Access", "Revoke Physical Access"]'::jsonb,
       '["SOC", "Private SOC", "Other gates"]'::jsonb
WHERE EXISTS (SELECT 1 FROM public.catalog_subcategories WHERE id = 'subcat-acc-phys')
ON CONFLICT (id) DO NOTHING;

COMMIT;
