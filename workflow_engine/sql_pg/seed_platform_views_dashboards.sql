-- Official platform seed: baseline saved views, Platform Operations dashboard,
-- and Inventory dashboard.
--
-- Automatically invoked on the standard population path by:
--   - workflow_engine/sql_pg/seed_semantic_catalog.py (when organization scopes already exist)
--   - workflow_engine/sql_pg/seed_platform_nav_tree.sql (via \ir, including after new org scopes)
--
-- Can also be run standalone (idempotent):
--   psql -v ON_ERROR_STOP=1 -f workflow_engine/sql_pg/seed_platform_views_dashboards.sql
--
-- Idempotent: upserts baseline saved views (platform/OperatorView) and the
-- "Platform Operations" and "Inventory" dashboards (platform/Dashboard) for
-- every active organization scope using portal.sp_seed_operator_view and
-- portal.sp_seed_operator_dashboard.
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
  v_has_core_users boolean;
  v_has_core_roles boolean;
  v_has_core_scopes boolean;
  v_has_core_access_audit boolean;
  v_has_core_break_glass boolean;
  v_has_engine_runs boolean;
  v_has_engine_runs_by_state boolean;
  v_has_engine_workers boolean;
  v_has_inv_items boolean;
  v_has_inv_pos boolean;
  v_has_inv_supplier_items boolean;
  v_platform_widgets jsonb;
  v_inventory_widgets jsonb;
