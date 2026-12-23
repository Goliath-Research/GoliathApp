/*
  W11 — Pluggable KeyProvider (abstract platform/KeyProvider + LocalKeyProvider + AzureKeyVaultKeyProvider) & platform/DataKey
  W12 — Restricted Meta field ciphertext enforcement & keyed blind index
  W13 — Encrypted cfg.credential ciphertext columns & key rotation
  G1  — Live restricted Meta field write encryption & authorized read decryption helpers
  G3  — storage_object data keys, object-scope binding, and audited key release

  Idempotent: safe to re-run with apply_schema.sh. UTC timestamps only.
*/

BEGIN;

DO $restricted_perm_seed$
DECLARE
  v_class_id int;
  v_obj_id int;
  v_op_id int;
  v_bg_role int;
  v_perm_id int;
BEGIN
  SELECT c."ID" INTO v_class_id
  FROM "Meta"."Classes" c
  WHERE c."Name" = 'portal/NavNode'
  LIMIT 1;

  IF v_class_id IS NOT NULL THEN
    SELECT o."ID" INTO v_obj_id FROM "Meta"."Objs" o ORDER BY o."ID" LIMIT 1;
    IF v_obj_id IS NULL THEN
      INSERT INTO "Meta"."Objs" ("ClassID") VALUES (v_class_id)
      RETURNING "ID" INTO v_obj_id;
    END IF;

    SELECT op."ID" INTO v_op_id
    FROM "Meta"."Operations" op
    WHERE op."Name" = 'meta.permission_anchor'
    LIMIT 1;

    IF v_op_id IS NULL THEN
      INSERT INTO "Meta"."Operations" ("Name", "ClassID")
      VALUES ('meta.permission_anchor', v_class_id)
      RETURNING "ID" INTO v_op_id;
    END IF;

    INSERT INTO "RBAC"."Permissions" ("Name", "ObjID", "OperationID")
    SELECT 'meta.restricted.read', v_obj_id, v_op_id
    WHERE NOT EXISTS (
      SELECT 1 FROM "RBAC"."Permissions" p WHERE p."Name" = 'meta.restricted.read'
    );

    SELECT p."ID" INTO v_perm_id
    FROM "RBAC"."Permissions" p
    WHERE p."Name" = 'meta.restricted.read'
    LIMIT 1;

    SELECT r."ID" INTO v_bg_role
    FROM "RBAC"."Roles" r
    WHERE r."Name" = 'break_glass'
    LIMIT 1;

    IF v_perm_id IS NOT NULL AND v_bg_role IS NOT NULL THEN
      INSERT INTO "RBAC"."Role_Permissions" ("RoleID", "PermissionID")
      VALUES (v_bg_role, v_perm_id)
      ON CONFLICT DO NOTHING;
    END IF;
  END IF;
END
$restricted_perm_seed$;

CREATE TABLE IF NOT EXISTS portal.data_key (
  data_key_id text PRIMARY KEY,
  scope_id integer NULL REFERENCES "RBAC"."Scopes" ("ScopeID"),
  subject_ref text NULL,
  purpose text NOT NULL,
  provider_kind text NOT NULL,
  provider_ref text NOT NULL,
  kek_version text NOT NULL,
  wrapped_key_b64 text NULL,
  status varchar(24) NOT NULL DEFAULT 'ACTIVE',
  created_at_utc timestamptz NOT NULL DEFAULT now(),
  rotated_at_utc timestamptz NULL,
  destroyed_at_utc timestamptz NULL,
  CONSTRAINT "CK_portal_data_key_purpose"
    CHECK (purpose IN ('meta_field', 'credential', 'blind_index', 'storage_object')),
  CONSTRAINT "CK_portal_data_key_provider"
    CHECK (provider_kind IN ('local', 'azure_key_vault')),
  CONSTRAINT "CK_portal_data_key_status"
    CHECK (status IN ('ACTIVE', 'ROTATED', 'DESTROYED'))
);

DO $data_key_purpose_upgrade$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'CK_portal_data_key_purpose'
      AND pg_get_constraintdef(oid) NOT LIKE '%storage_object%'
  ) THEN
    ALTER TABLE portal.data_key DROP CONSTRAINT "CK_portal_data_key_purpose";
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CK_portal_data_key_purpose') THEN
    ALTER TABLE portal.data_key
      ADD CONSTRAINT "CK_portal_data_key_purpose"
      CHECK (purpose IN ('meta_field', 'credential', 'blind_index', 'storage_object'));
  END IF;
END
$data_key_purpose_upgrade$;

CREATE INDEX IF NOT EXISTS "IX_portal_data_key_subject"
  ON portal.data_key (scope_id, subject_ref, purpose, status);

REVOKE ALL ON portal.data_key FROM PUBLIC;

-- G3: Object-scope binding for purpose='storage_object' data keys.
CREATE TABLE IF NOT EXISTS portal.storage_object_data_key (
  data_key_id text PRIMARY KEY REFERENCES portal.data_key (data_key_id) ON DELETE CASCADE,
  storage_endpoint_name text NOT NULL,
  bucket_or_container text NOT NULL,
  object_key text NOT NULL,
  workflow_instance_id bigint NULL REFERENCES wf.workflow_instance (id) ON DELETE SET NULL,
  study_row_id bigint NULL,
  site_id bigint NULL,
  created_by_actor_kind text NOT NULL DEFAULT 'portal',
  created_by_worker_id bigint NULL,
  created_by_user_id integer NULL,
  created_at_utc timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "CK_portal_storage_object_data_key_actor"
    CHECK (created_by_actor_kind IN ('portal', 'worker'))
);

DO $storage_object_data_key_fk_upgrade$
DECLARE
  v_conname text;
BEGIN
  FOR v_conname IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'portal.storage_object_data_key'::regclass
      AND contype = 'f'
      AND confrelid = 'wf.workflow_instance'::regclass
      AND confdeltype <> 'n'
  LOOP
    EXECUTE format(
      'ALTER TABLE portal.storage_object_data_key DROP CONSTRAINT %I',
      v_conname
    );
  END LOOP;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'portal.storage_object_data_key'::regclass
      AND contype = 'f'
      AND confrelid = 'wf.workflow_instance'::regclass
      AND confdeltype = 'n'
  ) THEN
    ALTER TABLE portal.storage_object_data_key
      ADD CONSTRAINT storage_object_data_key_workflow_instance_id_fkey
      FOREIGN KEY (workflow_instance_id)
      REFERENCES wf.workflow_instance (id)
      ON DELETE SET NULL;
  END IF;
END
$storage_object_data_key_fk_upgrade$;

CREATE INDEX IF NOT EXISTS "IX_portal_storage_object_data_key_scope"
  ON portal.storage_object_data_key (storage_endpoint_name, object_key);

CREATE INDEX IF NOT EXISTS "IX_portal_storage_object_data_key_instance"
  ON portal.storage_object_data_key (workflow_instance_id)
  WHERE workflow_instance_id IS NOT NULL;

REVOKE ALL ON portal.storage_object_data_key FROM PUBLIC;

