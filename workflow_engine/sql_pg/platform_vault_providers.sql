/*
  GP-32 B: pluggable vault providers (OpenBao default).

  - portal.key_provider_kind: registry of key provider kinds with a production flag
    (replaces CK_portal_data_key_provider). G8: with the database setting
    production mode, data keys of a kind that is not production-allowed (always
    'local') are refused. Production mode is on when the session/database setting
    goliath.environment is 'production' OR the database-stored flag
    portal.database_environment says so. The stored flag exists for managed hosts
    (for example Neon) that reject ALTER DATABASE/ROLE ... SET goliath.environment;
    a session setting can only add production mode, never lift the stored flag.
  - Meta: platform/OpenBaoKeyProvider, abstract platform/SecretProvider,
    platform/LocalSecretProvider, platform/OpenBaoSecretProvider.
  - portal.sp_session_data_keys_for_rewrap: data keys still wrapped by an older
    KEK version (G1 rotation).
  - G6: wf.sp_worker_storage_credential_issue records a 'credential_issue' row in
    the storage ledger before a worker receives a vault-issued storage credential;
    portal.fn_storage_credential_reconciliation lists accesses without an issuance
    and issuances never used.

  Idempotent. UTC timestamps only.
*/

BEGIN;

CREATE TABLE IF NOT EXISTS portal.key_provider_kind (
  kind text PRIMARY KEY,
  production_allowed boolean NOT NULL DEFAULT false,
  description text NULL,
  registered_by text NOT NULL DEFAULT 'platform',
  created_at_utc timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ck_portal_kpk_kind CHECK (kind ~ '^[a-z][a-z0-9_]{1,62}$'),
  CONSTRAINT ck_portal_kpk_local_never_production CHECK (kind <> 'local' OR NOT production_allowed)
);

REVOKE ALL ON portal.key_provider_kind FROM PUBLIC;

INSERT INTO portal.key_provider_kind (kind, production_allowed, description)
VALUES
  ('local', false, 'Filesystem KEK bundle (development and CI only)'),
  ('openbao', true, 'OpenBao Transit (default)'),
  ('azure_key_vault', true, 'Azure Key Vault (optional plugin)')
ON CONFLICT (kind) DO NOTHING;

DO $kpk_upgrade$
BEGIN
  INSERT INTO portal.key_provider_kind (kind, production_allowed, description, registered_by)
  SELECT DISTINCT dk.provider_kind, false, 'registered from existing data keys', 'migration'
  FROM portal.data_key dk
  WHERE dk.provider_kind ~ '^[a-z][a-z0-9_]{1,62}$'
  ON CONFLICT (kind) DO NOTHING;

  ALTER TABLE portal.data_key DROP CONSTRAINT IF EXISTS "CK_portal_data_key_provider";

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'fk_portal_data_key_provider_kind'
  ) THEN
    ALTER TABLE portal.data_key
      ADD CONSTRAINT fk_portal_data_key_provider_kind
      FOREIGN KEY (provider_kind) REFERENCES portal.key_provider_kind (kind);
  END IF;
END
$kpk_upgrade$;

-- Database-stored environment flag (singleton). Owner-only: no grants to PUBLIC,
-- goliath_portal or goliath_gateway; readable by them only through the boolean
-- portal.fn_is_production_database(). Written only by portal.sp_database_environment_set.
CREATE TABLE IF NOT EXISTS portal.database_environment (
  singleton boolean PRIMARY KEY DEFAULT true,
  environment text NOT NULL,
  set_by text NOT NULL DEFAULT session_user,
  set_at_utc timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ck_portal_database_environment_singleton CHECK (singleton),
  CONSTRAINT ck_portal_database_environment_value CHECK (environment IN ('development', 'production'))
);

REVOKE ALL ON portal.database_environment FROM PUBLIC;

-- Production when EITHER the goliath.environment setting OR the stored flag says so.
-- SECURITY DEFINER so callers need no table access; the setting is only ever ORed in,
-- so a session can never downgrade a database whose stored flag is 'production'.
CREATE OR REPLACE FUNCTION portal.fn_is_production_database()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = portal, pg_temp
AS $$
  SELECT lower(COALESCE(current_setting('goliath.environment', true), '')) IN ('prod', 'production')
      OR COALESCE(
           (SELECT lower(e.environment) IN ('prod', 'production')
              FROM portal.database_environment e
             WHERE e.singleton),
           false);
$$;

-- Owner/superuser helper: SELECT portal.sp_database_environment_set('production');
-- Moving a production database back needs p_allow_downgrade => true (deliberate, never accidental).
CREATE OR REPLACE FUNCTION portal.sp_database_environment_set(
  p_environment text,
  p_allow_downgrade boolean DEFAULT false
)
RETURNS text
LANGUAGE plpgsql
SET search_path = portal, pg_temp
AS $$
DECLARE
  v_env text;
  v_current text;
BEGIN
  v_env := CASE lower(btrim(COALESCE(p_environment, '')))
    WHEN 'production' THEN 'production'
    WHEN 'prod' THEN 'production'
    WHEN 'development' THEN 'development'
    WHEN 'dev' THEN 'development'
    ELSE NULL
  END;
  IF v_env IS NULL THEN
    RAISE EXCEPTION 'DATABASE_ENVIRONMENT_INVALID: expected production or development'
      USING ERRCODE = '22023';
  END IF;

  SELECT e.environment INTO v_current FROM portal.database_environment e WHERE e.singleton;
  IF v_current = 'production' AND v_env <> 'production' AND NOT COALESCE(p_allow_downgrade, false) THEN
    RAISE EXCEPTION 'DATABASE_ENVIRONMENT_DOWNGRADE_REFUSED: pass p_allow_downgrade => true to leave production'
      USING ERRCODE = '42501';
  END IF;

  INSERT INTO portal.database_environment (singleton, environment, set_by, set_at_utc)
  VALUES (true, v_env, session_user, now())
  ON CONFLICT (singleton) DO UPDATE
    SET environment = EXCLUDED.environment,
        set_by = EXCLUDED.set_by,
        set_at_utc = EXCLUDED.set_at_utc;
  RETURN v_env;
END;
$$;

REVOKE EXECUTE ON FUNCTION portal.sp_database_environment_set(text, boolean) FROM PUBLIC;

