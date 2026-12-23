/*
  Least-privilege DB roles for portal direct connect vs worker gateway.
  Run as superuser / dba after portal and wf APIs are deployed.
*/

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'goliath_portal') THEN
    CREATE ROLE goliath_portal LOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'goliath_gateway') THEN
    CREATE ROLE goliath_gateway LOGIN;
  END IF;
END $$;

GRANT USAGE ON SCHEMA portal TO goliath_portal;

REVOKE ALL ON ALL TABLES IN SCHEMA portal FROM goliath_portal;
REVOKE ALL ON ALL TABLES IN SCHEMA cfg FROM goliath_portal;
REVOKE ALL ON ALL TABLES IN SCHEMA wf FROM goliath_portal;
REVOKE ALL ON ALL TABLES IN SCHEMA "RBAC" FROM goliath_portal;
REVOKE ALL ON ALL TABLES IN SCHEMA "Meta" FROM goliath_portal;

GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA portal TO goliath_portal;
ALTER DEFAULT PRIVILEGES IN SCHEMA portal GRANT EXECUTE ON FUNCTIONS TO goliath_portal;

REVOKE USAGE ON SCHEMA cfg FROM goliath_portal;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA cfg FROM goliath_portal;
REVOKE EXECUTE ON FUNCTION cfg.cfg_repo_get_credential_secret(text, text) FROM PUBLIC;

REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA wf FROM goliath_portal;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA portal FROM goliath_gateway;

GRANT USAGE ON SCHEMA wf TO goliath_gateway;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA wf TO goliath_gateway;
GRANT EXECUTE ON PROCEDURE wf.wf_worker_authenticate(bigint, text, text, text) TO goliath_gateway;
GRANT EXECUTE ON PROCEDURE wf.wf_worker_expire_stale_sessions() TO goliath_gateway;
GRANT EXECUTE ON PROCEDURE wf.sp_worker_fail_task(
  bigint, bigint, text, text, text, int, text
) TO goliath_gateway;
ALTER DEFAULT PRIVILEGES IN SCHEMA wf GRANT EXECUTE ON FUNCTIONS TO goliath_gateway;

-- Semantic read path: goliath_portal calls sp_run_semantic_request only (not filter/compiler internals).
DO $$
DECLARE
  v_sig regprocedure;
BEGIN
  FOR v_sig IN
    SELECT p.oid::regprocedure
    FROM pg_proc p
    INNER JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'portal'
      AND p.prokind = 'f'
      AND p.proname = ANY (
        ARRAY[
          'fn_semantic_compile_filter',
          'fn_semantic_core_filter_organizations',
          'fn_semantic_core_list_organizations',
          'fn_semantic_core_list_users',
          'fn_semantic_core_list_roles',
          'fn_semantic_core_list_scopes',
          'fn_semantic_core_list_access_audit',
          'fn_semantic_core_list_break_glass_grants',
          'fn_semantic_engine_list_workflow_runs',
          'fn_semantic_engine_workflow_runs_by_state',
          'fn_semantic_engine_list_workers',
          'fn_semantic_assert_safe_compiled_where',
          'fn_semantic_validate_params',
          'fn_semantic_property_json_type',
          'fn_semantic_property_allows_null',
          'fn_semantic_user_organization_ids',
          'fn_semantic_raise',
          'sp_semantic_seed_read_permission'
        ]
      )
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, goliath_portal', v_sig);
  END LOOP;

  FOR v_sig IN
    SELECT p.oid::regprocedure
    FROM pg_proc p
    INNER JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'portal'
      AND p.prokind = 'p'
      AND p.proname LIKE 'sp_semantic_register%'
  LOOP
    EXECUTE format('REVOKE EXECUTE ON PROCEDURE %s FROM PUBLIC, goliath_portal', v_sig);
  END LOOP;
END $$;

-- History ledger and signature internals (docs/history-and-audit.md): schema owner only; sessions use sp_session_*.
-- Ledger anchor procs (platform_ledger_anchors.sql) take a session token but read the full ledger
-- checkpoint, so they are schema owner only too: anchoring is an operator task, not a web portal action.
DO $$
DECLARE
  v_sig regprocedure;
BEGIN
  FOR v_sig IN
    SELECT p.oid::regprocedure
    FROM pg_proc p
    INNER JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'portal'
      AND p.prokind = 'f'
      AND (p.proname LIKE 'fn\_ledger\_%' OR p.proname LIKE 'sp\_ledger\_%'
           OR p.proname LIKE 'fn\_signature\_%'
           OR p.proname LIKE 'sp\_session\_ledger\_anchor\_%')
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, goliath_portal', v_sig);
  END LOOP;
END $$;

