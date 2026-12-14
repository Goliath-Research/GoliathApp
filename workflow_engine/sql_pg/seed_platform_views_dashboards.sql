-- Official platform seed: baseline saved views and Platform Operations dashboard.
-- Not part of apply_schema.sh — run on the standard population path after DDL,
-- catalog seeds, NavTree seed, and at least one organization scope exist.
--
-- Prerequisites:
--   bash workflow_engine/sql_pg/apply_schema.sh
--   python3 workflow_engine/sql_pg/seed_semantic_catalog.py
--   python3 workflow_engine/sql_pg/seed_action_catalog.py --use-db
--   psql -v ON_ERROR_STOP=1 -f workflow_engine/sql_pg/seed_platform_nav_tree.sql
--
-- Idempotent: upserts baseline saved views (platform/OperatorView) and the
-- "Platform Operations" dashboard (platform/Dashboard) for every active
-- organization scope using portal.sp_seed_operator_view and
-- portal.sp_seed_operator_dashboard. Re-run after creating a new organization
-- scope so the new scope receives the baseline views and dashboard.
--
--   psql -v ON_ERROR_STOP=1 -f workflow_engine/sql_pg/seed_platform_views_dashboards.sql
--
-- Child applications seed their own semantic views and dashboards via
-- portal.sp_seed_operator_view / portal.sp_seed_operator_dashboard (or
-- goliath_app.portal.view_seed.seed_views_and_dashboards) without editing this file.
--
-- See docs/database-population.md, docs/operator-portal-guide.md, and docs/semantic-extensions.md.

BEGIN;

DO $seed_views$
DECLARE
  v_scope record;
  v_has_core_orgs boolean;
  v_has_inv_items boolean;
  v_has_inv_pos boolean;
  v_has_inv_supplier_items boolean;
  v_widgets jsonb;