CREATE OR REPLACE FUNCTION portal.fn_trg_data_key_provider_policy()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = portal, pg_temp
AS $$
BEGIN
  IF portal.fn_is_production_database() AND NOT EXISTS (
    SELECT 1 FROM portal.key_provider_kind k
    WHERE k.kind = NEW.provider_kind AND k.production_allowed
  ) THEN
    RAISE EXCEPTION 'KEY_PROVIDER_NOT_ALLOWED_IN_PRODUCTION: %', NEW.provider_kind
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_data_key_provider_policy ON portal.data_key;
CREATE TRIGGER trg_data_key_provider_policy
  BEFORE INSERT OR UPDATE OF provider_kind ON portal.data_key
  FOR EACH ROW EXECUTE FUNCTION portal.fn_trg_data_key_provider_policy();

DO $vault_meta$
DECLARE
  v_text bigint;
  v_entity int;
  v_kp int;
  v_obk int;
  v_sp int;
  v_cls int;
BEGIN
  SELECT id INTO v_text FROM wf.data_type WHERE name = 'platform/security/Text' AND version = '1.0';
  SELECT c."ID" INTO v_entity FROM "Meta"."Classes" c WHERE c."Name" = 'platform/Entity' LIMIT 1;
  SELECT c."ID" INTO v_kp FROM "Meta"."Classes" c WHERE c."Name" = 'platform/KeyProvider';
  IF v_entity IS NULL OR v_text IS NULL OR v_kp IS NULL THEN
    RETURN;
  END IF;

  INSERT INTO "Meta"."Classes" ("Name", "ParentID", "IsAbstract")
  SELECT 'platform/OpenBaoKeyProvider', v_kp, false
  WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Classes" c WHERE c."Name" = 'platform/OpenBaoKeyProvider');

  INSERT INTO "Meta"."Classes" ("Name", "ParentID", "IsAbstract")
  SELECT 'platform/SecretProvider', v_entity, true
  WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Classes" c WHERE c."Name" = 'platform/SecretProvider');
  UPDATE "Meta"."Classes" SET "IsAbstract" = true
  WHERE "Name" = 'platform/SecretProvider' AND NOT "IsAbstract";
  SELECT c."ID" INTO v_sp FROM "Meta"."Classes" c WHERE c."Name" = 'platform/SecretProvider';

  INSERT INTO "Meta"."Classes" ("Name", "ParentID", "IsAbstract")
  SELECT v.name, v_sp, false
  FROM (VALUES ('platform/LocalSecretProvider'), ('platform/OpenBaoSecretProvider')) AS v(name)
  WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Classes" c WHERE c."Name" = v.name);

  PERFORM "Meta".sp_backfill_all_class_hierarchies();

  -- platform/KeyProvider gains RewrapKey (default: unwrap + wrap in process).
  INSERT INTO "Meta"."Methods" ("ClassID", "Name", "Description", "ImplKind", "ImplRef", "IsAbstract", "RequiresStepUp", "StepUpMaxAgeSeconds")
  SELECT v_kp, 'RewrapKey', 'Re-wrap a data key under the active KEK version', NULL, NULL, true, true, 300
  WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Methods" x WHERE x."ClassID" = v_kp AND x."Name" = 'RewrapKey');

  SELECT c."ID" INTO v_obk FROM "Meta"."Classes" c WHERE c."Name" = 'platform/OpenBaoKeyProvider';
  INSERT INTO "Meta"."Fields" ("ClassID", "Name", "TypeID", "Required", "Description")
  SELECT v_obk, f.name, v_text, f.req, f.descr
  FROM (VALUES
    ('Address', true, 'OpenBao https address (GOLIATH_OPENBAO_ADDR)'),
    ('Namespace', false, 'Optional OpenBao namespace'),
    ('TransitMount', true, 'Transit mount path (default transit)'),
    ('TransitKey', true, 'Transit key name (default goliath-kek)'),
    ('AuthMethod', true, 'approle or token; secrets are read from files, never stored here'),
    ('CaCertPath', false, 'CA bundle for the OpenBao listener certificate')
  ) AS f(name, req, descr)
  WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Fields" x WHERE x."ClassID" = v_obk AND x."Name" = f.name);

  INSERT INTO "Meta"."Methods" ("ClassID", "Name", "Description", "ImplKind", "ImplRef", "IsAbstract", "RequiresStepUp", "StepUpMaxAgeSeconds")
  SELECT v_obk, m.name, m.descr, 'python', m.impl_ref, false, m.step_up, m.max_age
  FROM (VALUES
    ('WrapKey', 'Transit encrypt of a data key', 'goliath_app.security.openbao:openbao_wrap_key', false, NULL::int),
    ('UnwrapKey', 'Transit decrypt of a data key', 'goliath_app.security.openbao:openbao_unwrap_key', false, NULL::int),
    ('RewrapKey', 'Transit rewrap to the latest key version', 'goliath_app.security.openbao:openbao_rewrap_key', true, 300),
    ('RotateKek', 'Rotate the Transit key (adds a version)', 'goliath_app.security.openbao:openbao_rotate_kek', true, 300),
    ('RetireKekVersionsBelow', 'Raise min_decryption_version after re-wrapping', 'goliath_app.security.openbao:openbao_retire_kek_versions_below', true, 300),
    ('DestroyKey', 'Block a destroyed data key', 'goliath_app.security.openbao:openbao_destroy_key', true, 300)
  ) AS m(name, descr, impl_ref, step_up, max_age)
  WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Methods" x WHERE x."ClassID" = v_obk AND x."Name" = m.name);

  INSERT INTO "Meta"."Fields" ("ClassID", "Name", "TypeID", "Required", "Description")
  SELECT v_sp, f.name, v_text, true, f.descr
  FROM (VALUES
    ('Label', 'Display label'),
    ('ProviderKind', 'Secret provider kind (openbao, local, or a registered plugin)')
  ) AS f(name, descr)
  WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Fields" x WHERE x."ClassID" = v_sp AND x."Name" = f.name);

  INSERT INTO "Meta"."Methods" ("ClassID", "Name", "Description", "ImplKind", "ImplRef", "IsAbstract", "RequiresStepUp", "StepUpMaxAgeSeconds")
  SELECT v_sp, m.name, m.descr, NULL, NULL, true, m.step_up, m.max_age
  FROM (VALUES
    ('ReadSecret', 'Read a versioned secret', false, NULL::int),
    ('WriteSecret', 'Write a new secret version', true, 300),
    ('IssueDatabaseCredential', 'Issue a short-lived database login', false, NULL::int),
    ('RevokeLease', 'Revoke an issued credential lease', true, 300)
  ) AS m(name, descr, step_up, max_age)
  WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Methods" x WHERE x."ClassID" = v_sp AND x."Name" = m.name);

  SELECT c."ID" INTO v_cls FROM "Meta"."Classes" c WHERE c."Name" = 'platform/OpenBaoSecretProvider';
  INSERT INTO "Meta"."Fields" ("ClassID", "Name", "TypeID", "Required", "Description")
  SELECT v_cls, f.name, v_text, f.req, f.descr
  FROM (VALUES
    ('Address', true, 'OpenBao https address (GOLIATH_OPENBAO_ADDR)'),
    ('Namespace', false, 'Optional OpenBao namespace'),
    ('KvMount', true, 'KV v2 mount (default goliath-kv)'),
    ('DatabaseMount', true, 'Database secrets engine mount (default database)'),
    ('AuthMethod', true, 'approle or token; secrets are read from files, never stored here')
  ) AS f(name, req, descr)
  WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Fields" x WHERE x."ClassID" = v_cls AND x."Name" = f.name);

  INSERT INTO "Meta"."Methods" ("ClassID", "Name", "Description", "ImplKind", "ImplRef", "IsAbstract", "RequiresStepUp", "StepUpMaxAgeSeconds")
  SELECT v_cls, m.name, m.descr, 'python', m.impl_ref, false, m.step_up, m.max_age
  FROM (VALUES
    ('ReadSecret', 'KV v2 read', 'goliath_app.security.openbao:openbao_read_secret', false, NULL::int),
    ('WriteSecret', 'KV v2 write (new version)', 'goliath_app.security.openbao:openbao_write_secret', true, 300),
    ('IssueDatabaseCredential', 'Database secrets engine login', 'goliath_app.security.openbao:openbao_issue_database_credential', false, NULL::int),
    ('RevokeLease', 'Revoke a lease', 'goliath_app.security.openbao:openbao_revoke_lease', true, 300)
  ) AS m(name, descr, impl_ref, step_up, max_age)
  WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Methods" x WHERE x."ClassID" = v_cls AND x."Name" = m.name);

  SELECT c."ID" INTO v_cls FROM "Meta"."Classes" c WHERE c."Name" = 'platform/LocalSecretProvider';
  INSERT INTO "Meta"."Fields" ("ClassID", "Name", "TypeID", "Required", "Description")
  SELECT v_cls, 'StoreFilePath', v_text, true, 'JSON secret file (refused in production)'
  WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Fields" x WHERE x."ClassID" = v_cls AND x."Name" = 'StoreFilePath');

  UPDATE "Meta"."Fields" f SET "Description" = 'Registered key provider kind (portal.key_provider_kind)'
  FROM "Meta"."Classes" c
  WHERE f."ClassID" = c."ID" AND c."Name" = 'platform/DataKey' AND f."Name" = 'ProviderKind';

  UPDATE "Meta"."Fields" f SET "Description" = 'meta_field, credential, blind_index, or storage_object'
  FROM "Meta"."Classes" c
  WHERE f."ClassID" = c."ID" AND c."Name" = 'platform/DataKey' AND f."Name" = 'Purpose';