REVOKE EXECUTE ON FUNCTION portal.sp_platform_god_architect_class_acl_sync() FROM PUBLIC, goliath_portal;
REVOKE EXECUTE ON FUNCTION portal.sp_security_meta_grant_god_architect_to_user(integer)
  FROM PUBLIC, goliath_portal, goliath_gateway;
REVOKE EXECUTE ON FUNCTION portal.fn_session_role_permission_assert_editable(integer, integer, integer, integer, text)
  FROM PUBLIC, goliath_portal, goliath_gateway;

-- Phase 1 internal security/audit helpers: callable only by SECURITY DEFINER session procs or schema owner.
DO $$
DECLARE
  v_sig regprocedure;
BEGIN
  FOR v_sig IN
    SELECT p.oid::regprocedure
    FROM pg_proc p
    INNER JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'portal'
      AND p.prokind = 'f'
      AND p.proname = ANY (
        ARRAY[
          'fn_evaluate_idp_assurance',
          'fn_session_assert_step_up',
          'fn_access_audit_append',
          'fn_access_audit_append_rows',
          'fn_class_audits_reads',
          'fn_active_break_glass_grant_id',
          'fn_guard_break_glass_role_permissions',
          'sp_break_glass_expire_due',
          'fn_security_incident_class_id',
          'fn_security_incident_no_delete',
          'fn_validate_restricted_ciphertext',
          'fn_trg_meta_objvalues_restricted_ciphertext',
          'sp_replay_shred_ledger',
          'fn_compute_ledger_checkpoint_bundle',
          'fn_ledger_anchor_guard',
          'fn_strip_entity_restricted_json',
          'fn_guided_instance_assert_scope'
        ]
      )
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, goliath_portal', v_sig);
  END LOOP;
END $$;

REVOKE EXECUTE ON FUNCTION wf.fn_sanitize_worker_error(integer, text) FROM PUBLIC, goliath_portal, goliath_gateway;
REVOKE EXECUTE ON FUNCTION wf.fn_validate_worker_output_json(bigint, jsonb) FROM PUBLIC, goliath_portal, goliath_gateway;
REVOKE EXECUTE ON FUNCTION wf.fn_validate_output_node(jsonb, jsonb, text, integer) FROM PUBLIC, goliath_portal, goliath_gateway;

-- Vault providers (GP-32 B): reconciliation and the provider-policy trigger are owner-only;
-- the gateway issues storage credentials through wf.sp_worker_storage_credential_issue only.
REVOKE EXECUTE ON FUNCTION portal.fn_storage_credential_reconciliation(timestamptz) FROM PUBLIC, goliath_portal, goliath_gateway;
REVOKE EXECUTE ON FUNCTION portal.fn_trg_data_key_provider_policy() FROM PUBLIC, goliath_portal, goliath_gateway;
-- Database-stored production flag: owner-only table and setter; the roles see only the boolean
-- portal.fn_is_production_database().
REVOKE ALL ON TABLE portal.database_environment FROM PUBLIC, goliath_portal, goliath_gateway;
REVOKE EXECUTE ON FUNCTION portal.sp_database_environment_set(text, boolean) FROM PUBLIC, goliath_portal, goliath_gateway;
REVOKE EXECUTE ON FUNCTION wf.fn_jsonb_references_storage_endpoint(jsonb, text, text, integer) FROM PUBLIC, goliath_portal, goliath_gateway;
REVOKE EXECUTE ON FUNCTION wf.sp_worker_storage_credential_issue(bigint, text, text, text, text, bigint, text, text, text) FROM PUBLIC, goliath_portal;
GRANT EXECUTE ON FUNCTION wf.sp_worker_storage_credential_issue(bigint, text, text, text, text, bigint, text, text, text) TO goliath_gateway;

-- G3: storage_object data-key table is owner-only; worker key issuance/release is gateway-only.
REVOKE ALL ON TABLE portal.storage_object_data_key FROM PUBLIC, goliath_portal, goliath_gateway;
REVOKE EXECUTE ON FUNCTION wf.sp_worker_storage_data_key_authorize(bigint, text, text, text, text, text, bigint) FROM PUBLIC, goliath_portal;
GRANT EXECUTE ON FUNCTION wf.sp_worker_storage_data_key_authorize(bigint, text, text, text, text, text, bigint) TO goliath_gateway;
REVOKE EXECUTE ON FUNCTION wf.sp_worker_storage_data_key_issue(bigint, text, text, text, text, text, text, text, text, text, text, text, bigint, text) FROM PUBLIC, goliath_portal;
GRANT EXECUTE ON FUNCTION wf.sp_worker_storage_data_key_issue(bigint, text, text, text, text, text, text, text, text, text, text, text, bigint, text) TO goliath_gateway;
REVOKE EXECUTE ON FUNCTION wf.sp_worker_storage_data_key_release(bigint, text, text, text, text, text, text, bigint, text) FROM PUBLIC, goliath_portal;
GRANT EXECUTE ON FUNCTION wf.sp_worker_storage_data_key_release(bigint, text, text, text, text, text, text, bigint, text) TO goliath_gateway;
REVOKE EXECUTE ON FUNCTION wf.sp_worker_storage_data_key_audit_event(bigint, text, text, text, text, text, text, text, text, text, bigint) FROM PUBLIC, goliath_portal;
GRANT EXECUTE ON FUNCTION wf.sp_worker_storage_data_key_audit_event(bigint, text, text, text, text, text, text, text, text, text, bigint) TO goliath_gateway;