BEGIN
  SELECT EXISTS (
    SELECT 1 FROM portal.semantic_request r
    WHERE r.request_code = 'core.list_organizations' AND r.version = '1'
  ) INTO v_has_core_orgs;

  SELECT EXISTS (
    SELECT 1 FROM portal.semantic_request r
    WHERE r.request_code = 'inv.item.list' AND r.version = '1'
  ) INTO v_has_inv_items;

  SELECT EXISTS (
    SELECT 1 FROM portal.semantic_request r
    WHERE r.request_code = 'inv.purchase_order.list' AND r.version = '1'
  ) INTO v_has_inv_pos;

  SELECT EXISTS (
    SELECT 1 FROM portal.semantic_request r
    WHERE r.request_code = 'inv.supplier_item.list' AND r.version = '1'
  ) INTO v_has_inv_supplier_items;

  IF NOT (v_has_core_orgs OR v_has_inv_items OR v_has_inv_pos OR v_has_inv_supplier_items) THEN
    RAISE NOTICE 'seed_platform_views_dashboards: no platform semantic requests found; run seed_semantic_catalog.py first';
    RETURN;
  END IF;

  FOR v_scope IN
    SELECT s."ScopeID" AS scope_id, s."OrganizationID" AS organization_id
    FROM "RBAC"."Scopes" s
    WHERE s."ScopeType" = 'organization'
      AND COALESCE(s."Active", true)
    ORDER BY s."ScopeID"
  LOOP
    -- 1. Organizations (core.list_organizations, visibility: scope)
    IF v_has_core_orgs THEN
      PERFORM portal.sp_seed_operator_view(
        p_scope_id => v_scope.scope_id,
        p_title => 'Organizations',
        p_description => 'Organizations visible to the signed-in operator.',
        p_semantic_request_code => 'core.list_organizations',
        p_semantic_request_version => '1',
        p_params_json => jsonb_build_object(
          'columns', jsonb_build_array(
            jsonb_build_object('field', 'organization_id', 'label', 'ID', 'format', 'number'),
            jsonb_build_object('field', 'name', 'label', 'Organization', 'format', 'text'),
            jsonb_build_object('field', 'active', 'label', 'Active', 'format', 'text')
          ),
          'filters', '[]'::jsonb,
          'sort', jsonb_build_array(
            jsonb_build_object('field', 'name', 'direction', 'asc')
          ),
          'groupBy', '[]'::jsonb,
          'aggregations', '[]'::jsonb,
          'limit', 100,
          'visualization', jsonb_build_object('type', 'table'),
          'visibility', 'scope'
        ),
        p_visibility => 'scope'
      );

      -- 2. Active Organizations (core.list_organizations, visibility: organization)
      PERFORM portal.sp_seed_operator_view(
        p_scope_id => v_scope.scope_id,
        p_title => 'Active Organizations',
        p_description => 'Active organizations across scopes in the current organization.',
        p_semantic_request_code => 'core.list_organizations',
        p_semantic_request_version => '1',
        p_params_json => jsonb_build_object(
          'columns', jsonb_build_array(
            jsonb_build_object('field', 'name', 'label', 'Organization', 'format', 'text'),
            jsonb_build_object('field', 'organization_id', 'label', 'ID', 'format', 'number'),
            jsonb_build_object('field', 'active', 'label', 'Active', 'format', 'text')
          ),
          'filters', jsonb_build_array(
            jsonb_build_object('field', 'active', 'operator', 'eq', 'value', true)
          ),
          'sort', jsonb_build_array(
            jsonb_build_object('field', 'name', 'direction', 'asc')
          ),
          'groupBy', '[]'::jsonb,
          'aggregations', '[]'::jsonb,
          'limit', 100,
          'visualization', jsonb_build_object('type', 'table'),
          'visibility', 'organization'
        ),
        p_visibility => 'organization'
      );
    END IF;

    -- 3 & 4. Inventory Items + Inventory On-Hand by Item (inv.item.list)
    IF v_has_inv_items AND v_scope.organization_id IS NOT NULL THEN
      PERFORM portal.sp_seed_operator_view(
        p_scope_id => v_scope.scope_id,
        p_title => 'Inventory Items',
        p_description => 'Active inventory items with on-hand quantity and average unit cost.',
        p_semantic_request_code => 'inv.item.list',
        p_semantic_request_version => '1',
        p_params_json => jsonb_build_object(
          'columns', jsonb_build_array(
            jsonb_build_object('field', 'item_number', 'label', 'Item #', 'format', 'text'),
            jsonb_build_object('field', 'description', 'label', 'Description', 'format', 'text'),
            jsonb_build_object('field', 'base_unit', 'label', 'Unit', 'format', 'text'),
            jsonb_build_object('field', 'qty_on_hand', 'label', 'On hand', 'format', 'number'),
            jsonb_build_object('field', 'avg_unit_cost', 'label', 'Avg cost', 'format', 'currency'),
            jsonb_build_object('field', 'active', 'label', 'Active', 'format', 'text')
          ),
          'filters', jsonb_build_array(
            jsonb_build_object('field', 'organization_id', 'operator', 'eq', 'value', v_scope.organization_id),
            jsonb_build_object('field', 'active', 'operator', 'eq', 'value', true)
          ),
          'sort', jsonb_build_array(
            jsonb_build_object('field', 'item_number', 'direction', 'asc')
          ),
          'groupBy', '[]'::jsonb,
          'aggregations', '[]'::jsonb,
          'limit', 100,
          'visualization', jsonb_build_object('type', 'table'),
          'visibility', 'scope'
        ),
        p_visibility => 'scope'
      );

      PERFORM portal.sp_seed_operator_view(
        p_scope_id => v_scope.scope_id,
        p_title => 'Inventory On-Hand by Item',
        p_description => 'Top active inventory items ranked by on-hand quantity.',
        p_semantic_request_code => 'inv.item.list',
        p_semantic_request_version => '1',
        p_params_json => jsonb_build_object(
          'columns', jsonb_build_array(
            jsonb_build_object('field', 'item_number', 'label', 'Item #', 'format', 'text'),
            jsonb_build_object('field', 'qty_on_hand', 'label', 'On hand', 'format', 'number'),
            jsonb_build_object('field', 'avg_unit_cost', 'label', 'Avg cost', 'format', 'currency')
          ),
          'filters', jsonb_build_array(
            jsonb_build_object('field', 'organization_id', 'operator', 'eq', 'value', v_scope.organization_id),
            jsonb_build_object('field', 'active', 'operator', 'eq', 'value', true)
          ),
          'sort', jsonb_build_array(
            jsonb_build_object('field', 'qty_on_hand', 'direction', 'desc')
          ),
          'groupBy', '[]'::jsonb,
          'aggregations', '[]'::jsonb,
          'limit', 24,
          'visualization', jsonb_build_object(
            'type', 'bar',
            'categoryField', 'item_number',
            'valueField', 'qty_on_hand'
          ),
          'visibility', 'scope'
        ),
        p_visibility => 'scope'
      );
    END IF;

    -- 5. Purchase Orders (inv.purchase_order.list)
    IF v_has_inv_pos AND v_scope.organization_id IS NOT NULL THEN
      PERFORM portal.sp_seed_operator_view(
        p_scope_id => v_scope.scope_id,
        p_title => 'Purchase Orders',
        p_description => 'Purchase orders for this organization ordered by most recent UTC order date.',
        p_semantic_request_code => 'inv.purchase_order.list',
        p_semantic_request_version => '1',
        p_params_json => jsonb_build_object(
          'columns', jsonb_build_array(
            jsonb_build_object('field', 'po_number', 'label', 'PO #', 'format', 'text'),
            jsonb_build_object('field', 'supplier_name', 'label', 'Supplier', 'format', 'text'),
            jsonb_build_object('field', 'status', 'label', 'Status', 'format', 'text'),
            jsonb_build_object('field', 'ordered_at_utc', 'label', 'Ordered (UTC)', 'format', 'date')
          ),
          'filters', jsonb_build_array(
            jsonb_build_object('field', 'organization_id', 'operator', 'eq', 'value', v_scope.organization_id)
          ),
          'sort', jsonb_build_array(
            jsonb_build_object('field', 'ordered_at_utc', 'direction', 'desc')
          ),
          'groupBy', '[]'::jsonb,
          'aggregations', '[]'::jsonb,
          'limit', 100,
          'visualization', jsonb_build_object('type', 'table'),
          'visibility', 'scope'
        ),
        p_visibility => 'scope'
      );
    END IF;

    -- 6. Supplier Catalog Items (inv.supplier_item.list)
    IF v_has_inv_supplier_items AND v_scope.organization_id IS NOT NULL THEN
      PERFORM portal.sp_seed_operator_view(
        p_scope_id => v_scope.scope_id,
        p_title => 'Supplier Catalog Items',
        p_description => 'Supplier catalog mappings and lead times for this organization.',
        p_semantic_request_code => 'inv.supplier_item.list',
        p_semantic_request_version => '1',
        p_params_json => jsonb_build_object(
          'columns', jsonb_build_array(
            jsonb_build_object('field', 'item_number', 'label', 'Item #', 'format', 'text'),
            jsonb_build_object('field', 'supplier_code', 'label', 'Supplier', 'format', 'text'),
            jsonb_build_object('field', 'supplier_part_number', 'label', 'Supplier part #', 'format', 'text'),
            jsonb_build_object('field', 'preferred', 'label', 'Preferred', 'format', 'text'),
            jsonb_build_object('field', 'lead_time_days', 'label', 'Lead time (days)', 'format', 'number'),
            jsonb_build_object('field', 'active', 'label', 'Active', 'format', 'text')
          ),
          'filters', jsonb_build_array(
            jsonb_build_object('field', 'organization_id', 'operator', 'eq', 'value', v_scope.organization_id)
          ),
          'sort', jsonb_build_array(
            jsonb_build_object('field', 'item_number', 'direction', 'asc')
          ),
          'groupBy', '[]'::jsonb,
          'aggregations', '[]'::jsonb,
          'limit', 100,
          'visualization', jsonb_build_object('type', 'table'),
          'visibility', 'scope'
        ),
        p_visibility => 'scope'
      );
    END IF;

    -- Platform Operations dashboard composed from the seeded views on the 12-column grid.
    v_widgets := jsonb_build_array(
      jsonb_build_object(
        'view_title', 'Organizations',
        'widget_title', 'Organizations',
        'sort_order', 10,
        'column_span', 1,
        'grid_x', 0,
        'grid_y', 0,
        'grid_w', 6,
        'grid_h', 2,
        'viz_override', '{}'::jsonb
      ),
      jsonb_build_object(
        'view_title', 'Inventory On-Hand by Item',
        'widget_title', 'Inventory On-Hand by Item',
        'sort_order', 20,
        'column_span', 1,
        'grid_x', 6,
        'grid_y', 0,
        'grid_w', 6,
        'grid_h', 2,
        'viz_override', '{}'::jsonb
      ),
      jsonb_build_object(
        'view_title', 'Purchase Orders',
        'widget_title', 'Purchase Orders',
        'sort_order', 30,
        'column_span', 1,
        'grid_x', 0,
        'grid_y', 2,
        'grid_w', 6,
        'grid_h', 2,
        'viz_override', '{}'::jsonb
      ),
      jsonb_build_object(
        'view_title', 'Inventory Items',
        'widget_title', 'Inventory Items',
        'sort_order', 40,
        'column_span', 1,
        'grid_x', 6,
        'grid_y', 2,
        'grid_w', 6,
        'grid_h', 2,
        'viz_override', '{}'::jsonb
      ),
      jsonb_build_object(
        'view_title', 'Supplier Catalog Items',
        'widget_title', 'Supplier Catalog Items',
        'sort_order', 50,
        'column_span', 2,
        'grid_x', 0,
        'grid_y', 4,
        'grid_w', 12,
        'grid_h', 2,
        'viz_override', '{}'::jsonb
      )
    );

    PERFORM portal.sp_seed_operator_dashboard(
      p_scope_id => v_scope.scope_id,
      p_title => 'Platform Operations',
      p_description => 'Out-of-the-box platform overview combining organization and inventory views.',
      p_layout_json => jsonb_build_object('dashboardFilters', '[]'::jsonb),
      p_visibility => 'scope',
      p_widgets => v_widgets
    );
  END LOOP;
END
$seed_views$;

COMMIT;