END
$vault_meta$;

SELECT portal.sp_platform_god_architect_class_acl_sync();

-- G1: data keys still wrapped by an older KEK version, for re-wrapping after rotation.
CREATE OR REPLACE FUNCTION portal.sp_session_data_keys_for_rewrap(
  p_session_token text,
  p_provider_kind text,
  p_current_kek_version text,
  p_limit integer DEFAULT 500
)
RETURNS TABLE (
  data_key_id text,
  kek_version text,
  wrapped_key_b64 text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = portal, "RBAC", pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_ctx record;
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_security_admin_require(p_session_token, NULL) LIMIT 1;
  RETURN QUERY
  SELECT dk.data_key_id, dk.kek_version, dk.wrapped_key_b64
  FROM portal.data_key dk
  WHERE dk.provider_kind = p_provider_kind
    AND dk.status <> 'DESTROYED'
    AND dk.wrapped_key_b64 IS NOT NULL
    AND dk.kek_version IS DISTINCT FROM p_current_kek_version
    AND (dk.scope_id IS NULL OR dk.scope_id = v_ctx.active_scope_id)
  ORDER BY dk.created_at_utc, dk.data_key_id
  LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 500), 5000));
END;
$$;

-- G6/G3: storage ledger supports credential_issue, data_key_issue, and data_key_release operations.
DO $storage_op$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'CK_portal_storage_access_operation'
      AND (
        pg_get_constraintdef(oid) NOT LIKE '%credential_issue%'
        OR pg_get_constraintdef(oid) NOT LIKE '%data_key_issue%'
        OR pg_get_constraintdef(oid) NOT LIKE '%data_key_release%'
      )
  ) THEN
    ALTER TABLE portal.storage_access_audit DROP CONSTRAINT "CK_portal_storage_access_operation";
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CK_portal_storage_access_operation') THEN
    ALTER TABLE portal.storage_access_audit
      ADD CONSTRAINT "CK_portal_storage_access_operation"
      CHECK (operation IN (
        'read', 'write', 'list', 'delete', 'presign', 'head', 'copy',
        'credential_issue', 'data_key_issue', 'data_key_release'
      ));
  END IF;
END
$storage_op$;

-- G2: verify a JSON payload/context explicitly references the requested endpoint or its credential_ref.
CREATE OR REPLACE FUNCTION wf.fn_jsonb_references_storage_endpoint(
  p_doc jsonb,
  p_endpoint_name text,
  p_credential_name text DEFAULT NULL,
  p_depth integer DEFAULT 0
)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = wf, pg_temp
AS $$
DECLARE
  v_kind text;
  v_key text;
  v_val jsonb;
  v_elem jsonb;