REVOKE ALL ON ALL TABLES IN SCHEMA inv FROM PUBLIC, goliath_portal;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA inv FROM PUBLIC, goliath_portal;

DO $$
DECLARE
  v_sig regprocedure;
BEGIN
  FOR v_sig IN
    SELECT p.oid::regprocedure
    FROM pg_proc p
    INNER JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'inv'
      AND p.prokind = 'f'
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, goliath_portal', v_sig);
  END LOOP;
END $$;

-- Inventory action handlers (goliath_app/inv/db.py) log in as goliath_inv: stock procedures only.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'goliath_inv') THEN
    CREATE ROLE goliath_inv LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END $$;

GRANT USAGE ON SCHEMA inv TO goliath_inv;
GRANT EXECUTE ON FUNCTION inv.sp_stock_receive(integer, integer, integer, integer, numeric, text, numeric)
  TO goliath_inv;
GRANT EXECUTE ON FUNCTION inv.sp_stock_adjust(integer, integer, integer, numeric, text) TO goliath_inv;
GRANT EXECUTE ON FUNCTION inv.sp_stock_issue_stub(integer, integer, integer, numeric, text, text)
  TO goliath_inv;

GRANT SELECT ON portal.mv_security_effective_grants TO goliath_portal;
-- portal.external_identity_link_audit is an audit ledger: no direct portal reads
-- (the REVOKE ALL ON ALL TABLES above also clears grants from earlier releases).

-- Privileged view/dashboard seed helpers: schema owner / DBA release automation only.
REVOKE EXECUTE ON FUNCTION portal.sp_seed_operator_view(
  integer, text, text, text, text, text, jsonb, text, integer
) FROM PUBLIC, goliath_portal, goliath_gateway;
REVOKE EXECUTE ON FUNCTION portal.sp_seed_operator_dashboard(
  integer, text, text, jsonb, text, jsonb, integer
) FROM PUBLIC, goliath_portal, goliath_gateway;

-- Enum types and internal nav-seed helpers added in platform_nav_rbac_and_meta_lifecycle.sql.
GRANT USAGE ON TYPE
  portal.meta_delete_policy,
  portal.meta_object_status,
  portal.nav_access_level,
  portal.access_effect
TO goliath_portal;

REVOKE EXECUTE ON FUNCTION portal.sp_nav_set_node_permissions(text, text, text, boolean)
  FROM PUBLIC, goliath_portal, goliath_gateway;
REVOKE EXECUTE ON FUNCTION portal.sp_set_role_nav_access(
  integer, integer, integer, portal.nav_access_level, portal.access_effect, boolean
) FROM PUBLIC, goliath_portal, goliath_gateway;
REVOKE EXECUTE ON FUNCTION portal.fn_scope_organization_id(integer)
  FROM PUBLIC, goliath_portal, goliath_gateway;
REVOKE EXECUTE ON FUNCTION portal.fn_meta_class_assert_editable(integer, integer, integer, text)
  FROM PUBLIC, goliath_portal, goliath_gateway;

-- Defense-in-depth PostgreSQL Row-Level Security (RLS) on sensitive platform tables.
-- Non-owner roles (goliath_portal, goliath_gateway, goliath_inv) see zero rows on direct
-- table queries even if a SELECT grant is accidentally added; SECURITY DEFINER owner
-- stored procedures remain unaffected.
DO $$
DECLARE
  v_tbl text;
  v_targets text[] := ARRAY[
    '"Meta"."Objs"',
    '"Meta"."ObjValues"',
    'portal.data_key',
    'portal.access_audit',
    'cfg.credential',
    'portal.restricted_blind_index'
  ];
BEGIN
  FOREACH v_tbl IN ARRAY v_targets LOOP
    IF to_regclass(v_tbl) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', v_tbl);
      EXECUTE format('DROP POLICY IF EXISTS p_goliath_deny_direct_non_owner ON %s', v_tbl);
      EXECUTE format(
        'CREATE POLICY p_goliath_deny_direct_non_owner ON %s FOR ALL USING (false) WITH CHECK (false)',
        v_tbl
      );
    END IF;
  END LOOP;
END $$;