CREATE TABLE IF NOT EXISTS portal.restricted_blind_index (
  obj_id integer NOT NULL REFERENCES "Meta"."Objs" ("ID") ON DELETE CASCADE,
  class_id integer NOT NULL REFERENCES "Meta"."Classes" ("ID"),
  field_name text NOT NULL,
  token_hash bytea NOT NULL,
  data_key_id text NOT NULL,
  created_at_utc timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "PK_portal_restricted_blind_index" PRIMARY KEY (obj_id, class_id, field_name)
);

CREATE INDEX IF NOT EXISTS "IX_portal_restricted_blind_index_lookup"
  ON portal.restricted_blind_index (class_id, field_name, token_hash);

REVOKE ALL ON portal.restricted_blind_index FROM PUBLIC;

ALTER TABLE cfg.credential
  ADD COLUMN IF NOT EXISTS secret_ciphertext_json jsonb NULL;

ALTER TABLE cfg.credential
  ADD COLUMN IF NOT EXISTS data_key_id text NULL;

ALTER TABLE cfg.credential
  ADD COLUMN IF NOT EXISTS rotated_at_utc timestamptz NULL;

DO $key_provider_meta$
DECLARE
  v_text bigint;
  v_bool bigint;
  v_ts bigint;
  v_entity int;
  v_kp int;
  v_local int;
  v_akv int;
  v_dk int;
BEGIN
  SELECT id INTO v_text FROM wf.data_type WHERE name = 'platform/security/Text' AND version = '1.0';
  SELECT id INTO v_bool FROM wf.data_type WHERE name = 'platform/security/Boolean' AND version = '1.0';
  SELECT id INTO v_ts FROM wf.data_type WHERE name = 'platform/security/Timestamp' AND version = '1.0';
  SELECT c."ID" INTO v_entity FROM "Meta"."Classes" c WHERE c."Name" = 'platform/Entity' LIMIT 1;

  IF v_entity IS NULL OR v_text IS NULL OR v_bool IS NULL OR v_ts IS NULL THEN
    RETURN;
  END IF;

  -- Abstract base class: platform/KeyProvider
  INSERT INTO "Meta"."Classes" ("Name", "ParentID", "IsAbstract")
  SELECT 'platform/KeyProvider', v_entity, true
  WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Classes" c WHERE c."Name" = 'platform/KeyProvider');

  UPDATE "Meta"."Classes"
  SET "IsAbstract" = true
  WHERE "Name" = 'platform/KeyProvider' AND NOT "IsAbstract";

  SELECT c."ID" INTO v_kp FROM "Meta"."Classes" c WHERE c."Name" = 'platform/KeyProvider';

  IF v_kp IS NOT NULL THEN
    INSERT INTO "Meta"."Fields" ("ClassID", "Name", "TypeID", "Required", "Description")
    SELECT v_kp, f.name, f.type_id, f.req, f.descr
    FROM (VALUES
      ('Label', v_text, true, 'Display label'),
      ('ProviderKind', v_text, true, 'Key provider kind'),
      ('ActiveKeyVersion', v_text, true, 'Active key-encryption key version')
    ) AS f(name, type_id, req, descr)
    WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Fields" x WHERE x."ClassID" = v_kp AND x."Name" = f.name);

    INSERT INTO "Meta"."Methods" ("ClassID", "Name", "Description", "ImplKind", "ImplRef", "IsAbstract", "RequiresStepUp", "StepUpMaxAgeSeconds")
    SELECT v_kp, m.name, m.descr, NULL, NULL, true, m.step_up, m.max_age
    FROM (VALUES
      ('WrapKey', 'Wrap a plaintext data key using the active KEK', false, NULL::int),
      ('UnwrapKey', 'Unwrap a wrapped data key using the stored KEK version', false, NULL::int),
      ('RotateKek', 'Rotate the key-encryption key and increment ActiveKeyVersion', true, 300),
      ('DestroyKey', 'Destroy cryptographic key material irreversibly', true, 300)
    ) AS m(name, descr, step_up, max_age)
    WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Methods" x WHERE x."ClassID" = v_kp AND x."Name" = m.name);
  END IF;

  -- Concrete providers and DataKey class
  INSERT INTO "Meta"."Classes" ("Name", "ParentID", "IsAbstract")
  SELECT v.name, v.parent_id, false
  FROM (VALUES
    ('platform/LocalKeyProvider', v_kp),
    ('platform/AzureKeyVaultKeyProvider', v_kp),
    ('platform/DataKey', v_entity)
  ) AS v(name, parent_id)
  WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Classes" c WHERE c."Name" = v.name);

  PERFORM "Meta".sp_backfill_all_class_hierarchies();

  SELECT c."ID" INTO v_local FROM "Meta"."Classes" c WHERE c."Name" = 'platform/LocalKeyProvider';
  IF v_local IS NOT NULL THEN
    INSERT INTO "Meta"."Fields" ("ClassID", "Name", "TypeID", "Required", "Description")
    SELECT v_local, f.name, f.type_id, f.req, f.descr
    FROM (VALUES
      ('KeyFilePath', v_text, true, 'Filesystem KEK bundle path (refused in production)'),
      ('AllowNonProductionOnly', v_bool, true, 'Must remain true; refused when NODE_ENV/GOLIATH_ENV is production')
    ) AS f(name, type_id, req, descr)
    WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Fields" x WHERE x."ClassID" = v_local AND x."Name" = f.name);

    INSERT INTO "Meta"."Methods" ("ClassID", "Name", "Description", "ImplKind", "ImplRef", "IsAbstract", "RequiresStepUp", "StepUpMaxAgeSeconds")
    SELECT v_local, m.name, m.descr, 'python', m.impl_ref, false, m.step_up, m.max_age
    FROM (VALUES
      ('WrapKey', 'Local KEK wrap implementation', 'goliath_app.security.key_providers:local_wrap_key', false, NULL::int),
      ('UnwrapKey', 'Local KEK unwrap implementation', 'goliath_app.security.key_providers:local_unwrap_key', false, NULL::int),
      ('RotateKek', 'Rotate local KEK version', 'goliath_app.security.key_providers:local_rotate_kek', true, 300),
      ('DestroyKey', 'Destroy local/data key irreversibly', 'goliath_app.security.key_providers:local_destroy_key', true, 300)
    ) AS m(name, descr, impl_ref, step_up, max_age)
    WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Methods" x WHERE x."ClassID" = v_local AND x."Name" = m.name);
  END IF;

  SELECT c."ID" INTO v_akv FROM "Meta"."Classes" c WHERE c."Name" = 'platform/AzureKeyVaultKeyProvider';
  IF v_akv IS NOT NULL THEN
    INSERT INTO "Meta"."Fields" ("ClassID", "Name", "TypeID", "Required", "Description")
    SELECT v_akv, f.name, f.type_id, f.req, f.descr
    FROM (VALUES
      ('VaultUrl', v_text, true, 'Azure Key Vault base URI'),
      ('KeyName', v_text, true, 'Azure Key Vault KEK name'),
      ('KeyVersion', v_text, false, 'Optional fixed KEK version'),
      ('TenantId', v_text, false, 'Optional Entra tenant id')
    ) AS f(name, type_id, req, descr)
    WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Fields" x WHERE x."ClassID" = v_akv AND x."Name" = f.name);

    INSERT INTO "Meta"."Methods" ("ClassID", "Name", "Description", "ImplKind", "ImplRef", "IsAbstract", "RequiresStepUp", "StepUpMaxAgeSeconds")
    SELECT v_akv, m.name, m.descr, 'python', m.impl_ref, false, m.step_up, m.max_age
    FROM (VALUES
      ('WrapKey', 'Azure Key Vault wrapKey adapter', 'goliath_app.security.key_providers:akv_wrap_key', false, NULL::int),
      ('UnwrapKey', 'Azure Key Vault unwrapKey adapter', 'goliath_app.security.key_providers:akv_unwrap_key', false, NULL::int),
      ('RotateKek', 'Rotate Azure Key Vault KEK version', 'goliath_app.security.key_providers:akv_rotate_kek', true, 300),
      ('DestroyKey', 'Mark wrapped DEK destroyed cleanly', 'goliath_app.security.key_providers:akv_destroy_key', true, 300)
    ) AS m(name, descr, impl_ref, step_up, max_age)
    WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Methods" x WHERE x."ClassID" = v_akv AND x."Name" = m.name);
  END IF;

  SELECT c."ID" INTO v_dk FROM "Meta"."Classes" c WHERE c."Name" = 'platform/DataKey';
  IF v_dk IS NOT NULL THEN
    INSERT INTO "Meta"."Fields" ("ClassID", "Name", "TypeID", "Required", "Description")
    SELECT v_dk, f.name, f.type_id, f.req, f.descr
    FROM (VALUES
      ('Label', v_text, true, 'Display label'),
      ('DataKeyId', v_text, true, 'Opaque data-key identifier'),
      ('SubjectRef', v_text, false, 'Per-subject scope identifier'),
      ('Purpose', v_text, true, 'meta_field, credential, blind_index, or storage_object'),
      ('ProviderKind', v_text, true, 'local or azure_key_vault'),
      ('ProviderRef', v_text, true, 'Typed reference to KeyProvider instance'),
      ('KekVersion', v_text, true, 'Wrapping KEK version'),
      ('Status', v_text, true, 'ACTIVE, ROTATED, or DESTROYED'),
      ('CreatedAtUtc', v_ts, true, 'Key creation UTC timestamp'),
      ('RotatedAtUtc', v_ts, false, 'Last KEK re-wrap UTC timestamp'),
      ('DestroyedAtUtc', v_ts, false, 'Crypto-shred destruction UTC timestamp')
    ) AS f(name, type_id, req, descr)
    WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Fields" x WHERE x."ClassID" = v_dk AND x."Name" = f.name);
  END IF;