BEGIN
  IF p_doc IS NULL OR p_depth > 16 THEN
    RETURN false;
  END IF;
  v_kind := jsonb_typeof(p_doc);
  IF v_kind = 'object' THEN
    IF (
      (p_doc ->> 'authMode' = 'credential_ref' OR p_doc -> 'credentials' ->> 'authMode' = 'credential_ref')
      AND (
        p_doc ->> 'storageEndpointName' = p_endpoint_name
        OR p_doc -> 'credentials' ->> 'storageEndpointName' = p_endpoint_name
        OR (
          p_credential_name IS NOT NULL
          AND (
            p_doc ->> 'credentialName' = p_credential_name
            OR p_doc -> 'credentials' ->> 'credentialName' = p_credential_name
          )
        )
      )
    ) THEN
      RETURN true;
    END IF;
    FOR v_key, v_val IN SELECT * FROM jsonb_each(p_doc) LOOP
      IF jsonb_typeof(v_val) = 'string'
         AND (v_key IN ('storageEndpointName', 'storage_endpoint_name', 'storageEndpoint')
              OR v_key ~ '^[a-z][A-Za-z0-9]*StorageEndpoint$')
         AND (v_val #>> '{}') = p_endpoint_name THEN
        RETURN true;
      END IF;
      IF jsonb_typeof(v_val) IN ('object', 'array')
         AND wf.fn_jsonb_references_storage_endpoint(v_val, p_endpoint_name, p_credential_name, p_depth + 1) THEN
        RETURN true;
      END IF;
    END LOOP;
  ELSIF v_kind = 'array' THEN
    FOR v_elem IN SELECT jsonb_array_elements(p_doc) LOOP
      IF jsonb_typeof(v_elem) IN ('object', 'array')
         AND wf.fn_jsonb_references_storage_endpoint(v_elem, p_endpoint_name, p_credential_name, p_depth + 1) THEN
        RETURN true;
      END IF;
    END LOOP;
  END IF;
  RETURN false;
END;
$$;

REVOKE EXECUTE ON FUNCTION wf.fn_jsonb_references_storage_endpoint(jsonb, text, text, integer) FROM PUBLIC;

CREATE OR REPLACE FUNCTION wf.sp_worker_storage_credential_issue(
  p_worker_id bigint,
  p_session_token text,
  p_identity_token text,
  p_client_ip text,
  p_storage_endpoint_name text,
  p_node_execution_id bigint,
  p_correlation_id text,
  p_outcome text DEFAULT 'allowed',
  p_error_code text DEFAULT NULL
)
RETURNS TABLE (
  audit_id bigint,
  provider text,
  bucket_or_container text,
  object_prefix text,
  credential_name text,
  secret_ref text,
  recorded_at_utc timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = wf, portal, cfg, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_outcome text := lower(btrim(COALESCE(p_outcome, 'allowed')));
  v_corr text := btrim(COALESCE(p_correlation_id, ''));
  v_ep record;
  v_cred record;
  v_ref text;
  v_bucket text;
  v_prefix text;
  v_instance bigint;
  v_input_json jsonb;
  v_context_json jsonb;
  v_authorized boolean := false;
  v_user_id integer;
  v_audit_id bigint;
  v_ts timestamptz;
BEGIN
  CALL wf.wf_worker_authenticate(p_worker_id, p_session_token, p_identity_token, p_client_ip);

  IF v_corr !~ '^[A-Za-z0-9._:-]{8,128}$' THEN
    RAISE EXCEPTION 'correlation_id is required (8-128 characters [A-Za-z0-9._:-])' USING ERRCODE = '22023';
  END IF;
  IF v_outcome NOT IN ('allowed', 'error') THEN
    RAISE EXCEPTION 'invalid credential issue outcome %', p_outcome USING ERRCODE = '22023';
  END IF;

  SELECT ne.workflow_instance_id, ne.input_json, wi.context_json
  INTO v_instance, v_input_json, v_context_json
  FROM wf.task_lease tl
  JOIN wf.node_execution ne ON ne.id = tl.node_execution_id
  JOIN wf.workflow_instance wi ON wi.id = ne.workflow_instance_id
  WHERE tl.node_execution_id = p_node_execution_id
    AND tl.worker_id = p_worker_id
    AND tl.lease_expires_at_utc > now();
  IF v_instance IS NULL THEN
    RAISE EXCEPTION 'worker holds no active lease on node execution %', p_node_execution_id
      USING ERRCODE = '42501';
  END IF;

  SELECT e.* INTO v_ep
  FROM cfg.storage_endpoint e
  WHERE e.name = btrim(COALESCE(p_storage_endpoint_name, '')) AND e.status = 'published'
  ORDER BY e.id DESC
  LIMIT 1;
  IF v_ep.id IS NULL THEN
    RAISE EXCEPTION 'published storage endpoint % not found', p_storage_endpoint_name USING ERRCODE = 'P0002';
  END IF;

  SELECT c.* INTO v_cred
  FROM cfg.credential c
  WHERE (v_ep.credential_id IS NOT NULL AND c.id = v_ep.credential_id)
     OR (v_ep.credential_id IS NULL AND c.name = v_ep.credential_name AND c.status = 'published')
  ORDER BY c.id DESC
  LIMIT 1;
  v_ref := NULLIF(btrim(COALESCE(v_cred.secret_json ->> 'secretRef', '')), '');
  IF v_cred.id IS NULL OR v_cred.auth_mode <> 'vault_ref' OR v_ref IS NULL THEN
    RAISE EXCEPTION 'storage endpoint % has no vault-backed credential (auth_mode vault_ref with secretRef)',
      v_ep.name USING ERRCODE = '22023';
  END IF;

  -- G2: endpoint must be explicitly bound to the leased task, workflow context, or linked study/site assets.
  v_authorized :=
    wf.fn_jsonb_references_storage_endpoint(v_input_json, v_ep.name, v_cred.name, 0)
    OR wf.fn_jsonb_references_storage_endpoint(v_context_json, v_ep.name, v_cred.name, 0)
    OR EXISTS (
      SELECT 1
      FROM cfg.study_instance_link l
      JOIN cfg.study s ON s.id = l.study_row_id
      WHERE l.workflow_instance_id = v_instance
        AND (
          (
            jsonb_typeof(s.document_json -> 'storage') = 'object'
            AND EXISTS (
              SELECT 1
              FROM jsonb_each_text(s.document_json -> 'storage') kv(k, v)
              WHERE kv.k LIKE '%EndpointId' AND kv.v = v_ep.id::text
            )
          )
          OR EXISTS (
            SELECT 1
            FROM cfg.site_reference_asset sra
            JOIN cfg.reference_asset ra ON ra.id = sra.reference_asset_id
            WHERE l.site_id IS NOT NULL
              AND sra.site_id = l.site_id
              AND ra.storage_endpoint_id = v_ep.id
          )
        )
    );
  IF NOT COALESCE(v_authorized, false) THEN
    RAISE EXCEPTION 'storage endpoint % is not authorized for node execution %', v_ep.name, p_node_execution_id
      USING ERRCODE = '42501';
  END IF;

  v_bucket := COALESCE(
    NULLIF(v_ep.location_json ->> 'bucket', ''),
    NULLIF(v_ep.location_json ->> 'container', ''),
    NULLIF(v_ep.location_json ->> 'uri', ''),
    v_ep.name
  );
  v_prefix := COALESCE(NULLIF(v_ep.location_json ->> 'prefix', ''), '*');

  SELECT w.rbac_user_id INTO v_user_id FROM wf.worker w WHERE w.id = p_worker_id;

  INSERT INTO portal.storage_access_audit (
    actor_kind, actor_user_id, worker_id, workflow_instance_id, node_execution_id,
    storage_endpoint_name, provider, operation, bucket_or_container, object_key,
    outcome, error_code, client_ip, correlation_id
  ) VALUES (
    'worker', v_user_id, p_worker_id, v_instance, p_node_execution_id,
    v_ep.name, v_ep.provider, 'credential_issue', v_bucket, v_prefix,
    v_outcome, NULLIF(btrim(COALESCE(p_error_code, '')), ''), p_client_ip, v_corr
  )
  RETURNING portal.storage_access_audit.audit_id, portal.storage_access_audit.recorded_at_utc
  INTO v_audit_id, v_ts;

  RETURN QUERY SELECT v_audit_id, v_ep.provider, v_bucket, v_prefix, v_cred.name,
    CASE WHEN v_outcome = 'allowed' THEN v_ref END, v_ts;
END;
$$;

-- G6: reconcile worker storage accesses against recorded credential issuances.
CREATE OR REPLACE FUNCTION portal.fn_storage_credential_reconciliation(
  p_since_utc timestamptz DEFAULT now() - interval '7 days'
)
RETURNS TABLE (
  finding text,
  correlation_id text,
  worker_id bigint,
  storage_endpoint_name text,
  issued_at_utc timestamptz,
  access_count bigint,
  first_access_at_utc timestamptz,
  last_access_at_utc timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = portal, cfg, pg_temp
AS $$
  WITH issued AS (
    SELECT a.correlation_id, a.worker_id, a.storage_endpoint_name, min(a.recorded_at_utc) AS issued_at_utc
    FROM portal.storage_access_audit a
    WHERE a.operation = 'credential_issue' AND a.outcome = 'allowed'
      AND a.recorded_at_utc >= p_since_utc
      AND NOT EXISTS (
        SELECT 1 FROM portal.storage_access_audit e
        WHERE e.operation = 'credential_issue' AND e.outcome = 'error'
          AND e.correlation_id = a.correlation_id
      )
    GROUP BY a.correlation_id, a.worker_id, a.storage_endpoint_name
  ),
  vault_endpoints AS (
    SELECT DISTINCT i.storage_endpoint_name FROM issued i
    UNION
    SELECT DISTINCT e.name AS storage_endpoint_name
    FROM cfg.storage_endpoint e
    JOIN cfg.credential c
      ON (e.credential_id IS NOT NULL AND c.id = e.credential_id)
      OR (e.credential_id IS NULL AND c.name = e.credential_name AND c.status = 'published')
    WHERE e.status = 'published' AND c.auth_mode = 'vault_ref'
  ),
  accesses AS (
    SELECT a.correlation_id, a.worker_id, a.storage_endpoint_name,
           count(*) AS n, min(a.recorded_at_utc) AS first_at, max(a.recorded_at_utc) AS last_at
    FROM portal.storage_access_audit a
    WHERE a.actor_kind = 'worker'
      AND a.operation NOT IN ('credential_issue', 'data_key_issue', 'data_key_release')
      AND a.recorded_at_utc >= p_since_utc
    GROUP BY a.correlation_id, a.worker_id, a.storage_endpoint_name
  )
  SELECT 'access_without_issuance', x.correlation_id, x.worker_id, x.storage_endpoint_name,
         NULL::timestamptz, x.n, x.first_at, x.last_at
  FROM accesses x
  WHERE x.storage_endpoint_name IN (SELECT v.storage_endpoint_name FROM vault_endpoints v)
    AND NOT EXISTS (
      SELECT 1 FROM issued i
      WHERE i.correlation_id = x.correlation_id AND i.worker_id = x.worker_id
        AND i.storage_endpoint_name = x.storage_endpoint_name
    )
  UNION ALL
  SELECT 'access_before_issuance', x.correlation_id, x.worker_id, x.storage_endpoint_name,
         i.issued_at_utc, x.n, x.first_at, x.last_at
  FROM accesses x
  JOIN issued i ON i.correlation_id = x.correlation_id AND i.worker_id = x.worker_id
               AND i.storage_endpoint_name = x.storage_endpoint_name
  WHERE x.first_at < i.issued_at_utc
  UNION ALL
  SELECT 'issued_not_used', i.correlation_id, i.worker_id, i.storage_endpoint_name,
         i.issued_at_utc, 0::bigint, NULL::timestamptz, NULL::timestamptz
  FROM issued i
  WHERE NOT EXISTS (
    SELECT 1 FROM accesses x
    WHERE x.correlation_id = i.correlation_id AND x.worker_id = i.worker_id
      AND x.storage_endpoint_name = i.storage_endpoint_name
  )
  ORDER BY 1, 5 NULLS LAST, 2;
$$;

REVOKE EXECUTE ON FUNCTION portal.fn_storage_credential_reconciliation(timestamptz) FROM PUBLIC;

-- G3: Authorize a worker's active task lease and storage endpoint/object scope BEFORE
-- calling the KeyProvider to wrap a new storage_object DEK.
CREATE OR REPLACE FUNCTION wf.sp_worker_storage_data_key_authorize(
  p_worker_id bigint,
  p_session_token text,
  p_identity_token text,
  p_client_ip text,
  p_storage_endpoint_name text,
  p_object_key text,
  p_node_execution_id bigint
)
RETURNS TABLE (
  workflow_instance_id bigint,
  study_row_id bigint,
  site_id bigint,
  provider text,
  bucket_or_container text,
  object_prefix text,
  lease_expires_at_utc timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = wf, portal, cfg, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_ep_name text := btrim(COALESCE(p_storage_endpoint_name, ''));
  v_obj_key text := btrim(COALESCE(p_object_key, ''));
  v_instance bigint;
  v_lease_exp timestamptz;
  v_input_json jsonb;
  v_context_json jsonb;
  v_ep record;
  v_cred_name text;
  v_authorized boolean := false;
  v_bucket text;
  v_prefix text;
  v_study_row_id bigint;
  v_site_id bigint;
BEGIN
  CALL wf.wf_worker_authenticate(p_worker_id, p_session_token, p_identity_token, p_client_ip);

  IF v_ep_name = '' OR v_obj_key = '' THEN
    RAISE EXCEPTION 'storage_endpoint_name and object_key are required' USING ERRCODE = '22023';
  END IF;

  SELECT ne.workflow_instance_id, ne.input_json, wi.context_json, tl.lease_expires_at_utc
  INTO v_instance, v_input_json, v_context_json, v_lease_exp
  FROM wf.task_lease tl
  JOIN wf.node_execution ne ON ne.id = tl.node_execution_id
  JOIN wf.workflow_instance wi ON wi.id = ne.workflow_instance_id
  WHERE tl.node_execution_id = p_node_execution_id
    AND tl.worker_id = p_worker_id
    AND tl.lease_expires_at_utc > now();
  IF v_instance IS NULL THEN
    RAISE EXCEPTION 'worker holds no active lease on node execution %', p_node_execution_id
      USING ERRCODE = '42501';
  END IF;

  SELECT e.* INTO v_ep
  FROM cfg.storage_endpoint e
  WHERE e.name = v_ep_name AND e.status = 'published'
  ORDER BY e.id DESC
  LIMIT 1;
  IF v_ep.id IS NULL THEN
    RAISE EXCEPTION 'published storage endpoint % not found', p_storage_endpoint_name USING ERRCODE = 'P0002';
  END IF;

  SELECT c.name INTO v_cred_name
  FROM cfg.credential c
  WHERE (v_ep.credential_id IS NOT NULL AND c.id = v_ep.credential_id)
     OR (v_ep.credential_id IS NULL AND c.name = v_ep.credential_name AND c.status = 'published')
  ORDER BY c.id DESC
  LIMIT 1;

  v_authorized :=
    wf.fn_jsonb_references_storage_endpoint(v_input_json, v_ep.name, v_cred_name, 0)
    OR wf.fn_jsonb_references_storage_endpoint(v_context_json, v_ep.name, v_cred_name, 0)
    OR EXISTS (
      SELECT 1
      FROM cfg.study_instance_link l
      JOIN cfg.study s ON s.id = l.study_row_id
      WHERE l.workflow_instance_id = v_instance
        AND (
          (
            jsonb_typeof(s.document_json -> 'storage') = 'object'
            AND EXISTS (
              SELECT 1
              FROM jsonb_each_text(s.document_json -> 'storage') kv(k, v)
              WHERE kv.k LIKE '%EndpointId' AND kv.v = v_ep.id::text
            )
          )
          OR EXISTS (
            SELECT 1
            FROM cfg.site_reference_asset sra
            JOIN cfg.reference_asset ra ON ra.id = sra.reference_asset_id
            WHERE l.site_id IS NOT NULL
              AND sra.site_id = l.site_id
              AND ra.storage_endpoint_id = v_ep.id
          )
        )
    );
  IF NOT COALESCE(v_authorized, false) THEN
    RAISE EXCEPTION 'storage endpoint % is not authorized for node execution %', v_ep.name, p_node_execution_id
      USING ERRCODE = '42501';
  END IF;

  v_bucket := COALESCE(
    NULLIF(v_ep.location_json ->> 'bucket', ''),
    NULLIF(v_ep.location_json ->> 'container', ''),
    NULLIF(v_ep.location_json ->> 'uri', ''),
    v_ep.name
  );
  v_prefix := COALESCE(NULLIF(v_ep.location_json ->> 'prefix', ''), '*');

  IF NOT portal.fn_storage_object_key_within_prefix(v_obj_key, v_prefix) THEN
    RAISE EXCEPTION 'object_key % is outside endpoint % prefix %', v_obj_key, v_ep.name, v_prefix
      USING ERRCODE = '42501';
  END IF;

  SELECT l.study_row_id, l.site_id
  INTO v_study_row_id, v_site_id
  FROM cfg.study_instance_link l
  WHERE l.workflow_instance_id = v_instance
  ORDER BY l.id DESC
  LIMIT 1;

  RETURN QUERY
  SELECT v_instance, v_study_row_id, v_site_id, v_ep.provider, v_bucket, v_prefix, v_lease_exp;
END;
$$;

-- G3: Persist a wrapped storage_object data key for an active leased worker task and
-- append a data_key_issue row to portal.storage_access_audit.
CREATE OR REPLACE FUNCTION wf.sp_worker_storage_data_key_issue(
  p_worker_id bigint,
  p_session_token text,
  p_identity_token text,
  p_client_ip text,
  p_data_key_id text,
  p_storage_endpoint_name text,
  p_object_key text,
  p_subject_ref text,
  p_provider_kind text,
  p_provider_ref text,
  p_kek_version text,
  p_wrapped_key_b64 text,
  p_node_execution_id bigint,
  p_correlation_id text
)
RETURNS TABLE (
  audit_id bigint,
  data_key_id text,
  storage_endpoint_name text,
  provider text,
  bucket_or_container text,
  object_key text,
  subject_ref text,
  lease_expires_at_utc timestamptz,
  recorded_at_utc timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = wf, portal, cfg, pg_temp
SET "TimeZone" = 'UTC'
AS $$
#variable_conflict use_column
DECLARE
  v_corr text := btrim(COALESCE(p_correlation_id, ''));
  v_id text := NULLIF(btrim(COALESCE(p_data_key_id, '')), '');
  v_obj_key text := btrim(COALESCE(p_object_key, ''));
  v_auth record;
  v_sub text;
  v_user_id integer;
  v_audit_id bigint;
  v_ts timestamptz;
BEGIN
  IF v_corr !~ '^[A-Za-z0-9._:-]{8,128}$' THEN
    RAISE EXCEPTION 'correlation_id is required (8-128 characters [A-Za-z0-9._:-])' USING ERRCODE = '22023';
  END IF;
  IF v_id IS NULL OR NULLIF(btrim(COALESCE(p_wrapped_key_b64, '')), '') IS NULL THEN
    RAISE EXCEPTION 'data_key_id and wrapped_key_b64 are required' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_auth
  FROM wf.sp_worker_storage_data_key_authorize(
    p_worker_id, p_session_token, p_identity_token, p_client_ip,
    p_storage_endpoint_name, v_obj_key, p_node_execution_id
  )
  LIMIT 1;

  v_sub := COALESCE(
    NULLIF(btrim(COALESCE(p_subject_ref, '')), ''),
    format('storage:%s:%s', btrim(p_storage_endpoint_name), v_obj_key)
  );

  SELECT w.rbac_user_id INTO v_user_id FROM wf.worker w WHERE w.id = p_worker_id;

  INSERT INTO portal.data_key (
    data_key_id, scope_id, subject_ref, purpose, provider_kind, provider_ref, kek_version, wrapped_key_b64, status
  ) VALUES (
    v_id,
    NULL,
    v_sub,
    'storage_object',
    p_provider_kind,
    p_provider_ref,
    p_kek_version,
    p_wrapped_key_b64,
    'ACTIVE'
  );

  INSERT INTO portal.storage_object_data_key (
    data_key_id, storage_endpoint_name, bucket_or_container, object_key,
    workflow_instance_id, study_row_id, site_id,
    created_by_actor_kind, created_by_worker_id, created_by_user_id
  ) VALUES (
    v_id, btrim(p_storage_endpoint_name), v_auth.bucket_or_container, v_obj_key,
    v_auth.workflow_instance_id, v_auth.study_row_id, v_auth.site_id,
    'worker', p_worker_id, v_user_id
  );

  INSERT INTO portal.storage_access_audit (
    actor_kind, actor_user_id, worker_id, workflow_instance_id, node_execution_id,
    storage_endpoint_name, provider, operation, bucket_or_container, object_key,
    outcome, client_ip, correlation_id
  ) VALUES (
    'worker', v_user_id, p_worker_id, v_auth.workflow_instance_id, p_node_execution_id,
    btrim(p_storage_endpoint_name), v_auth.provider, 'data_key_issue', v_auth.bucket_or_container, v_obj_key,
    'allowed', p_client_ip, v_corr
  )
  RETURNING portal.storage_access_audit.audit_id, portal.storage_access_audit.recorded_at_utc
  INTO v_audit_id, v_ts;

  RETURN QUERY
  SELECT
    v_audit_id,
    v_id,
    btrim(p_storage_endpoint_name),
    v_auth.provider,
    v_auth.bucket_or_container,
    v_obj_key,
    v_sub,
    v_auth.lease_expires_at_utc,
    v_ts;
END;
$$;

-- G3: Lease-bound, scope-bound release of a storage_object wrapped data key for a worker.
-- Fails closed on expired/missing lease, endpoint/object/study/site mismatch, or shredded key.
CREATE OR REPLACE FUNCTION wf.sp_worker_storage_data_key_release(
  p_worker_id bigint,
  p_session_token text,
  p_identity_token text,
  p_client_ip text,
  p_data_key_id text,
  p_storage_endpoint_name text,
  p_object_key text,
  p_node_execution_id bigint,
  p_correlation_id text
)
RETURNS TABLE (
  audit_id bigint,
  data_key_id text,
  storage_endpoint_name text,
  provider text,
  bucket_or_container text,
  object_key text,
  subject_ref text,
  provider_kind text,
  provider_ref text,
  kek_version text,
  wrapped_key_b64 text,
  lease_expires_at_utc timestamptz,
  recorded_at_utc timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = wf, portal, cfg, pg_temp
SET "TimeZone" = 'UTC'
AS $$
#variable_conflict use_column
DECLARE
  v_corr text := btrim(COALESCE(p_correlation_id, ''));
  v_id text := NULLIF(btrim(COALESCE(p_data_key_id, '')), '');
  v_ep_name text := btrim(COALESCE(p_storage_endpoint_name, ''));
  v_obj_key text := btrim(COALESCE(p_object_key, ''));
  v_auth record;
  v_row record;
  v_user_id integer;
  v_audit_id bigint;
  v_ts timestamptz;
BEGIN
  IF v_corr !~ '^[A-Za-z0-9._:-]{8,128}$' THEN
    RAISE EXCEPTION 'correlation_id is required (8-128 characters [A-Za-z0-9._:-])' USING ERRCODE = '22023';
  END IF;
  IF v_id IS NULL THEN
    RAISE EXCEPTION 'data_key_id is required' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_auth
  FROM wf.sp_worker_storage_data_key_authorize(
    p_worker_id, p_session_token, p_identity_token, p_client_ip,
    v_ep_name, v_obj_key, p_node_execution_id
  )
  LIMIT 1;

  SELECT
    dk.data_key_id,
    dk.subject_ref,
    dk.purpose,
    dk.provider_kind,
    dk.provider_ref,
    dk.kek_version,
    dk.wrapped_key_b64,
    dk.status::text AS status,
    sdk.storage_endpoint_name,
    sdk.bucket_or_container,
    sdk.object_key,
    sdk.workflow_instance_id,
    sdk.study_row_id,
    sdk.site_id
  INTO v_row
  FROM portal.data_key dk
  JOIN portal.storage_object_data_key sdk ON sdk.data_key_id = dk.data_key_id
  WHERE dk.data_key_id = v_id
    AND dk.purpose = 'storage_object';

  IF v_row.data_key_id IS NULL THEN
    RAISE EXCEPTION 'storage_object data key % not found', v_id USING ERRCODE = 'P0002';
  END IF;

  IF v_row.storage_endpoint_name <> v_ep_name OR v_row.object_key <> v_obj_key THEN
    RAISE EXCEPTION 'storage_object data key % is not bound to endpoint % and object %',
      v_id, v_ep_name, v_obj_key USING ERRCODE = '42501';
  END IF;

  -- Enforce study/site/instance scope binding when the key was created inside a workflow scope.
  IF v_row.study_row_id IS NOT NULL THEN
    IF v_auth.study_row_id IS DISTINCT FROM v_row.study_row_id
       OR (v_row.site_id IS NOT NULL AND v_auth.site_id IS DISTINCT FROM v_row.site_id) THEN
      RAISE EXCEPTION 'storage_object data key % is outside leased study/site scope', v_id
        USING ERRCODE = '42501';
    END IF;
  ELSIF v_row.workflow_instance_id IS NOT NULL THEN
    IF v_auth.workflow_instance_id IS DISTINCT FROM v_row.workflow_instance_id THEN
      RAISE EXCEPTION 'storage_object data key % is bound to a different workflow instance', v_id
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF v_row.status = 'DESTROYED' OR v_row.wrapped_key_b64 IS NULL THEN
    RAISE EXCEPTION 'DATA_KEY_DESTROYED: storage_object data key % has been shredded', v_id
      USING ERRCODE = '42501';
  END IF;

  SELECT w.rbac_user_id INTO v_user_id FROM wf.worker w WHERE w.id = p_worker_id;

  INSERT INTO portal.storage_access_audit (
    actor_kind, actor_user_id, worker_id, workflow_instance_id, node_execution_id,
    storage_endpoint_name, provider, operation, bucket_or_container, object_key,
    outcome, client_ip, correlation_id
  ) VALUES (
    'worker', v_user_id, p_worker_id, v_auth.workflow_instance_id, p_node_execution_id,
    v_row.storage_endpoint_name, v_auth.provider, 'data_key_release', v_row.bucket_or_container, v_row.object_key,
    'allowed', p_client_ip, v_corr
  )
  RETURNING portal.storage_access_audit.audit_id, portal.storage_access_audit.recorded_at_utc
  INTO v_audit_id, v_ts;

  RETURN QUERY
  SELECT
    v_audit_id,
    v_row.data_key_id,
    v_row.storage_endpoint_name,
    v_auth.provider,
    v_row.bucket_or_container,
    v_row.object_key,
    v_row.subject_ref,
    v_row.provider_kind,
    v_row.provider_ref,
    v_row.kek_version,
    v_row.wrapped_key_b64,
    v_auth.lease_expires_at_utc,
    v_ts;
END;
$$;

-- G3: Record a denied or failed worker data_key_issue / data_key_release attempt in the storage ledger.
CREATE OR REPLACE FUNCTION wf.sp_worker_storage_data_key_audit_event(
  p_worker_id bigint,
  p_session_token text,
  p_identity_token text,
  p_client_ip text,
  p_storage_endpoint_name text,
  p_object_key text,
  p_operation text,
  p_outcome text,
  p_error_code text,
  p_correlation_id text,
  p_node_execution_id bigint DEFAULT NULL
)
RETURNS TABLE (
  audit_id bigint,
  recorded_at_utc timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = wf, portal, cfg, pg_temp
SET "TimeZone" = 'UTC'
AS $$
#variable_conflict use_column
DECLARE
  v_op text := lower(btrim(COALESCE(p_operation, '')));
  v_outcome text := lower(btrim(COALESCE(p_outcome, '')));
  v_corr text := btrim(COALESCE(p_correlation_id, ''));
  v_ep_name text := COALESCE(NULLIF(btrim(COALESCE(p_storage_endpoint_name, '')), ''), 'unspecified');
  v_obj_key text := COALESCE(NULLIF(btrim(COALESCE(p_object_key, '')), ''), '*');
  v_provider text := 'unspecified';
  v_bucket text := v_ep_name;
  v_instance bigint;
  v_user_id integer;
  v_audit_id bigint;
  v_ts timestamptz;
BEGIN
  CALL wf.wf_worker_authenticate(p_worker_id, p_session_token, p_identity_token, p_client_ip);

  IF v_op NOT IN ('data_key_issue', 'data_key_release') THEN
    RAISE EXCEPTION 'invalid data key audit operation %', p_operation USING ERRCODE = '22023';
  END IF;
  IF v_outcome NOT IN ('denied', 'error') THEN
    RAISE EXCEPTION 'invalid data key audit outcome %', p_outcome USING ERRCODE = '22023';
  END IF;
  IF v_corr !~ '^[A-Za-z0-9._:-]{8,128}$' THEN
    RAISE EXCEPTION 'correlation_id is required (8-128 characters [A-Za-z0-9._:-])' USING ERRCODE = '22023';
  END IF;

  SELECT e.provider,
         COALESCE(
           NULLIF(e.location_json ->> 'bucket', ''),
           NULLIF(e.location_json ->> 'container', ''),
           NULLIF(e.location_json ->> 'uri', ''),
           e.name
         )
  INTO v_provider, v_bucket
  FROM cfg.storage_endpoint e
  WHERE e.name = v_ep_name
  ORDER BY e.id DESC
  LIMIT 1;

  IF p_node_execution_id IS NOT NULL THEN
    SELECT ne.workflow_instance_id INTO v_instance
    FROM wf.node_execution ne
    WHERE ne.id = p_node_execution_id;
  END IF;

  SELECT w.rbac_user_id INTO v_user_id FROM wf.worker w WHERE w.id = p_worker_id;

  INSERT INTO portal.storage_access_audit (
    actor_kind, actor_user_id, worker_id, workflow_instance_id, node_execution_id,
    storage_endpoint_name, provider, operation, bucket_or_container, object_key,
    outcome, error_code, client_ip, correlation_id
  ) VALUES (
    'worker', v_user_id, p_worker_id, v_instance, p_node_execution_id,
    v_ep_name, COALESCE(v_provider, 'unspecified'), v_op, COALESCE(v_bucket, v_ep_name), v_obj_key,
    v_outcome, NULLIF(btrim(COALESCE(p_error_code, '')), ''), p_client_ip, v_corr
  )
  RETURNING portal.storage_access_audit.audit_id, portal.storage_access_audit.recorded_at_utc
  INTO v_audit_id, v_ts;

  RETURN QUERY SELECT v_audit_id, v_ts;
END;
$$;

COMMIT;