BEGIN
  IF to_regprocedure('portal.sp_seed_operator_view(integer,text,text,text,text,text,jsonb,text,integer)') IS NULL
     OR to_regprocedure('portal.sp_seed_operator_dashboard(integer,text,text,jsonb,text,jsonb,integer)') IS NULL THEN
    RAISE NOTICE 'seed_platform_views_dashboards: portal.sp_seed_operator_* procedures not installed yet';
    RETURN;
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM portal.semantic_request r
    WHERE r.request_code = 'core.list_organizations' AND r.version = '1'
  ) INTO v_has_core_orgs;

  SELECT EXISTS (
    SELECT 1 FROM portal.semantic_request r
    WHERE r.request_code = 'core.list_users' AND r.version = '1'
  ) INTO v_has_core_users;

  SELECT EXISTS (
    SELECT 1 FROM portal.semantic_request r
    WHERE r.request_code = 'core.list_roles' AND r.version = '1'
  ) INTO v_has_core_roles;

  SELECT EXISTS (
    SELECT 1 FROM portal.semantic_request r
    WHERE r.request_code = 'core.list_scopes' AND r.version = '1'
  ) INTO v_has_core_scopes;

  SELECT EXISTS (
    SELECT 1 FROM portal.semantic_request r
    WHERE r.request_code = 'core.list_access_audit' AND r.version = '1'
  ) INTO v_has_core_access_audit;

  SELECT EXISTS (
    SELECT 1 FROM portal.semantic_request r
    WHERE r.request_code = 'core.list_break_glass_grants' AND r.version = '1'
  ) INTO v_has_core_break_glass;

  SELECT EXISTS (
    SELECT 1 FROM portal.semantic_request r
    WHERE r.request_code = 'engine.list_workflow_runs' AND r.version = '1'
  ) INTO v_has_engine_runs;

  SELECT EXISTS (
    SELECT 1 FROM portal.semantic_request r
    WHERE r.request_code = 'engine.workflow_runs_by_state' AND r.version = '1'
  ) INTO v_has_engine_runs_by_state;

  SELECT EXISTS (
    SELECT 1 FROM portal.semantic_request r
    WHERE r.request_code = 'engine.list_workers' AND r.version = '1'
  ) INTO v_has_engine_workers;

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

  IF NOT (
    v_has_core_orgs OR v_has_core_users OR v_has_core_roles OR v_has_core_scopes
    OR v_has_core_access_audit OR v_has_core_break_glass
    OR v_has_engine_runs OR v_has_engine_runs_by_state OR v_has_engine_workers
    OR v_has_inv_items OR v_has_inv_pos OR v_has_inv_supplier_items
  ) THEN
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
    -- 1. Workflow Runs by State (engine.workflow_runs_by_state)
    IF v_has_engine_runs_by_state THEN
      PERFORM portal.sp_seed_operator_view(
        p_scope_id => v_scope.scope_id,
        p_title => 'Workflow Runs by State',
        p_description => 'Workflow instance counts grouped by execution status over the past 7 days.',
        p_semantic_request_code => 'engine.workflow_runs_by_state',
        p_semantic_request_version => '1',
        p_params_json => jsonb_build_object(
          'columns', jsonb_build_array(
            jsonb_build_object('field', 'status', 'label', 'Status', 'format', 'text'),
            jsonb_build_object('field', 'run_count', 'label', 'Runs', 'format', 'number')
          ),
          'filters', '[]'::jsonb,
          'sort', jsonb_build_array(
            jsonb_build_object('field', 'run_count', 'direction', 'desc')
          ),
          'groupBy', '[]'::jsonb,
          'aggregations', '[]'::jsonb,
          'limit', 25,
          'visualization', jsonb_build_object(
            'type', 'bar',
            'categoryField', 'status',
            'valueField', 'run_count'
          ),
          'visibility', 'scope'
        ),
        p_visibility => 'scope'
      );
    END IF;

    -- 2. Recent Workflow Runs (engine.list_workflow_runs)
    IF v_has_engine_runs THEN
      PERFORM portal.sp_seed_operator_view(
        p_scope_id => v_scope.scope_id,
        p_title => 'Recent Workflow Runs',
        p_description => 'Recent workflow runs ordered by UTC start time.',
        p_semantic_request_code => 'engine.list_workflow_runs',
        p_semantic_request_version => '1',
        p_params_json => jsonb_build_object(
          'columns', jsonb_build_array(
            jsonb_build_object('field', 'instance_id', 'label', 'Run ID', 'format', 'number'),
            jsonb_build_object('field', 'workflow_def_name', 'label', 'Workflow', 'format', 'text'),
            jsonb_build_object('field', 'status', 'label', 'Status', 'format', 'text'),
            jsonb_build_object('field', 'study_name', 'label', 'Study', 'format', 'text'),
            jsonb_build_object('field', 'started_at_utc', 'label', 'Started (UTC)', 'format', 'date'),
            jsonb_build_object('field', 'completed_at_utc', 'label', 'Completed (UTC)', 'format', 'date')
          ),
          'filters', '[]'::jsonb,
          'sort', jsonb_build_array(
            jsonb_build_object('field', 'started_at_utc', 'direction', 'desc')
          ),
          'groupBy', '[]'::jsonb,
          'aggregations', '[]'::jsonb,
          'limit', 50,
          'visualization', jsonb_build_object('type', 'table'),
          'visibility', 'scope'
        ),
        p_visibility => 'scope'
      );
    END IF;

    -- 3. Workers (engine.list_workers)
    IF v_has_engine_workers THEN
      PERFORM portal.sp_seed_operator_view(
        p_scope_id => v_scope.scope_id,
        p_title => 'Workers',
        p_description => 'Registered workflow workers with cluster, status, desired state, and last UTC heartbeat.',
        p_semantic_request_code => 'engine.list_workers',
        p_semantic_request_version => '1',
        p_params_json => jsonb_build_object(
          'columns', jsonb_build_array(
            jsonb_build_object('field', 'display_name', 'label', 'Worker', 'format', 'text'),
            jsonb_build_object('field', 'cluster_key', 'label', 'Cluster', 'format', 'text'),
            jsonb_build_object('field', 'hostname', 'label', 'Host', 'format', 'text'),
            jsonb_build_object('field', 'status', 'label', 'Status', 'format', 'text'),
            jsonb_build_object('field', 'desired_state', 'label', 'Desired', 'format', 'text'),
            jsonb_build_object('field', 'last_seen_at_utc', 'label', 'Last seen (UTC)', 'format', 'date')
          ),
          'filters', '[]'::jsonb,
          'sort', jsonb_build_array(
            jsonb_build_object('field', 'last_seen_at_utc', 'direction', 'desc')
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

    -- 4. Users (core.list_users)
    IF v_has_core_users THEN
      PERFORM portal.sp_seed_operator_view(
        p_scope_id => v_scope.scope_id,
        p_title => 'Users',
        p_description => 'Active operator accounts visible in the current scope directory.',
        p_semantic_request_code => 'core.list_users',
        p_semantic_request_version => '1',
        p_params_json => jsonb_build_object(
          'columns', jsonb_build_array(
            jsonb_build_object('field', 'full_name', 'label', 'Name', 'format', 'text'),
            jsonb_build_object('field', 'email', 'label', 'Email', 'format', 'text'),
            jsonb_build_object('field', 'active', 'label', 'Active', 'format', 'text')
          ),
          'filters', '[]'::jsonb,
          'sort', jsonb_build_array(
            jsonb_build_object('field', 'full_name', 'direction', 'asc')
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

    -- 5. Roles (core.list_roles)
    IF v_has_core_roles THEN
      PERFORM portal.sp_seed_operator_view(
        p_scope_id => v_scope.scope_id,
        p_title => 'Roles',
        p_description => 'RBAC roles configured on the platform.',
        p_semantic_request_code => 'core.list_roles',
        p_semantic_request_version => '1',
        p_params_json => jsonb_build_object(
          'columns', jsonb_build_array(
            jsonb_build_object('field', 'role_id', 'label', 'ID', 'format', 'number'),
            jsonb_build_object('field', 'name', 'label', 'Role', 'format', 'text'),
            jsonb_build_object('field', 'bypass_scope', 'label', 'Bypass scope', 'format', 'text')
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
    END IF;

    -- 6. Scopes (core.list_scopes)
    IF v_has_core_scopes THEN
      PERFORM portal.sp_seed_operator_view(
        p_scope_id => v_scope.scope_id,
        p_title => 'Scopes',
        p_description => 'Active authorization scopes visible to the signed-in operator.',
        p_semantic_request_code => 'core.list_scopes',
        p_semantic_request_version => '1',
        p_params_json => jsonb_build_object(
          'columns', jsonb_build_array(
            jsonb_build_object('field', 'scope_id', 'label', 'ID', 'format', 'number'),
            jsonb_build_object('field', 'scope_type', 'label', 'Type', 'format', 'text'),
            jsonb_build_object('field', 'name', 'label', 'Scope', 'format', 'text'),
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
    END IF;

    -- 7 & 8. Organizations + Active Organizations (core.list_organizations)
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

    -- 9. Access Audit Entries (core.list_access_audit)
    IF v_has_core_access_audit THEN
      PERFORM portal.sp_seed_operator_view(
        p_scope_id => v_scope.scope_id,
        p_title => 'Access Audit Entries',
        p_description => 'Recent read-access audit ledger entries in the operator''s authorized scopes.',
        p_semantic_request_code => 'core.list_access_audit',
        p_semantic_request_version => '1',
        p_params_json => jsonb_build_object(
          'columns', jsonb_build_array(
            jsonb_build_object('field', 'recorded_at_utc', 'label', 'Recorded (UTC)', 'format', 'date'),
            jsonb_build_object('field', 'actor_email', 'label', 'Actor', 'format', 'text'),
            jsonb_build_object('field', 'class_name', 'label', 'Class', 'format', 'text'),
            jsonb_build_object('field', 'access_route', 'label', 'Route', 'format', 'text'),
            jsonb_build_object('field', 'method_name', 'label', 'Method', 'format', 'text'),
            jsonb_build_object('field', 'break_glass_grant_id', 'label', 'Break-glass ID', 'format', 'number')
          ),
          'filters', '[]'::jsonb,
          'sort', jsonb_build_array(
            jsonb_build_object('field', 'recorded_at_utc', 'direction', 'desc')
          ),
          'groupBy', '[]'::jsonb,
          'aggregations', '[]'::jsonb,
          'limit', 50,
          'visualization', jsonb_build_object('type', 'table'),
          'visibility', 'scope'
        ),
        p_visibility => 'scope'
      );
    END IF;

    -- 10. Break-Glass Grants (core.list_break_glass_grants)
    IF v_has_core_break_glass THEN
      PERFORM portal.sp_seed_operator_view(
        p_scope_id => v_scope.scope_id,
        p_title => 'Break-Glass Grants',
        p_description => 'Emergency break-glass access grants and review status in authorized scopes.',
        p_semantic_request_code => 'core.list_break_glass_grants',
        p_semantic_request_version => '1',
        p_params_json => jsonb_build_object(
          'columns', jsonb_build_array(
            jsonb_build_object('field', 'grant_id', 'label', 'Grant ID', 'format', 'number'),
            jsonb_build_object('field', 'grantee_email', 'label', 'Grantee', 'format', 'text'),
            jsonb_build_object('field', 'status', 'label', 'Status', 'format', 'text'),
            jsonb_build_object('field', 'justification', 'label', 'Justification', 'format', 'text'),
            jsonb_build_object('field', 'starts_at_utc', 'label', 'Starts (UTC)', 'format', 'date'),
            jsonb_build_object('field', 'expires_at_utc', 'label', 'Expires (UTC)', 'format', 'date'),
            jsonb_build_object('field', 'reviewed_at_utc', 'label', 'Reviewed (UTC)', 'format', 'date')
          ),
          'filters', '[]'::jsonb,
          'sort', jsonb_build_array(
            jsonb_build_object('field', 'starts_at_utc', 'direction', 'desc')
          ),
          'groupBy', '[]'::jsonb,
          'aggregations', '[]'::jsonb,
          'limit', 50,
          'visualization', jsonb_build_object('type', 'table'),
          'visibility', 'scope'
        ),
        p_visibility => 'scope'
      );
    END IF;

    -- 11 & 12. Inventory Items + Inventory On-Hand by Item (inv.item.list — generic GoliathApp inv module)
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

    -- 13. Purchase Orders (inv.purchase_order.list)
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

    -- 14. Supplier Catalog Items (inv.supplier_item.list)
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

    -- Dashboard 1: Platform Operations (workflow runs, workers, users, roles, scopes, organizations, access audit, break-glass)
    v_platform_widgets := jsonb_build_array(
      jsonb_build_object(
        'view_title', 'Workflow Runs by State',
        'widget_title', 'Workflow Runs by State',
        'sort_order', 10,
        'column_span', 1,
        'grid_x', 0,
        'grid_y', 0,
        'grid_w', 6,
        'grid_h', 2,
        'viz_override', '{}'::jsonb
      ),
      jsonb_build_object(
        'view_title', 'Workers',
        'widget_title', 'Workers',
        'sort_order', 20,
        'column_span', 1,
        'grid_x', 6,
        'grid_y', 0,
        'grid_w', 6,
        'grid_h', 2,
        'viz_override', '{}'::jsonb
      ),
      jsonb_build_object(
        'view_title', 'Recent Workflow Runs',
        'widget_title', 'Recent Workflow Runs',
        'sort_order', 30,
        'column_span', 2,
        'grid_x', 0,
        'grid_y', 2,
        'grid_w', 12,
        'grid_h', 2,
        'viz_override', '{}'::jsonb
      ),
      jsonb_build_object(
        'view_title', 'Users',
        'widget_title', 'Users',
        'sort_order', 40,
        'column_span', 1,
        'grid_x', 0,
        'grid_y', 4,
        'grid_w', 6,
        'grid_h', 2,
        'viz_override', '{}'::jsonb
      ),
      jsonb_build_object(
        'view_title', 'Organizations',
        'widget_title', 'Organizations',
        'sort_order', 50,
        'column_span', 1,
        'grid_x', 6,
        'grid_y', 4,
        'grid_w', 6,
        'grid_h', 2,
        'viz_override', '{}'::jsonb
      ),
      jsonb_build_object(
        'view_title', 'Roles',
        'widget_title', 'Roles',
        'sort_order', 60,
        'column_span', 1,
        'grid_x', 0,
        'grid_y', 6,
        'grid_w', 6,
        'grid_h', 2,
        'viz_override', '{}'::jsonb
      ),
      jsonb_build_object(
        'view_title', 'Scopes',
        'widget_title', 'Scopes',
        'sort_order', 70,
        'column_span', 1,
        'grid_x', 6,
        'grid_y', 6,
        'grid_w', 6,
        'grid_h', 2,
        'viz_override', '{}'::jsonb
      ),
      jsonb_build_object(
        'view_title', 'Access Audit Entries',
        'widget_title', 'Access Audit Entries',
        'sort_order', 80,
        'column_span', 1,
        'grid_x', 0,
        'grid_y', 8,
        'grid_w', 6,
        'grid_h', 2,
        'viz_override', '{}'::jsonb
      ),
      jsonb_build_object(
        'view_title', 'Break-Glass Grants',
        'widget_title', 'Break-Glass Grants',
        'sort_order', 90,
        'column_span', 1,
        'grid_x', 6,
        'grid_y', 8,
        'grid_w', 6,
        'grid_h', 2,
        'viz_override', '{}'::jsonb
      )
    );

    PERFORM portal.sp_seed_operator_dashboard(
      p_scope_id => v_scope.scope_id,
      p_title => 'Platform Operations',
      p_description => 'Workflow execution, worker health, users, roles, scopes, organizations, access audit, and break-glass oversight.',
      p_layout_json => jsonb_build_object('dashboardFilters', '[]'::jsonb),
      p_visibility => 'scope',
      p_widgets => v_platform_widgets
    );

    -- Dashboard 2: Inventory (generic GoliathApp inv.* module; renders empty cleanly when no inventory rows exist)
    IF v_scope.organization_id IS NOT NULL
       AND (v_has_inv_items OR v_has_inv_pos OR v_has_inv_supplier_items) THEN
      v_inventory_widgets := jsonb_build_array(
        jsonb_build_object(
          'view_title', 'Inventory On-Hand by Item',
          'widget_title', 'Inventory On-Hand by Item',
          'sort_order', 10,
          'column_span', 1,
          'grid_x', 0,
          'grid_y', 0,
          'grid_w', 6,
          'grid_h', 2,
          'viz_override', '{}'::jsonb
        ),
        jsonb_build_object(
          'view_title', 'Purchase Orders',
          'widget_title', 'Purchase Orders',
          'sort_order', 20,
          'column_span', 1,
          'grid_x', 6,
          'grid_y', 0,
          'grid_w', 6,
          'grid_h', 2,
          'viz_override', '{}'::jsonb
        ),
        jsonb_build_object(
          'view_title', 'Inventory Items',
          'widget_title', 'Inventory Items',
          'sort_order', 30,
          'column_span', 1,
          'grid_x', 0,
          'grid_y', 2,
          'grid_w', 6,
          'grid_h', 2,
          'viz_override', '{}'::jsonb
        ),
        jsonb_build_object(
          'view_title', 'Supplier Catalog Items',
          'widget_title', 'Supplier Catalog Items',
          'sort_order', 40,
          'column_span', 1,
          'grid_x', 6,
          'grid_y', 2,
          'grid_w', 6,
          'grid_h', 2,
          'viz_override', '{}'::jsonb
        )
      );

      PERFORM portal.sp_seed_operator_dashboard(
        p_scope_id => v_scope.scope_id,
        p_title => 'Inventory',
        p_description => 'Generic GoliathApp inventory overview: stock on hand, items, purchase orders, and supplier catalog.',
        p_layout_json => jsonb_build_object('dashboardFilters', '[]'::jsonb),
        p_visibility => 'scope',
        p_widgets => v_inventory_widgets
      );
    END IF;
  END LOOP;
END
$seed_views$;

COMMIT;