END
$key_provider_meta$;

SELECT portal.sp_platform_god_architect_class_acl_sync();

-- Strictly refuse any plaintext value for fields marked Sensitivity='restricted'.
CREATE OR REPLACE FUNCTION portal.fn_validate_restricted_ciphertext(
  p_class_id integer,
  p_data jsonb
)
RETURNS void
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = portal, "Meta", pg_temp
AS $$
DECLARE
  v_field record;
  v_val jsonb;
BEGIN
  IF p_class_id IS NULL OR p_data IS NULL OR jsonb_typeof(p_data) <> 'object' THEN
    RETURN;
  END IF;

  FOR v_field IN
    SELECT DISTINCT fr."Name" AS field_name
    FROM "Meta"."VClassFieldsResolved" fr
    WHERE fr."ClassID" = p_class_id
      AND fr."Sensitivity" = 'restricted'
  LOOP
    IF p_data ? v_field.field_name THEN
      v_val := p_data -> v_field.field_name;
      IF v_val IS NULL OR jsonb_typeof(v_val) = 'null' THEN
        CONTINUE;
      END IF;
      IF jsonb_typeof(v_val) <> 'object'
         OR COALESCE(v_val ->> '$goliath_enc', '') <> 'v1'
         OR COALESCE(v_val ->> 'alg', '') <> 'AES-256-GCM'
         OR NULLIF(btrim(COALESCE(v_val ->> 'data_key_id', '')), '') IS NULL
         OR NULLIF(btrim(COALESCE(v_val ->> 'nonce_b64', '')), '') IS NULL
         OR NULLIF(btrim(COALESCE(v_val ->> 'ciphertext_b64', '')), '') IS NULL THEN
        PERFORM portal.fn_semantic_raise(
          'GS400',
          format('restricted field %s must store AES-256-GCM ciphertext envelope ($goliath_enc=v1)', v_field.field_name)
        );
      END IF;
    END IF;
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION portal.fn_trg_meta_objvalues_restricted_ciphertext()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "Meta", pg_temp
AS $$
BEGIN
  PERFORM portal.fn_validate_restricted_ciphertext(NEW."ClassID", NEW."Data");
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_meta_objvalues_restricted_ciphertext ON "Meta"."ObjValues";
CREATE TRIGGER trg_meta_objvalues_restricted_ciphertext
  BEFORE INSERT OR UPDATE ON "Meta"."ObjValues"
  FOR EACH ROW EXECUTE FUNCTION portal.fn_trg_meta_objvalues_restricted_ciphertext();

CREATE OR REPLACE FUNCTION portal.sp_session_data_key_register(
  p_session_token text,
  p_data_key_id text,
  p_subject_ref text,
  p_purpose text,
  p_provider_kind text,
  p_provider_ref text,
  p_kek_version text,
  p_wrapped_key_b64 text
)
RETURNS TABLE (
  data_key_id text,
  status text,
  created_at_utc timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "Meta", "RBAC", pg_temp
SET "TimeZone" = 'UTC'
AS $$
#variable_conflict use_column
DECLARE
  v_ctx record;
  v_id text := NULLIF(btrim(COALESCE(p_data_key_id, '')), '');
  v_now timestamptz := now();
  v_cls int;
  v_obj int;
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_resolve(p_session_token) LIMIT 1;
  IF v_ctx.session_id IS NULL OR COALESCE(v_ctx.revoked, false) THEN
    PERFORM portal.fn_semantic_raise('GS401', 'session denied');
  END IF;
  IF v_ctx.active_scope_id IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS403', 'active scope required for data key registration');
  END IF;
  IF NOT portal.fn_session_meta_permission_in_active_scope(
    v_ctx.session_id, v_ctx.user_id, 'meta.object.write', v_ctx.active_scope_id
  ) AND NOT portal.fn_semantic_session_has_permission(v_ctx.user_id, 'platform.security.admin') THEN
    PERFORM portal.fn_semantic_raise('GS403', 'permission denied for data key registration');
  END IF;

  IF v_id IS NULL OR NULLIF(btrim(COALESCE(p_wrapped_key_b64, '')), '') IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS400', 'data_key_id and wrapped_key_b64 are required');
  END IF;

  INSERT INTO portal.data_key (
    data_key_id, scope_id, subject_ref, purpose, provider_kind, provider_ref, kek_version, wrapped_key_b64, status
  ) VALUES (
    v_id,
    v_ctx.active_scope_id,
    NULLIF(btrim(COALESCE(p_subject_ref, '')), ''),
    p_purpose,
    p_provider_kind,
    p_provider_ref,
    p_kek_version,
    p_wrapped_key_b64,
    'ACTIVE'
  );

  SELECT c."ID" INTO v_cls FROM "Meta"."Classes" c WHERE c."Name" = 'platform/DataKey' LIMIT 1;
  IF v_cls IS NOT NULL THEN
    PERFORM set_config('goliath.actor_user_id', v_ctx.user_id::text, true);
    PERFORM set_config('goliath.actor_session_id', v_ctx.session_id::text, true);
    v_obj := "Meta".sp_obj_insert(
      v_cls,
      jsonb_strip_nulls(jsonb_build_object(
        'Label', format('DataKey %s', v_id),
        'DataKeyId', v_id,
        'SubjectRef', NULLIF(btrim(COALESCE(p_subject_ref, '')), ''),
        'Purpose', p_purpose,
        'ProviderKind', p_provider_kind,
        'ProviderRef', p_provider_ref,
        'KekVersion', p_kek_version,
        'Status', 'ACTIVE',
        'CreatedAtUtc', to_char(v_now, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
      ))
    );
    INSERT INTO portal."ScopedMetaObjects" ("ObjID", "ScopeID")
    VALUES (v_obj, v_ctx.active_scope_id);
  END IF;

  RETURN QUERY SELECT v_id, 'ACTIVE'::text, v_now;
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_data_key_get(
  p_session_token text,
  p_data_key_id text
)
RETURNS TABLE (
  data_key_id text,
  subject_ref text,
  purpose text,
  provider_kind text,
  provider_ref text,
  kek_version text,
  wrapped_key_b64 text,
  status text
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
  SELECT * INTO v_ctx FROM portal.fn_session_resolve(p_session_token) LIMIT 1;
  IF v_ctx.session_id IS NULL OR COALESCE(v_ctx.revoked, false) THEN
    PERFORM portal.fn_semantic_raise('GS401', 'session denied');
  END IF;
  IF v_ctx.active_scope_id IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS403', 'active scope required');
  END IF;
  IF NOT portal.fn_session_has_active_role_selected(v_ctx.session_id) THEN
    PERFORM portal.fn_semantic_raise('GS403', 'portal active role required');
  END IF;
  IF NOT (
    portal.fn_session_has_permission(v_ctx.session_id, v_ctx.user_id, v_ctx.active_scope_id, 'meta.restricted.read')
    OR portal.fn_session_meta_permission_in_active_scope(v_ctx.session_id, v_ctx.user_id, 'meta.object.write', v_ctx.active_scope_id)
    OR portal.fn_session_has_permission(v_ctx.session_id, v_ctx.user_id, v_ctx.active_scope_id, 'platform.security.admin')
  ) THEN
    PERFORM portal.fn_semantic_raise('GS403', 'permission denied for data key access');
  END IF;

  RETURN QUERY
  SELECT
    dk.data_key_id,
    dk.subject_ref,
    dk.purpose,
    dk.provider_kind,
    dk.provider_ref,
    dk.kek_version,
    dk.wrapped_key_b64,
    dk.status::text
  FROM portal.data_key dk
  WHERE dk.data_key_id = p_data_key_id
    AND (dk.scope_id IS NULL OR dk.scope_id = v_ctx.active_scope_id);
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_data_key_get_for_subject(
  p_session_token text,
  p_subject_ref text,
  p_purpose text DEFAULT 'meta_field'
)
RETURNS TABLE (
  data_key_id text,
  provider_kind text,
  provider_ref text,
  kek_version text,
  wrapped_key_b64 text,
  status text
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
  SELECT * INTO v_ctx FROM portal.fn_session_resolve(p_session_token) LIMIT 1;
  IF v_ctx.session_id IS NULL OR COALESCE(v_ctx.revoked, false) THEN
    PERFORM portal.fn_semantic_raise('GS401', 'session denied');
  END IF;
  IF v_ctx.active_scope_id IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS403', 'active scope required');
  END IF;
  IF NOT portal.fn_session_has_active_role_selected(v_ctx.session_id) THEN
    PERFORM portal.fn_semantic_raise('GS403', 'portal active role required');
  END IF;
  IF NOT (
    portal.fn_session_has_permission(v_ctx.session_id, v_ctx.user_id, v_ctx.active_scope_id, 'meta.restricted.read')
    OR portal.fn_session_meta_permission_in_active_scope(v_ctx.session_id, v_ctx.user_id, 'meta.object.write', v_ctx.active_scope_id)
    OR portal.fn_session_has_permission(v_ctx.session_id, v_ctx.user_id, v_ctx.active_scope_id, 'platform.security.admin')
  ) THEN
    PERFORM portal.fn_semantic_raise('GS403', 'permission denied for data key access');
  END IF;

  RETURN QUERY
  SELECT
    dk.data_key_id,
    dk.provider_kind,
    dk.provider_ref,
    dk.kek_version,
    dk.wrapped_key_b64,
    dk.status::text
  FROM portal.data_key dk
  WHERE dk.scope_id = v_ctx.active_scope_id
    AND dk.subject_ref = p_subject_ref
    AND dk.purpose = p_purpose
    AND dk.status = 'ACTIVE'
  ORDER BY dk.created_at_utc DESC
  LIMIT 1;
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_data_key_rewrap(
  p_session_token text,
  p_data_key_id text,
  p_new_kek_version text,
  p_new_wrapped_key_b64 text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "RBAC", pg_temp
AS $$
DECLARE
  v_ctx record;
  v_status text;
  v_now timestamptz := now();
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_security_admin_require(p_session_token, NULL) LIMIT 1;

  SELECT dk.status INTO v_status
  FROM portal.data_key dk
  WHERE dk.data_key_id = p_data_key_id
    AND (dk.scope_id IS NULL OR dk.scope_id = v_ctx.active_scope_id);

  IF v_status IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS404', 'data key not found');
  END IF;
  IF v_status = 'DESTROYED' THEN
    PERFORM portal.fn_semantic_raise('GS409', 'cannot re-wrap a destroyed data key');
  END IF;

  UPDATE portal.data_key
  SET kek_version = p_new_kek_version,
      wrapped_key_b64 = p_new_wrapped_key_b64,
      rotated_at_utc = v_now
  WHERE data_key_id = p_data_key_id;

  PERFORM portal.fn_session_security_admin_audit(
    v_ctx.session_id,
    v_ctx.user_id,
    v_ctx.active_scope_id,
    'data_key.rewrap',
    jsonb_build_object('data_key_id', p_data_key_id, 'kek_version', p_new_kek_version)
  );
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_data_key_destroy(
  p_session_token text,
  p_data_key_id text,
  p_reason text DEFAULT 'manual key destruction'
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "RBAC", cfg, pg_temp
AS $$
DECLARE
  v_ctx record;
  v_now timestamptz := now();
  v_n int;
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_security_admin_require(p_session_token, NULL) LIMIT 1;
  PERFORM portal.fn_session_assert_step_up(v_ctx.session_id, 300, true);

  UPDATE portal.data_key dk
  SET wrapped_key_b64 = NULL,
      status = 'DESTROYED',
      destroyed_at_utc = v_now
  WHERE dk.data_key_id = p_data_key_id
    AND (dk.scope_id IS NULL OR dk.scope_id = v_ctx.active_scope_id)
    AND dk.status <> 'DESTROYED';
  GET DIAGNOSTICS v_n = ROW_COUNT;

  IF v_n = 0 THEN
    RETURN false;
  END IF;

  DELETE FROM portal.restricted_blind_index WHERE data_key_id = p_data_key_id;

  PERFORM portal.fn_session_security_admin_audit(
    v_ctx.session_id,
    v_ctx.user_id,
    v_ctx.active_scope_id,
    'data_key.destroy',
    jsonb_build_object('data_key_id', p_data_key_id, 'reason', p_reason)
  );

  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_meta_restricted_fields(
  p_session_token text,
  p_class_name text
)
RETURNS TABLE (field_name text, declared_on_class_name text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = portal, "Meta", "RBAC", pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_class_id int;
BEGIN
  v_class_id := portal.sp_session_meta_resolve_class(p_session_token, p_class_name);
  RETURN QUERY
  SELECT fr."Name"::text, dc."Name"::text
  FROM "Meta"."VClassFieldsResolved" fr
  JOIN "Meta"."Classes" dc ON dc."ID" = fr."DeclaredOnClassID"
  WHERE fr."ClassID" = v_class_id
    AND fr."Sensitivity" = 'restricted'
  ORDER BY fr."Name";
END;
$$;

-- G1: Resolve restricted fields for an existing Meta object without requiring meta.schema.read
-- or triggering a read-audit row (used by obj_get and obj_update).
CREATE OR REPLACE FUNCTION portal.sp_session_meta_obj_restricted_fields(
  p_session_token text,
  p_obj_id integer
)
RETURNS TABLE (
  class_id integer,
  class_name text,
  field_name text,
  declared_on_class_name text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = portal, "Meta", "RBAC", pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_ctx record;
  v_class_id int;
  v_class_name text;
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_resolve(p_session_token) LIMIT 1;
  IF v_ctx.session_id IS NULL OR COALESCE(v_ctx.revoked, false) THEN
    PERFORM portal.fn_semantic_raise('GS401', 'session denied');
  END IF;
  IF v_ctx.active_scope_id IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS403', 'active scope required for meta instance access');
  END IF;
  IF NOT portal.fn_session_has_active_role_selected(v_ctx.session_id) THEN
    PERFORM portal.fn_semantic_raise('GS403', 'portal active role required');
  END IF;

  PERFORM portal.fn_session_meta_assert_obj_in_active_scope(p_obj_id, v_ctx.active_scope_id);
  IF NOT (
    portal.fn_meta_effective_object_action(v_ctx.user_id, v_ctx.active_scope_id, p_obj_id, 'read', v_ctx.session_id)
    OR portal.fn_meta_effective_object_action(v_ctx.user_id, v_ctx.active_scope_id, p_obj_id, 'update', v_ctx.session_id)
  ) THEN
    PERFORM portal.fn_semantic_raise('GS403', 'meta object permission denied');
  END IF;

  SELECT o."ClassID"::integer, c."Name"::text
  INTO v_class_id, v_class_name
  FROM "Meta"."Objs" o
  JOIN "Meta"."Classes" c ON c."ID" = o."ClassID"
  WHERE o."ID" = p_obj_id;

  IF v_class_id IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS404', 'meta object not found');
  END IF;

  RETURN QUERY
  SELECT v_class_id, v_class_name, fr."Name"::text, dc."Name"::text
  FROM "Meta"."VClassFieldsResolved" fr
  JOIN "Meta"."Classes" dc ON dc."ID" = fr."DeclaredOnClassID"
  WHERE fr."ClassID" = v_class_id
    AND fr."Sensitivity" = 'restricted'
  ORDER BY fr."Name";
END;
$$;

-- G1: Fail-closed authorization check for decrypting restricted fields on a Meta object.
CREATE OR REPLACE FUNCTION portal.sp_session_can_decrypt_restricted(
  p_session_token text,
  p_obj_id integer
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = portal, "Meta", "RBAC", pg_temp
AS $$
DECLARE
  v_ctx record;
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_resolve(p_session_token) LIMIT 1;
  IF v_ctx.session_id IS NULL OR COALESCE(v_ctx.revoked, false) THEN
    PERFORM portal.fn_semantic_raise('GS401', 'session denied');
  END IF;
  IF v_ctx.active_scope_id IS NULL THEN
    RETURN false;
  END IF;
  IF NOT portal.fn_session_has_active_role_selected(v_ctx.session_id) THEN
    RETURN false;
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM portal."ScopedMetaObjects" sm
    WHERE sm."ObjID" = p_obj_id
      AND sm."ScopeID" = v_ctx.active_scope_id
  ) THEN
    RETURN false;
  END IF;
  IF NOT portal.fn_meta_effective_object_action(
    v_ctx.user_id, v_ctx.active_scope_id, p_obj_id, 'read', v_ctx.session_id
  ) THEN
    RETURN false;
  END IF;
  RETURN portal.fn_session_has_permission(
    v_ctx.session_id, v_ctx.user_id, v_ctx.active_scope_id, 'meta.restricted.read'
  );
END;
$$;

-- Migration helper: list live Meta.ObjValues rows and legacy ObjValuesHistory rows that still contain unencrypted restricted values.
CREATE OR REPLACE FUNCTION portal.sp_session_find_unencrypted_restricted_rows(
  p_session_token text,
  p_class_name text
)
RETURNS TABLE (
  source_table text,
  record_id bigint,
  obj_id integer,
  field_name text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = portal, "Meta", "RBAC", pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_ctx record;
  v_class_id int;
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_security_admin_require(p_session_token, NULL) LIMIT 1;
  SELECT c."ID" INTO v_class_id FROM "Meta"."Classes" c WHERE c."Name" = btrim(COALESCE(p_class_name, '')) LIMIT 1;
  IF v_class_id IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS404', 'meta class not found');
  END IF;

  RETURN QUERY
  SELECT
    'Meta.ObjValues'::text,
    v."ObjID"::bigint,
    v."ObjID",
    fr."Name"::text
  FROM portal."ScopedMetaObjects" sm
  JOIN "Meta"."ObjValues" v ON v."ObjID" = sm."ObjID" AND v."ClassID" = v_class_id
  JOIN "Meta"."VClassFieldsResolved" fr ON fr."ClassID" = v."ClassID" AND fr."Sensitivity" = 'restricted'
  WHERE sm."ScopeID" = v_ctx.active_scope_id
    AND v."Data" ? fr."Name"
    AND jsonb_typeof(v."Data" -> fr."Name") <> 'null'
    AND COALESCE((v."Data" -> fr."Name") ->> '$goliath_enc', '') <> 'v1'

  UNION ALL

  SELECT
    'Meta.ObjValuesHistory'::text,
    h."HistoryID",
    h."ObjID",
    fr."Name"::text
  FROM "Meta"."ObjValuesHistory" h
  JOIN "Meta"."VClassFieldsResolved" fr ON fr."ClassID" = h."LevelClassID" AND fr."Sensitivity" = 'restricted'
  WHERE h."LevelClassID" = v_class_id
    AND (
      (h."DataAfter" IS NOT NULL AND h."DataAfter" ? fr."Name"
       AND jsonb_typeof(h."DataAfter" -> fr."Name") <> 'null'
       AND COALESCE((h."DataAfter" -> fr."Name") ->> '$goliath_enc', '') <> 'v1')
      OR
      (h."DataBefore" IS NOT NULL AND h."DataBefore" ? fr."Name"
       AND jsonb_typeof(h."DataBefore" -> fr."Name") <> 'null'
       AND COALESCE((h."DataBefore" -> fr."Name") ->> '$goliath_enc', '') <> 'v1')
    );
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_blind_index_upsert(
  p_session_token text,
  p_obj_id integer,
  p_class_name text,
  p_field_name text,
  p_token_hash_hex text,
  p_data_key_id text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "Meta", "RBAC", pg_temp
AS $$
DECLARE
  v_ctx record;
  v_class_id int;
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_meta_require_instance_write(p_session_token) LIMIT 1;
  PERFORM portal.fn_session_meta_assert_obj_in_active_scope(p_obj_id, v_ctx.active_scope_id);
  v_class_id := portal.sp_session_meta_resolve_class(p_session_token, p_class_name);

  INSERT INTO portal.restricted_blind_index (obj_id, class_id, field_name, token_hash, data_key_id)
  VALUES (p_obj_id, v_class_id, p_field_name, decode(p_token_hash_hex, 'hex'), p_data_key_id)
  ON CONFLICT (obj_id, class_id, field_name) DO UPDATE
    SET token_hash = EXCLUDED.token_hash,
        data_key_id = EXCLUDED.data_key_id,
        created_at_utc = now();
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_blind_index_lookup(
  p_session_token text,
  p_class_name text,
  p_field_name text,
  p_token_hash_hex text
)
RETURNS TABLE (obj_id integer)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = portal, "Meta", "RBAC", pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_ctx record;
  v_class_id int;
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_meta_require_instance(p_session_token, 'meta.object.read') LIMIT 1;
  v_class_id := portal.sp_session_meta_resolve_class(p_session_token, p_class_name);

  RETURN QUERY
  SELECT bi.obj_id
  FROM portal.restricted_blind_index bi
  JOIN portal."ScopedMetaObjects" sm ON sm."ObjID" = bi.obj_id
  WHERE sm."ScopeID" = v_ctx.active_scope_id
    AND bi.class_id = v_class_id
    AND bi.field_name = p_field_name
    AND bi.token_hash = decode(p_token_hash_hex, 'hex')
    AND portal.fn_meta_effective_object_action(v_ctx.user_id, v_ctx.active_scope_id, bi.obj_id, 'read', v_ctx.session_id);
END;
$$;

-- W13: Store ciphertext in cfg.credential without plaintext secret_json.
CREATE OR REPLACE FUNCTION cfg.cfg_repo_upsert_encrypted_credential(
  p_name text,
  p_version text,
  p_status text,
  p_provider text,
  p_auth_mode text,
  p_secret_ciphertext_json jsonb,
  p_data_key_id text
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = cfg, pg_temp
AS $$
DECLARE
  v_id bigint;
  v_version text := COALESCE(NULLIF(p_version, ''), '1');
  v_status text := COALESCE(NULLIF(p_status, ''), 'draft');
  v_redacted jsonb := jsonb_build_object('authMode', COALESCE(NULLIF(p_auth_mode, ''), 'unknown'), 'encrypted', true);
  v_hash text := cfg._content_hash(COALESCE(p_secret_ciphertext_json, '{}'::jsonb));
BEGIN
  IF p_secret_ciphertext_json IS NULL
     OR COALESCE(p_secret_ciphertext_json ->> '$goliath_enc', '') <> 'v1'
     OR NULLIF(btrim(COALESCE(p_data_key_id, '')), '') IS NULL THEN
    RAISE EXCEPTION 'encrypted credential requires $goliath_enc=v1 payload and data_key_id' USING ERRCODE = 'GS400';
  END IF;

  INSERT INTO cfg.credential (
    name, version, status, content_hash, provider, auth_mode, secret_json, secret_ciphertext_json, data_key_id
  ) VALUES (
    p_name, v_version, v_status, v_hash, COALESCE(p_provider, 'unknown'), COALESCE(p_auth_mode, 'unknown'),
    v_redacted, p_secret_ciphertext_json, p_data_key_id
  )
  ON CONFLICT (name, version) DO UPDATE SET
    status = EXCLUDED.status,
    content_hash = EXCLUDED.content_hash,
    provider = EXCLUDED.provider,
    auth_mode = EXCLUDED.auth_mode,
    secret_json = EXCLUDED.secret_json,
    secret_ciphertext_json = EXCLUDED.secret_ciphertext_json,
    data_key_id = EXCLUDED.data_key_id,
    rotated_at_utc = now(),
    updated_at_utc = now()
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_credential_rotate(
  p_session_token text,
  p_credential_name text,
  p_new_version text,
  p_provider text,
  p_auth_mode text,
  p_new_ciphertext_json jsonb,
  p_new_data_key_id text
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, cfg, "RBAC", pg_temp
AS $$
DECLARE
  v_ctx record;
  v_id bigint;
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_security_admin_require(p_session_token, NULL) LIMIT 1;
  PERFORM portal.fn_session_assert_step_up(v_ctx.session_id, 300, true);

  v_id := cfg.cfg_repo_upsert_encrypted_credential(
    p_credential_name,
    p_new_version,
    'published',
    p_provider,
    p_auth_mode,
    p_new_ciphertext_json,
    p_new_data_key_id
  );

  PERFORM portal.fn_session_security_admin_audit(
    v_ctx.session_id,
    v_ctx.user_id,
    v_ctx.active_scope_id,
    'credential.rotate',
    jsonb_build_object(
      'credential_name', p_credential_name,
      'version', p_new_version,
      'data_key_id', p_new_data_key_id
    )
  );

  RETURN v_id;
END;
$$;

-- G3: Validate an object key is safe (no leading slash, no '..' traversal, no control chars)
-- and falls within the endpoint's configured prefix (when non-wildcard).
CREATE OR REPLACE FUNCTION portal.fn_storage_object_key_within_prefix(
  p_object_key text,
  p_prefix text DEFAULT '*'
)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = portal, pg_temp
AS $$
DECLARE
  v_key text := btrim(COALESCE(p_object_key, ''));
  v_pfx text := btrim(COALESCE(p_prefix, ''));
BEGIN
  IF v_key = '' OR length(v_key) > 1024 THEN
    RETURN false;
  END IF;
  IF left(v_key, 1) = '/' OR v_key ~ E'[\\x00-\\x1F\\x7F]' OR v_key ~ '(^|/)\\.\\.(/|$)' THEN
    RETURN false;
  END IF;
  IF v_pfx = '' OR v_pfx = '*' THEN
    RETURN true;
  END IF;
  v_pfx := ltrim(v_pfx, '/');
  IF v_pfx = '' OR v_pfx = '*' THEN
    RETURN true;
  END IF;
  RETURN left(v_key, length(v_pfx)) = v_pfx;
END;
$$;

-- G3: Register a storage_object data key for an authorized portal session, bound to a published
-- storage endpoint and object key, with an append-only storage ledger row.
CREATE OR REPLACE FUNCTION portal.sp_session_storage_data_key_register(
  p_session_token text,
  p_data_key_id text,
  p_storage_endpoint_name text,
  p_object_key text,
  p_subject_ref text,
  p_provider_kind text,
  p_provider_ref text,
  p_kek_version text,
  p_wrapped_key_b64 text,
  p_correlation_id text DEFAULT NULL
)
RETURNS TABLE (
  data_key_id text,
  storage_endpoint_name text,
  bucket_or_container text,
  object_key text,
  subject_ref text,
  status text,
  audit_id bigint,
  created_at_utc timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "Meta", "RBAC", cfg, pg_temp
SET "TimeZone" = 'UTC'
AS $$
#variable_conflict use_column
DECLARE
  v_ctx record;
  v_id text := NULLIF(btrim(COALESCE(p_data_key_id, '')), '');
  v_ep_name text := NULLIF(btrim(COALESCE(p_storage_endpoint_name, '')), '');
  v_obj_key text := NULLIF(btrim(COALESCE(p_object_key, '')), '');
  v_ep record;
  v_bucket text;
  v_prefix text;
  v_sub text;
  v_now timestamptz := now();
  v_cls int;
  v_obj int;
  v_audit_id bigint;
  v_bg_id int;
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_resolve(p_session_token) LIMIT 1;
  IF v_ctx.session_id IS NULL OR COALESCE(v_ctx.revoked, false) THEN
    PERFORM portal.fn_semantic_raise('GS401', 'session denied');
  END IF;
  IF v_ctx.active_scope_id IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS403', 'active scope required for storage data key registration');
  END IF;
  IF NOT portal.fn_session_has_active_role_selected(v_ctx.session_id) THEN
    PERFORM portal.fn_semantic_raise('GS403', 'portal active role required');
  END IF;
  IF NOT (
    portal.fn_session_meta_permission_in_active_scope(
      v_ctx.session_id, v_ctx.user_id, 'meta.object.write', v_ctx.active_scope_id
    )
    OR portal.fn_session_has_permission(
      v_ctx.session_id, v_ctx.user_id, v_ctx.active_scope_id, 'platform.security.admin'
    )
  ) THEN
    PERFORM portal.fn_semantic_raise('GS403', 'permission denied for storage data key registration');
  END IF;

  IF v_id IS NULL OR NULLIF(btrim(COALESCE(p_wrapped_key_b64, '')), '') IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS400', 'data_key_id and wrapped_key_b64 are required');
  END IF;
  IF v_ep_name IS NULL OR v_obj_key IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS400', 'storage_endpoint_name and object_key are required');
  END IF;

  SELECT e.* INTO v_ep
  FROM cfg.storage_endpoint e
  WHERE e.name = v_ep_name AND e.status = 'published'
  ORDER BY e.id DESC
  LIMIT 1;
  IF v_ep.id IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS404', format('published storage endpoint %s not found', v_ep_name));
  END IF;

  v_bucket := COALESCE(
    NULLIF(v_ep.location_json ->> 'bucket', ''),
    NULLIF(v_ep.location_json ->> 'container', ''),
    NULLIF(v_ep.location_json ->> 'uri', ''),
    v_ep.name
  );
  v_prefix := COALESCE(NULLIF(v_ep.location_json ->> 'prefix', ''), '*');

  IF NOT portal.fn_storage_object_key_within_prefix(v_obj_key, v_prefix) THEN
    PERFORM portal.fn_semantic_raise(
      'GS403',
      format('object_key %s is outside endpoint %s prefix %s', v_obj_key, v_ep.name, v_prefix)
    );
  END IF;

  v_sub := COALESCE(
    NULLIF(btrim(COALESCE(p_subject_ref, '')), ''),
    format('storage:%s:%s', v_ep.name, v_obj_key)
  );

  INSERT INTO portal.data_key (
    data_key_id, scope_id, subject_ref, purpose, provider_kind, provider_ref, kek_version, wrapped_key_b64, status
  ) VALUES (
    v_id,
    v_ctx.active_scope_id,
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
    created_by_actor_kind, created_by_user_id, created_at_utc
  ) VALUES (
    v_id, v_ep.name, v_bucket, v_obj_key,
    'portal', v_ctx.user_id, v_now
  );

  SELECT c."ID" INTO v_cls FROM "Meta"."Classes" c WHERE c."Name" = 'platform/DataKey' LIMIT 1;
  IF v_cls IS NOT NULL THEN
    PERFORM set_config('goliath.actor_user_id', v_ctx.user_id::text, true);
    PERFORM set_config('goliath.actor_session_id', v_ctx.session_id::text, true);
    v_obj := "Meta".sp_obj_insert(
      v_cls,
      jsonb_strip_nulls(jsonb_build_object(
        'Label', format('DataKey %s', v_id),
        'DataKeyId', v_id,
        'SubjectRef', v_sub,
        'Purpose', 'storage_object',
        'ProviderKind', p_provider_kind,
        'ProviderRef', p_provider_ref,
        'KekVersion', p_kek_version,
        'Status', 'ACTIVE',
        'CreatedAtUtc', to_char(v_now, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
      ))
    );
    INSERT INTO portal."ScopedMetaObjects" ("ObjID", "ScopeID")
    VALUES (v_obj, v_ctx.active_scope_id);
  END IF;

  v_bg_id := portal.fn_active_break_glass_grant_id(v_ctx.user_id, v_ctx.active_scope_id);

  INSERT INTO portal.storage_access_audit (
    actor_kind, actor_user_id, session_id, scope_id,
    storage_endpoint_name, provider, operation, bucket_or_container, object_key,
    outcome, correlation_id, break_glass_grant_id
  ) VALUES (
    'portal_user', v_ctx.user_id, v_ctx.session_id, v_ctx.active_scope_id,
    v_ep.name, v_ep.provider, 'data_key_issue', v_bucket, v_obj_key,
    'allowed', NULLIF(btrim(COALESCE(p_correlation_id, '')), ''), v_bg_id
  )
  RETURNING portal.storage_access_audit.audit_id INTO v_audit_id;

  RETURN QUERY SELECT v_id, v_ep.name, v_bucket, v_obj_key, v_sub, 'ACTIVE'::text, v_audit_id, v_now;
END;
$$;

-- G3: Audited, scope- and object-bound release of a storage_object wrapped data key
-- for authorized portal sessions (requires meta.restricted.read or platform.security.admin).
CREATE OR REPLACE FUNCTION portal.sp_session_storage_data_key_release(
  p_session_token text,
  p_data_key_id text,
  p_storage_endpoint_name text,
  p_object_key text,
  p_correlation_id text DEFAULT NULL
)
RETURNS TABLE (
  data_key_id text,
  storage_endpoint_name text,
  bucket_or_container text,
  object_key text,
  subject_ref text,
  provider_kind text,
  provider_ref text,
  kek_version text,
  wrapped_key_b64 text,
  status text,
  audit_id bigint,
  recorded_at_utc timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "RBAC", cfg, pg_temp
SET "TimeZone" = 'UTC'
AS $$
#variable_conflict use_column
DECLARE
  v_ctx record;
  v_id text := NULLIF(btrim(COALESCE(p_data_key_id, '')), '');
  v_ep_name text := NULLIF(btrim(COALESCE(p_storage_endpoint_name, '')), '');
  v_obj_key text := NULLIF(btrim(COALESCE(p_object_key, '')), '');
  v_row record;
  v_provider text;
  v_bg_id int;
  v_audit_id bigint;
  v_ts timestamptz;
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_resolve(p_session_token) LIMIT 1;
  IF v_ctx.session_id IS NULL OR COALESCE(v_ctx.revoked, false) THEN
    PERFORM portal.fn_semantic_raise('GS401', 'session denied');
  END IF;
  IF v_ctx.active_scope_id IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS403', 'active scope required');
  END IF;
  IF NOT portal.fn_session_has_active_role_selected(v_ctx.session_id) THEN
    PERFORM portal.fn_semantic_raise('GS403', 'portal active role required');
  END IF;
  IF NOT (
    portal.fn_session_has_permission(v_ctx.session_id, v_ctx.user_id, v_ctx.active_scope_id, 'meta.restricted.read')
    OR portal.fn_session_has_permission(v_ctx.session_id, v_ctx.user_id, v_ctx.active_scope_id, 'platform.security.admin')
  ) THEN
    PERFORM portal.fn_semantic_raise('GS403', 'permission denied for storage data key release');
  END IF;

  IF v_id IS NULL OR v_ep_name IS NULL OR v_obj_key IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS400', 'data_key_id, storage_endpoint_name, and object_key are required');
  END IF;
  IF NOT portal.fn_storage_object_key_within_prefix(v_obj_key, '*') THEN
    PERFORM portal.fn_semantic_raise('GS400', 'invalid object_key');
  END IF;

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
    sdk.object_key
  INTO v_row
  FROM portal.data_key dk
  JOIN portal.storage_object_data_key sdk ON sdk.data_key_id = dk.data_key_id
  WHERE dk.data_key_id = v_id
    AND dk.purpose = 'storage_object'
    AND (dk.scope_id IS NULL OR dk.scope_id = v_ctx.active_scope_id);

  IF v_row.data_key_id IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS404', format('storage_object data key %s not found', v_id));
  END IF;

  IF v_row.storage_endpoint_name <> v_ep_name OR v_row.object_key <> v_obj_key THEN
    PERFORM portal.fn_semantic_raise(
      'GS403',
      format('data key %s is not bound to endpoint %s and object %s', v_id, v_ep_name, v_obj_key)
    );
  END IF;

  IF v_row.status = 'DESTROYED' OR v_row.wrapped_key_b64 IS NULL THEN
    PERFORM portal.fn_semantic_raise(
      'GS409',
      format('DATA_KEY_DESTROYED: storage_object data key %s has been shredded', v_id)
    );
  END IF;

  SELECT e.provider INTO v_provider
  FROM cfg.storage_endpoint e
  WHERE e.name = v_row.storage_endpoint_name
  ORDER BY e.id DESC
  LIMIT 1;

  v_bg_id := portal.fn_active_break_glass_grant_id(v_ctx.user_id, v_ctx.active_scope_id);

  INSERT INTO portal.storage_access_audit (
    actor_kind, actor_user_id, session_id, scope_id,
    storage_endpoint_name, provider, operation, bucket_or_container, object_key,
    outcome, correlation_id, break_glass_grant_id
  ) VALUES (
    'portal_user', v_ctx.user_id, v_ctx.session_id, v_ctx.active_scope_id,
    v_row.storage_endpoint_name, COALESCE(v_provider, 'unspecified'), 'data_key_release',
    v_row.bucket_or_container, v_row.object_key,
    'allowed', NULLIF(btrim(COALESCE(p_correlation_id, '')), ''), v_bg_id
  )
  RETURNING portal.storage_access_audit.audit_id, portal.storage_access_audit.recorded_at_utc
  INTO v_audit_id, v_ts;

  RETURN QUERY
  SELECT
    v_row.data_key_id,
    v_row.storage_endpoint_name,
    v_row.bucket_or_container,
    v_row.object_key,
    v_row.subject_ref,
    v_row.provider_kind,
    v_row.provider_ref,
    v_row.kek_version,
    v_row.wrapped_key_b64,
    v_row.status,
    v_audit_id,
    v_ts;
END;
$$;

-- Fail-closed guard: forbid plaintext secret material in cfg.credential.secret_json.
-- Allowed rows:
--   1. auth_mode = 'vault_ref' holding only non-secret vault reference metadata.
--   2. Encrypted rows with secret_ciphertext_json->>'$goliath_enc' = 'v1', non-empty
--      data_key_id, and redacted secret_json (no raw secret keys).
--   3. Non-secret metadata-only rows containing none of the forbidden secret key names.
CREATE OR REPLACE FUNCTION cfg.fn_cfg_credential_forbid_plaintext_secret()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = cfg, pg_temp
AS $$
DECLARE
  v_forbidden_keys text[] := ARRAY[
    'password',
    'secret',
    'secret_access_key',
    'secretAccessKey',
    'access_key_secret',
    'token',
    'api_key',
    'apiKey',
    'private_key',
    'privateKey',
    'client_secret',
    'clientSecret',
    'connection_string',
    'connectionString',
    'dsn'
  ];
  v_has_plaintext boolean := false;
  v_is_encrypted boolean := false;
BEGIN
  IF NEW.secret_json IS NOT NULL AND jsonb_typeof(NEW.secret_json) = 'object' THEN
    SELECT EXISTS (
      SELECT 1
      FROM unnest(v_forbidden_keys) AS k
      WHERE NEW.secret_json ? k
        AND NULLIF(btrim(COALESCE(NEW.secret_json ->> k, '')), '') IS NOT NULL
    )
    INTO v_has_plaintext;
  END IF;

  IF v_has_plaintext THEN
    v_is_encrypted := (
      NEW.secret_ciphertext_json IS NOT NULL
      AND COALESCE(NEW.secret_ciphertext_json ->> '$goliath_enc', '') = 'v1'
      AND NULLIF(btrim(COALESCE(NEW.data_key_id, '')), '') IS NOT NULL
    );
    RAISE EXCEPTION
      'Refusing plaintext secret material in cfg.credential.secret_json (credential=%, encrypted=%). Store secrets via OpenBao vault_ref or cfg.cfg_repo_upsert_encrypted_credential().',
      NEW.name, v_is_encrypted
      USING ERRCODE = 'GS400';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_cfg_credential_forbid_plaintext_secret ON cfg.credential;
CREATE TRIGGER trg_cfg_credential_forbid_plaintext_secret
  BEFORE INSERT OR UPDATE ON cfg.credential
  FOR EACH ROW
  EXECUTE FUNCTION cfg.fn_cfg_credential_forbid_plaintext_secret();

COMMIT;
