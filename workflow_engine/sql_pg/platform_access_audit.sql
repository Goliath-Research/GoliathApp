/*
  W8 — Read-access audit ledger & generic cloud-storage access audit ledger.

  Adds:
    - "Meta"."Fields"."Sensitivity" ('none','internal','sensitive','restricted')
    - "Meta"."Classes"."AuditReads" (inherited through Meta class closure)
    - Updated "Meta"."VClassFieldsResolved" (appending "Sensitivity")
    - portal.access_audit (registered ledger; one row per audited read call, no field values)
    - portal.storage_access_audit (registered ledger; every cloud storage read/write/list/delete/presign/head/copy)
    - platform/AccessAuditEntry and platform/StorageAccessAuditEntry read-only Meta classes
    - Audited session readers: sp_session_meta_obj_get, sp_session_meta_obj_list,
      sp_session_meta_obj_history, sp_run_semantic_request
    - Worker cloud-storage audit RPC: wf.sp_worker_record_storage_access

  Idempotent: safe to re-run with apply_schema.sh. UTC timestamps only.
*/

BEGIN;

ALTER TABLE "Meta"."Fields"
  ADD COLUMN IF NOT EXISTS "Sensitivity" varchar(16) NOT NULL DEFAULT 'none';

DO $field_sens_ck$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'CK_Meta_Fields_Sensitivity'
  ) THEN
    ALTER TABLE "Meta"."Fields"
      ADD CONSTRAINT "CK_Meta_Fields_Sensitivity"
      CHECK ("Sensitivity" IN ('none', 'internal', 'sensitive', 'restricted'));
  END IF;
END
$field_sens_ck$;

ALTER TABLE "Meta"."Classes"
  ADD COLUMN IF NOT EXISTS "AuditReads" boolean NOT NULL DEFAULT false;

-- Keep identical to the definition in meta_model_phase_b.sql (same columns, same order).
CREATE OR REPLACE VIEW "Meta"."VClassFieldsResolved" AS
SELECT DISTINCT ON (cc."DescendantID", f."Name")
  cc."DescendantID" AS "ClassID",
  f."ID",
  f."ClassID" AS "DeclaredOnClassID",
  f."Name",
  f."TypeID",
  f."Required",
  f."IsHot",
  f."Description",
  cc."Depth" AS "DefinedAtDepth",
  f."Sensitivity"
FROM "Meta"."ClassClosure" cc
JOIN "Meta"."Fields" f ON f."ClassID" = cc."AncestorID"
ORDER BY cc."DescendantID", f."Name", cc."Depth" DESC;

CREATE OR REPLACE FUNCTION portal.fn_class_audits_reads(p_class_id integer)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = portal, "Meta", pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM "Meta"."ClassClosure" cc
    JOIN "Meta"."Classes" c ON c."ID" = cc."AncestorID"
    WHERE cc."DescendantID" = p_class_id
      AND COALESCE(c."AuditReads", false)
  );
$$;

-- Overridden in platform_break_glass.sql; stub returns NULL until W9 DDL runs.
CREATE OR REPLACE FUNCTION portal.fn_active_break_glass_grant_id(
  p_user_id integer,
  p_scope_id integer
)
RETURNS integer
LANGUAGE sql
STABLE
AS $$
  SELECT NULL::integer;
$$;

CREATE TABLE IF NOT EXISTS portal.access_audit (
  audit_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_user_id integer NOT NULL,
  session_id integer NOT NULL,
  active_role_id integer NULL,
  scope_id integer NULL,
  class_id integer NOT NULL,
  class_name text NOT NULL,
  object_ids integer[] NOT NULL DEFAULT '{}',
  access_route text NOT NULL,
  method_name text NULL,
  break_glass_grant_id integer NULL,
  recorded_at_utc timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "IX_portal_access_audit_time"
  ON portal.access_audit (recorded_at_utc DESC);
CREATE INDEX IF NOT EXISTS "IX_portal_access_audit_class"
  ON portal.access_audit (class_id, recorded_at_utc DESC);
CREATE INDEX IF NOT EXISTS "IX_portal_access_audit_actor"
  ON portal.access_audit (actor_user_id, recorded_at_utc DESC);
CREATE INDEX IF NOT EXISTS "IX_portal_access_audit_obj_ids"
  ON portal.access_audit USING gin (object_ids);

DO $reg_access_audit$
BEGIN
  PERFORM portal.sp_ledger_register(
    'portal.access_audit',
    'portal.access_audit'::regclass,
    'audit_id',
    'Read-access audit ledger for audited Meta classes (W8)'
  );
END
$reg_access_audit$;

-- G4: semantic reads record how many rows were returned and how many carried no Meta object id.
-- Nullable so rows written before this change keep their ledger hash (fn_ledger_row_hash strips nulls).
ALTER TABLE portal.access_audit ADD COLUMN IF NOT EXISTS row_count integer NULL;
ALTER TABLE portal.access_audit ADD COLUMN IF NOT EXISTS unidentified_row_count integer NULL;

REVOKE ALL ON portal.access_audit FROM PUBLIC;

CREATE TABLE IF NOT EXISTS portal.storage_access_audit (
  audit_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_kind text NOT NULL,
  actor_user_id integer NULL,
  session_id integer NULL,
  active_role_id integer NULL,
  worker_id bigint NULL,
  scope_id integer NULL,
  workflow_instance_id bigint NULL,
  node_execution_id bigint NULL,
  storage_endpoint_name text NOT NULL,
  provider text NOT NULL,
  operation text NOT NULL,
  bucket_or_container text NOT NULL,
  object_key text NOT NULL,
  object_version_id text NULL,
  bytes_transferred bigint NULL,
  content_sha256 text NULL,
  outcome text NOT NULL DEFAULT 'allowed',
  error_code text NULL,
  client_ip text NULL,
  correlation_id text NULL,
  break_glass_grant_id integer NULL,
  recorded_at_utc timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "CK_portal_storage_access_actor_kind"
    CHECK (actor_kind IN ('portal_user', 'worker', 'system')),
  CONSTRAINT "CK_portal_storage_access_operation"
    CHECK (operation IN ('read', 'write', 'list', 'delete', 'presign', 'head', 'copy')),
  CONSTRAINT "CK_portal_storage_access_outcome"
    CHECK (outcome IN ('allowed', 'denied', 'error'))
);

CREATE INDEX IF NOT EXISTS "IX_portal_storage_access_time"
  ON portal.storage_access_audit (recorded_at_utc DESC);
CREATE INDEX IF NOT EXISTS "IX_portal_storage_access_bucket_key"
  ON portal.storage_access_audit (bucket_or_container, object_key, recorded_at_utc DESC);
CREATE INDEX IF NOT EXISTS "IX_portal_storage_access_worker"
  ON portal.storage_access_audit (worker_id, recorded_at_utc DESC)
  WHERE worker_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS "IX_portal_storage_access_actor"
  ON portal.storage_access_audit (actor_user_id, recorded_at_utc DESC)
  WHERE actor_user_id IS NOT NULL;

DO $reg_storage_audit$
BEGIN
  PERFORM portal.sp_ledger_register(
    'portal.storage_access_audit',
    'portal.storage_access_audit'::regclass,
    'audit_id',
    'Cloud storage read/write/list/delete/presign audit ledger'
  );
END
$reg_storage_audit$;

REVOKE ALL ON portal.storage_access_audit FROM PUBLIC;

CREATE OR REPLACE FUNCTION portal.fn_access_audit_append(
  p_actor_user_id integer,
  p_session_id integer,
  p_scope_id integer,
  p_class_id integer,
  p_class_name text,
  p_object_ids integer[],
  p_access_route text,
  p_method_name text DEFAULT NULL
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "RBAC", pg_temp
AS $$
DECLARE
  v_role_id integer;
  v_bg_id integer;
  v_audit_id bigint;
BEGIN
  v_role_id := portal.fn_session_active_role_id(p_session_id);
  v_bg_id := portal.fn_active_break_glass_grant_id(p_actor_user_id, p_scope_id);

  INSERT INTO portal.access_audit (
    actor_user_id, session_id, active_role_id, scope_id,
    class_id, class_name, object_ids, access_route, method_name, break_glass_grant_id
  ) VALUES (
    p_actor_user_id, p_session_id, v_role_id, p_scope_id,
    p_class_id, COALESCE(p_class_name, ''), COALESCE(p_object_ids, '{}'::integer[]),
    p_access_route, p_method_name, v_bg_id
  )
  RETURNING audit_id INTO v_audit_id;

  RETURN v_audit_id;
END;
$$;

-- Audited session object read (replaces portal_session_active_role_api.sql version, VOLATILE for INSERT).
CREATE OR REPLACE FUNCTION portal.sp_session_meta_obj_get(
  p_session_token text,
  p_obj_id integer
)
RETURNS TABLE (
  obj_id integer,
  class_id integer,
  class_name text,
  document jsonb
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = portal, "Meta", wf, "RBAC", public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_ctx record;
  v_class_id integer;
  v_class_name text;
  v_doc jsonb;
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
  PERFORM portal.fn_meta_assert_object_action(
    v_ctx.user_id, v_ctx.active_scope_id, p_obj_id, 'read', v_ctx.session_id
  );

  SELECT
    o."ClassID"::integer,
    c."Name"::text,
    "Meta".fn_merged_obj_document(o."ID")
  INTO v_class_id, v_class_name, v_doc
  FROM "Meta"."Objs" o
  JOIN "Meta"."Classes" c ON c."ID" = o."ClassID"
  WHERE o."ID" = p_obj_id;

  IF v_class_id IS NOT NULL AND (
    portal.fn_class_audits_reads(v_class_id)
    OR EXISTS (
      SELECT 1
      FROM "Meta"."VClassFieldsResolved" fr
      WHERE fr."ClassID" = v_class_id
        AND fr."Sensitivity" = 'restricted'
    )
  ) THEN
    PERFORM portal.fn_access_audit_append(
      v_ctx.user_id,
      v_ctx.session_id,
      v_ctx.active_scope_id,
      v_class_id,
      v_class_name,
      ARRAY[p_obj_id],
      'meta.obj.get',
      NULL
    );
  END IF;

  IF v_class_id IS NOT NULL THEN
    RETURN QUERY SELECT p_obj_id, v_class_id, v_class_name, v_doc;
  END IF;
END;
$$;

-- Audited session object list (single audit entry listing all audited page object ids).
CREATE OR REPLACE FUNCTION portal.sp_session_meta_obj_list(
  p_session_token text,
  p_class_name text,
  p_include_subclasses boolean DEFAULT false,
  p_limit integer DEFAULT 50,
  p_offset integer DEFAULT 0
)
RETURNS TABLE (
  obj_id integer,
  class_id integer,
  class_name text,
  display_label text,
  updated_at_utc timestamptz
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = portal, "Meta", wf, "RBAC", public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_ctx record;
  v_class_id int;
  v_limit int;
  v_offset int;
  v_req_audits boolean := false;
  v_audit_obj_ids integer[] := '{}'::integer[];
  v_row record;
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

  IF NOT portal.fn_session_meta_permission_in_active_scope(
    v_ctx.session_id, v_ctx.user_id, 'meta.object.read', v_ctx.active_scope_id
  ) THEN
    PERFORM portal.fn_semantic_raise('GS403', 'meta permission denied for active scope');
  END IF;
  IF NOT portal.fn_session_has_permission(
    v_ctx.session_id, v_ctx.user_id, v_ctx.active_scope_id, 'meta.schema.read'
  ) THEN
    PERFORM portal.fn_semantic_raise('GS403', 'meta permission denied');
  END IF;

  v_class_id := portal.sp_session_meta_resolve_class(p_session_token, p_class_name);
  PERFORM portal.fn_meta_assert_class_action(
    v_ctx.user_id, v_ctx.active_scope_id, v_class_id, 'read', v_ctx.session_id
  );
  v_limit := GREATEST(1, LEAST(COALESCE(p_limit, 50), 500));
  v_offset := GREATEST(COALESCE(p_offset, 0), 0);
  v_req_audits := portal.fn_class_audits_reads(v_class_id);

  FOR v_row IN
    SELECT
      o."ID"::integer AS row_obj_id,
      o."ClassID"::integer AS row_class_id,
      c."Name"::text AS row_class_name,
      COALESCE(
        NULLIF(btrim(doc.document->>'name'), ''),
        NULLIF(btrim(doc.document->>'Name'), ''),
        NULLIF(btrim(doc.document->>'Caption'), ''),
        NULLIF(btrim(doc.document->>'title'), ''),
        '#' || o."ID"::text
      ) AS row_display_label,
      sm."CreatedAtUtc" AS row_updated_at_utc
    FROM portal."ScopedMetaObjects" sm
    INNER JOIN "Meta"."Objs" o ON o."ID" = sm."ObjID"
    INNER JOIN "Meta"."Classes" c ON c."ID" = o."ClassID"
    CROSS JOIN LATERAL (
      SELECT "Meta".fn_merged_obj_document(o."ID") AS document
    ) doc
    WHERE sm."ScopeID" = v_ctx.active_scope_id
      AND portal.fn_meta_effective_object_action(
        v_ctx.user_id, v_ctx.active_scope_id, o."ID", 'read', v_ctx.session_id
      )
      AND (
        (NOT COALESCE(p_include_subclasses, false) AND o."ClassID" = v_class_id)
        OR (
          COALESCE(p_include_subclasses, false)
          AND EXISTS (
            SELECT 1
            FROM "Meta"."ClassClosure" cc
            WHERE cc."AncestorID" = v_class_id
              AND cc."DescendantID" = o."ClassID"
          )
        )
      )
    ORDER BY sm."CreatedAtUtc" DESC, o."ID" DESC
    LIMIT v_limit
    OFFSET v_offset
  LOOP
    IF v_req_audits OR portal.fn_class_audits_reads(v_row.row_class_id) THEN
      v_audit_obj_ids := array_append(v_audit_obj_ids, v_row.row_obj_id);
    END IF;
    obj_id := v_row.row_obj_id;
    class_id := v_row.row_class_id;
    class_name := v_row.row_class_name;
    display_label := v_row.row_display_label;
    updated_at_utc := v_row.row_updated_at_utc;
    RETURN NEXT;
  END LOOP;

  IF v_req_audits OR cardinality(v_audit_obj_ids) > 0 THEN
    PERFORM portal.fn_access_audit_append(
      v_ctx.user_id,
      v_ctx.session_id,
      v_ctx.active_scope_id,
      v_class_id,
      p_class_name,
      v_audit_obj_ids,
      'meta.obj.list',
      NULL
    );
  END IF;
END;
$$;

-- Audited session history reader (replaces meta_objvalues_history.sql version, VOLATILE for INSERT).
CREATE OR REPLACE FUNCTION portal.sp_session_meta_obj_history(
  p_session_token text,
  p_obj_id integer
)
RETURNS TABLE (
  history_id bigint,
  ledger_seq bigint,
  change_kind text,
  class_name text,
  level_class_name text,
  link_id integer,
  obj_id2 integer,
  data_before jsonb,
  data_after jsonb,
  actor_user_id integer,
  actor_email text,
  changed_at_utc timestamptz
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = portal, "Meta", wf, "RBAC", public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_ctx record;
  v_scope integer;
  v_class_id integer;
  v_class_name text;
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_meta_require_instance(p_session_token, 'meta.object.read') LIMIT 1;

  IF EXISTS (SELECT 1 FROM "Meta"."Objs" o WHERE o."ID" = p_obj_id) THEN
    PERFORM portal.fn_session_meta_assert_obj_in_active_scope(p_obj_id, v_ctx.active_scope_id);
    PERFORM portal.fn_meta_assert_object_action(
      v_ctx.user_id, v_ctx.active_scope_id, p_obj_id, 'read', v_ctx.session_id
    );
    SELECT o."ClassID", c."Name"
    INTO v_class_id, v_class_name
    FROM "Meta"."Objs" o
    JOIN "Meta"."Classes" c ON c."ID" = o."ClassID"
    WHERE o."ID" = p_obj_id;
  ELSE
    v_scope := "Meta".fn_obj_history_scope_id(p_obj_id);
    IF v_scope IS NULL OR v_scope IS DISTINCT FROM v_ctx.active_scope_id THEN
      PERFORM portal.fn_semantic_raise('GS404', 'object history not found in active scope');
    END IF;
    SELECT h.class_id, c."Name"
    INTO v_class_id, v_class_name
    FROM "Meta".fn_obj_history(p_obj_id) h
    LEFT JOIN "Meta"."Classes" c ON c."ID" = h.class_id
    WHERE h.class_id IS NOT NULL
    ORDER BY h.history_id DESC
    LIMIT 1;
  END IF;

  IF v_class_id IS NOT NULL AND (
    portal.fn_class_audits_reads(v_class_id)
    OR EXISTS (
      SELECT 1
      FROM "Meta"."VClassFieldsResolved" fr
      WHERE fr."ClassID" = v_class_id
        AND fr."Sensitivity" = 'restricted'
    )
  ) THEN
    PERFORM portal.fn_access_audit_append(
      v_ctx.user_id,
      v_ctx.session_id,
      v_ctx.active_scope_id,
      v_class_id,
      v_class_name,
      ARRAY[p_obj_id],
      'meta.obj.history',
      NULL
    );
  END IF;

  RETURN QUERY
  SELECT h.history_id, h.ledger_seq, h.change_kind,
         c."Name"::text, lc."Name"::text,
         h.link_id, h.obj_id2, h.data_before, h.data_after,
         h.actor_user_id, u.email::text, h.changed_at_utc
  FROM "Meta".fn_obj_history(p_obj_id) h
  LEFT JOIN "Meta"."Classes" c ON c."ID" = h.class_id
  LEFT JOIN "Meta"."Classes" lc ON lc."ID" = h.level_class_id
  LEFT JOIN "RBAC"."Users" u ON u."ID" = h.actor_user_id
  ORDER BY h.history_id;
END;
$$;

-- G4: which key of a semantic result row holds the Meta object id. NULL uses the default key list.
ALTER TABLE portal.semantic_entity ADD COLUMN IF NOT EXISTS audit_object_id_key text NULL;

-- Sync platform/semantic/Entity Meta fields on a single-pass fresh schema apply.
DO $$
BEGIN
  IF to_regclass('"Meta".catalog_kind') IS NOT NULL
     AND EXISTS (SELECT 1 FROM "Meta".catalog_kind WHERE kind = 'semantic.entity') THEN
    PERFORM "Meta".sp_catalog_register_kind(
      'semantic.entity', 'platform/semantic/Entity', 'platform/Entity',
      'portal.semantic_entity', ARRAY['id'], ARRAY['namespace', 'code'], p_refresh_views => true
    );
  END IF;
END $$;

CREATE OR REPLACE FUNCTION portal.fn_semantic_row_object_id(p_row jsonb, p_key text DEFAULT NULL)
RETURNS integer
LANGUAGE sql
IMMUTABLE
SET search_path = portal, pg_temp
AS $$
  SELECT CASE WHEN v ~ '^[0-9]{1,10}$' AND v::bigint <= 2147483647 THEN v::integer END
  FROM (
    SELECT p_row ->> k AS v, ord
    FROM unnest(
      CASE WHEN p_key IS NOT NULL THEN ARRAY[p_key]
           ELSE ARRAY['obj_id', 'ObjID', 'object_id', 'ObjectID', 'id', 'ID'] END
    ) WITH ORDINALITY AS keys(k, ord)
    WHERE jsonb_typeof(p_row) = 'object' AND p_row ? k
  ) found
  ORDER BY ord
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION portal.fn_access_audit_append_rows(
  p_actor_user_id integer,
  p_session_id integer,
  p_scope_id integer,
  p_class_id integer,
  p_class_name text,
  p_rows jsonb[],
  p_object_id_key text,
  p_access_route text,
  p_method_name text DEFAULT NULL
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "RBAC", pg_temp
AS $$
DECLARE
  v_ids integer[];
  v_unidentified integer;
  v_audit_id bigint;
BEGIN
  SELECT
    COALESCE(array_agg(DISTINCT x.obj_id ORDER BY x.obj_id) FILTER (WHERE x.obj_id IS NOT NULL), '{}'::integer[]),
    count(*) FILTER (WHERE x.obj_id IS NULL)::integer
  INTO v_ids, v_unidentified
  FROM (
    SELECT portal.fn_semantic_row_object_id(r, p_object_id_key) AS obj_id
    FROM unnest(COALESCE(p_rows, '{}'::jsonb[])) AS r
  ) x;

  -- Same row shape as fn_access_audit_append, plus the row counts (the ledger refuses later UPDATEs).
  INSERT INTO portal.access_audit (
    actor_user_id, session_id, active_role_id, scope_id,
    class_id, class_name, object_ids, access_route, method_name, break_glass_grant_id,
    row_count, unidentified_row_count
  ) VALUES (
    p_actor_user_id, p_session_id, portal.fn_session_active_role_id(p_session_id), p_scope_id,
    p_class_id, COALESCE(p_class_name, ''), v_ids,
    p_access_route, p_method_name, portal.fn_active_break_glass_grant_id(p_actor_user_id, p_scope_id),
    COALESCE(cardinality(p_rows), 0), v_unidentified
  )
  RETURNING audit_id INTO v_audit_id;
  RETURN v_audit_id;
END;
$$;

-- Audited semantic request runner (replaces portal_session_active_role_api.sql version).
CREATE OR REPLACE FUNCTION portal.sp_run_semantic_request(
  p_session_token text,
  p_request_code text,
  p_version text DEFAULT '1',
  p_params jsonb DEFAULT '{}'::jsonb,
  p_filter jsonb DEFAULT NULL
)
RETURNS SETOF jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "RBAC", cfg, public, pg_temp
AS $$
DECLARE
  v_sess record;
  v_req portal.semantic_request%ROWTYPE;
  v_limit integer;
  v_entity portal.semantic_entity%ROWTYPE;
  v_class_name text;
  v_audited boolean := false;
  v_rows jsonb[];
BEGIN
  SELECT *
  INTO v_sess
  FROM portal.fn_session_resolve(p_session_token)
  LIMIT 1;

  IF v_sess.session_id IS NULL OR v_sess.revoked THEN
    PERFORM portal.fn_semantic_raise('GS401', 'session denied');
  END IF;

  IF NOT portal.fn_session_has_active_role_selected(v_sess.session_id) THEN
    PERFORM portal.fn_semantic_raise('GS403', 'portal active role required');
  END IF;

  SELECT * INTO v_req
  FROM portal.semantic_request r
  WHERE r.request_code = p_request_code
    AND r.version = COALESCE(NULLIF(btrim(p_version), ''), '1');

  IF NOT FOUND THEN
    PERFORM portal.fn_semantic_raise(
      'GS404',
      format('semantic request %s not found', p_request_code)
    );
  END IF;

  IF v_req.status = 'RETIRED' THEN
    PERFORM portal.fn_semantic_raise(
      'GS404',
      format('semantic request %s is retired', p_request_code)
    );
  END IF;

  IF NOT portal.fn_session_has_permission(
    v_sess.session_id, v_sess.user_id, v_sess.active_scope_id, v_req.required_permission
  ) THEN
    PERFORM portal.fn_semantic_raise('GS403', 'permission denied');
  END IF;

  PERFORM portal.fn_semantic_validate_params(p_request_code, v_req.params_schema, COALESCE(p_params, '{}'::jsonb));

  v_limit := LEAST(
    COALESCE((p_params->>'limit')::integer, v_req.max_rows),
    v_req.max_rows,
    portal.fn_semantic_max_rows()
  );
  IF v_limit IS NULL OR v_limit < 0 THEN
    v_limit := v_req.max_rows;
  END IF;

  SELECT * INTO v_entity FROM portal.semantic_entity e WHERE e.id = v_req.entity_id;

  IF v_entity.meta_class_id IS NOT NULL THEN
    IF v_sess.active_scope_id IS NULL THEN
      PERFORM portal.fn_semantic_raise('GS403', 'permission denied');
    END IF;
    PERFORM portal.fn_meta_assert_class_action(
      v_sess.user_id,
      v_sess.active_scope_id,
      v_entity.meta_class_id,
      'read',
      v_sess.session_id
    );
    v_audited := portal.fn_class_audits_reads(v_entity.meta_class_id);
  END IF;

  IF v_req.target_kind = 'function' THEN
    IF p_filter IS NOT NULL AND p_filter <> '{}'::jsonb AND p_filter <> 'null'::jsonb THEN
      PERFORM portal.fn_semantic_raise(
        'GS501',
        'filter_template is not supported for function targets in v1'
      );
    END IF;
    EXECUTE format(
      'SELECT COALESCE(array_agg(to_jsonb(r)), ''{}''::jsonb[]) FROM %s($1, $2, $3) r',
      v_req.target_name
    )
    INTO v_rows
    USING v_sess.user_id, COALESCE(p_params, '{}'::jsonb), v_limit;
  END IF;

  IF v_req.target_kind = 'template' THEN
    IF v_entity.storage_relation IS NULL OR btrim(v_entity.storage_relation) = '' THEN
      PERFORM portal.fn_semantic_raise('GS501', 'template target missing storage_relation');
    END IF;

    IF v_req.target_name <> 'portal.fn_semantic_core_filter_organizations' THEN
      PERFORM portal.fn_semantic_raise(
        'GS501',
        format('template target %s is not supported in v1', v_req.target_name)
      );
    END IF;
    SELECT COALESCE(array_agg(to_jsonb(r)), '{}'::jsonb[])
    INTO v_rows
    FROM portal.fn_semantic_core_filter_organizations(
      v_sess.user_id,
      COALESCE(p_params, '{}'::jsonb),
      v_limit,
      v_req.entity_id,
      COALESCE(p_filter, v_req.filter_template, '{}'::jsonb)
    ) r;
  ELSIF v_req.target_kind <> 'function' THEN
    PERFORM portal.fn_semantic_raise(
      'GS501',
      format('target_kind %s is not supported in v1', v_req.target_kind)
    );
  END IF;

  -- G4: audit after the read so the ledger row lists the Meta object ids actually returned.
  -- Runs in the same transaction as the read: if the audit insert fails, no rows are returned.
  IF v_audited THEN
    SELECT c."Name" INTO v_class_name FROM "Meta"."Classes" c WHERE c."ID" = v_entity.meta_class_id;
    PERFORM portal.fn_access_audit_append_rows(
      v_sess.user_id,
      v_sess.session_id,
      v_sess.active_scope_id,
      v_entity.meta_class_id,
      COALESCE(v_class_name, v_entity.code),
      v_rows,
      v_entity.audit_object_id_key,
      'semantic.request',
      p_request_code
    );
  END IF;

  RETURN QUERY SELECT x FROM unnest(v_rows) AS x;
END;
$$;

-- Security-admin class read-audit & field sensitivity controls
CREATE OR REPLACE FUNCTION portal.sp_session_set_class_audit_reads(
  p_session_token text,
  p_class_name text,
  p_audit_reads boolean
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "Meta", "RBAC", pg_temp
AS $$
DECLARE
  v_ctx record;
  v_class_id integer;
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_security_admin_require(p_session_token, NULL) LIMIT 1;

  SELECT c."ID" INTO v_class_id FROM "Meta"."Classes" c WHERE c."Name" = btrim(COALESCE(p_class_name, '')) LIMIT 1;
  IF v_class_id IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS404', 'meta class not found');
  END IF;

  UPDATE "Meta"."Classes"
  SET "AuditReads" = COALESCE(p_audit_reads, false)
  WHERE "ID" = v_class_id;

  PERFORM portal.fn_session_security_admin_audit(
    v_ctx.session_id,
    v_ctx.user_id,
    v_ctx.active_scope_id,
    'meta.class.audit_reads',
    jsonb_build_object('class_id', v_class_id, 'class_name', p_class_name, 'audit_reads', COALESCE(p_audit_reads, false))
  );
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_set_field_sensitivity(
  p_session_token text,
  p_class_name text,
  p_field_name text,
  p_sensitivity text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "Meta", "RBAC", pg_temp
AS $$
DECLARE
  v_ctx record;
  v_class_id integer;
  v_sens text := lower(btrim(COALESCE(p_sensitivity, '')));
  v_updated int;
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_security_admin_require(p_session_token, NULL) LIMIT 1;

  IF v_sens NOT IN ('none', 'internal', 'sensitive', 'restricted') THEN
    PERFORM portal.fn_semantic_raise('GS400', 'invalid sensitivity level');
  END IF;

  SELECT c."ID" INTO v_class_id FROM "Meta"."Classes" c WHERE c."Name" = btrim(COALESCE(p_class_name, '')) LIMIT 1;
  IF v_class_id IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS404', 'meta class not found');
  END IF;

  UPDATE "Meta"."Fields"
  SET "Sensitivity" = v_sens
  WHERE "ClassID" = v_class_id AND "Name" = btrim(COALESCE(p_field_name, ''));
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated = 0 THEN
    PERFORM portal.fn_semantic_raise('GS404', 'meta field not found on class');
  END IF;

  PERFORM portal.fn_session_security_admin_audit(
    v_ctx.session_id,
    v_ctx.user_id,
    v_ctx.active_scope_id,
    'meta.field.sensitivity',
    jsonb_build_object(
      'class_id', v_class_id,
      'class_name', p_class_name,
      'field_name', p_field_name,
      'sensitivity', v_sens
    )
  );
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_access_audit_list(
  p_session_token text,
  p_obj_id integer DEFAULT NULL,
  p_class_name text DEFAULT NULL,
  p_actor_user_id integer DEFAULT NULL,
  p_from_utc timestamptz DEFAULT NULL,
  p_to_utc timestamptz DEFAULT NULL,
  p_limit integer DEFAULT 100
)
RETURNS TABLE (
  audit_id bigint,
  ledger_seq bigint,
  actor_user_id integer,
  actor_email text,
  session_id integer,
  active_role_id integer,
  scope_id integer,
  class_id integer,
  class_name text,
  object_ids integer[],
  access_route text,
  method_name text,
  break_glass_grant_id integer,
  recorded_at_utc timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = portal, "RBAC", pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_ctx record;
  v_limit int := GREATEST(1, LEAST(COALESCE(p_limit, 100), 1000));
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_security_admin_require(p_session_token, NULL) LIMIT 1;

  RETURN QUERY
  SELECT
    a.audit_id,
    a.ledger_seq,
    a.actor_user_id,
    u.email::text,
    a.session_id,
    a.active_role_id,
    a.scope_id,
    a.class_id,
    a.class_name,
    a.object_ids,
    a.access_route,
    a.method_name,
    a.break_glass_grant_id,
    a.recorded_at_utc
  FROM portal.access_audit a
  LEFT JOIN "RBAC"."Users" u ON u."ID" = a.actor_user_id
  WHERE a.scope_id = v_ctx.active_scope_id
    AND (p_obj_id IS NULL OR p_obj_id = ANY (a.object_ids))
    AND (p_class_name IS NULL OR a.class_name = p_class_name)
    AND (p_actor_user_id IS NULL OR a.actor_user_id = p_actor_user_id)
    AND (p_from_utc IS NULL OR a.recorded_at_utc >= p_from_utc)
    AND (p_to_utc IS NULL OR a.recorded_at_utc <= p_to_utc)
  ORDER BY a.audit_id DESC
  LIMIT v_limit;
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_storage_access_record(
  p_session_token text,
  p_storage_endpoint_name text,
  p_provider text,
  p_operation text,
  p_bucket_or_container text,
  p_object_key text,
  p_outcome text DEFAULT 'allowed',
  p_object_version_id text DEFAULT NULL,
  p_bytes_transferred bigint DEFAULT NULL,
  p_content_sha256 text DEFAULT NULL,
  p_error_code text DEFAULT NULL,
  p_client_ip text DEFAULT NULL,
  p_correlation_id text DEFAULT NULL,
  p_workflow_instance_id bigint DEFAULT NULL,
  p_node_execution_id bigint DEFAULT NULL
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "RBAC", pg_temp
AS $$
DECLARE
  v_ctx record;
  v_op text := lower(btrim(COALESCE(p_operation, '')));
  v_outcome text := lower(btrim(COALESCE(p_outcome, 'allowed')));
  v_role_id integer;
  v_bg_id integer;
  v_audit_id bigint;
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_resolve(p_session_token) LIMIT 1;
  IF v_ctx.session_id IS NULL OR COALESCE(v_ctx.revoked, false) THEN
    PERFORM portal.fn_semantic_raise('GS401', 'session denied');
  END IF;

  IF v_op NOT IN ('read', 'write', 'list', 'delete', 'presign', 'head', 'copy') THEN
    PERFORM portal.fn_semantic_raise('GS400', 'invalid storage operation');
  END IF;
  IF v_outcome NOT IN ('allowed', 'denied', 'error') THEN
    PERFORM portal.fn_semantic_raise('GS400', 'invalid storage access outcome');
  END IF;
  IF NULLIF(btrim(COALESCE(p_bucket_or_container, '')), '') IS NULL
     OR NULLIF(btrim(COALESCE(p_object_key, '')), '') IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS400', 'bucket_or_container and object_key are required');
  END IF;

  v_role_id := portal.fn_session_active_role_id(v_ctx.session_id);
  v_bg_id := portal.fn_active_break_glass_grant_id(v_ctx.user_id, v_ctx.active_scope_id);

  INSERT INTO portal.storage_access_audit (
    actor_kind, actor_user_id, session_id, active_role_id, scope_id,
    workflow_instance_id, node_execution_id,
    storage_endpoint_name, provider, operation, bucket_or_container, object_key,
    object_version_id, bytes_transferred, content_sha256, outcome, error_code,
    client_ip, correlation_id, break_glass_grant_id
  ) VALUES (
    'portal_user', v_ctx.user_id, v_ctx.session_id, v_role_id, v_ctx.active_scope_id,
    p_workflow_instance_id, p_node_execution_id,
    COALESCE(NULLIF(btrim(p_storage_endpoint_name), ''), 'unspecified'),
    COALESCE(NULLIF(btrim(p_provider), ''), 'unspecified'),
    v_op,
    btrim(p_bucket_or_container),
    btrim(p_object_key),
    p_object_version_id,
    p_bytes_transferred,
    p_content_sha256,
    v_outcome,
    p_error_code,
    p_client_ip,
    p_correlation_id,
    v_bg_id
  )
  RETURNING audit_id INTO v_audit_id;

  RETURN v_audit_id;
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_storage_access_audit_list(
  p_session_token text,
  p_storage_endpoint_name text DEFAULT NULL,
  p_bucket_or_container text DEFAULT NULL,
  p_object_key_prefix text DEFAULT NULL,
  p_operation text DEFAULT NULL,
  p_actor_user_id integer DEFAULT NULL,
  p_worker_id bigint DEFAULT NULL,
  p_from_utc timestamptz DEFAULT NULL,
  p_to_utc timestamptz DEFAULT NULL,
  p_limit integer DEFAULT 100
)
RETURNS TABLE (
  audit_id bigint,
  ledger_seq bigint,
  actor_kind text,
  actor_user_id integer,
  actor_email text,
  worker_id bigint,
  session_id integer,
  scope_id integer,
  workflow_instance_id bigint,
  node_execution_id bigint,
  storage_endpoint_name text,
  provider text,
  operation text,
  bucket_or_container text,
  object_key text,
  object_version_id text,
  bytes_transferred bigint,
  content_sha256 text,
  outcome text,
  error_code text,
  client_ip text,
  correlation_id text,
  break_glass_grant_id integer,
  recorded_at_utc timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = portal, "RBAC", pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_ctx record;
  v_limit int := GREATEST(1, LEAST(COALESCE(p_limit, 100), 1000));
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_security_admin_require(p_session_token, NULL) LIMIT 1;

  RETURN QUERY
  SELECT
    s.audit_id,
    s.ledger_seq,
    s.actor_kind,
    s.actor_user_id,
    u.email::text,
    s.worker_id,
    s.session_id,
    s.scope_id,
    s.workflow_instance_id,
    s.node_execution_id,
    s.storage_endpoint_name,
    s.provider,
    s.operation,
    s.bucket_or_container,
    s.object_key,
    s.object_version_id,
    s.bytes_transferred,
    s.content_sha256,
    s.outcome,
    s.error_code,
    s.client_ip,
    s.correlation_id,
    s.break_glass_grant_id,
    s.recorded_at_utc
  FROM portal.storage_access_audit s
  LEFT JOIN "RBAC"."Users" u ON u."ID" = s.actor_user_id
  WHERE (s.scope_id IS NULL OR s.scope_id = v_ctx.active_scope_id)
    AND (p_storage_endpoint_name IS NULL OR s.storage_endpoint_name = p_storage_endpoint_name)
    AND (p_bucket_or_container IS NULL OR s.bucket_or_container = p_bucket_or_container)
    AND (p_object_key_prefix IS NULL OR s.object_key LIKE p_object_key_prefix || '%')
    AND (p_operation IS NULL OR s.operation = lower(p_operation))
    AND (p_actor_user_id IS NULL OR s.actor_user_id = p_actor_user_id)
    AND (p_worker_id IS NULL OR s.worker_id = p_worker_id)
    AND (p_from_utc IS NULL OR s.recorded_at_utc >= p_from_utc)
    AND (p_to_utc IS NULL OR s.recorded_at_utc <= p_to_utc)
  ORDER BY s.audit_id DESC
  LIMIT v_limit;
END;
$$;

CREATE OR REPLACE FUNCTION wf.sp_worker_record_storage_access(
  p_worker_id bigint,
  p_session_token text,
  p_identity_token text,
  p_client_ip text,
  p_storage_endpoint_name text,
  p_provider text,
  p_operation text,
  p_bucket_or_container text,
  p_object_key text,
  p_outcome text DEFAULT 'allowed',
  p_object_version_id text DEFAULT NULL,
  p_bytes_transferred bigint DEFAULT NULL,
  p_content_sha256 text DEFAULT NULL,
  p_error_code text DEFAULT NULL,
  p_correlation_id text DEFAULT NULL,
  p_workflow_instance_id bigint DEFAULT NULL,
  p_node_execution_id bigint DEFAULT NULL
)
RETURNS TABLE (
  audit_id bigint,
  recorded_at_utc timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = wf, portal, "RBAC", cfg, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_op text := lower(btrim(COALESCE(p_operation, '')));
  v_outcome text := lower(btrim(COALESCE(p_outcome, 'allowed')));
  v_user_id integer;
  v_audit_id bigint;
  v_ts timestamptz;
BEGIN
  CALL wf.wf_worker_authenticate(
    p_worker_id, p_session_token, p_identity_token, p_client_ip
  );

  IF v_op NOT IN ('read', 'write', 'list', 'delete', 'presign', 'head', 'copy') THEN
    RAISE EXCEPTION 'invalid storage operation %', p_operation USING ERRCODE = '22023';
  END IF;
  IF v_outcome NOT IN ('allowed', 'denied', 'error') THEN
    RAISE EXCEPTION 'invalid storage outcome %', p_outcome USING ERRCODE = '22023';
  END IF;
  IF NULLIF(btrim(COALESCE(p_bucket_or_container, '')), '') IS NULL
     OR NULLIF(btrim(COALESCE(p_object_key, '')), '') IS NULL THEN
    RAISE EXCEPTION 'bucket_or_container and object_key are required' USING ERRCODE = '22023';
  END IF;

  SELECT w.rbac_user_id INTO v_user_id FROM wf.worker w WHERE w.id = p_worker_id;

  INSERT INTO portal.storage_access_audit (
    actor_kind, actor_user_id, worker_id,
    workflow_instance_id, node_execution_id,
    storage_endpoint_name, provider, operation, bucket_or_container, object_key,
    object_version_id, bytes_transferred, content_sha256, outcome, error_code,
    client_ip, correlation_id
  ) VALUES (
    'worker', v_user_id, p_worker_id,
    p_workflow_instance_id, p_node_execution_id,
    COALESCE(NULLIF(btrim(p_storage_endpoint_name), ''), 'unspecified'),
    COALESCE(NULLIF(btrim(p_provider), ''), 'unspecified'),
    v_op,
    btrim(p_bucket_or_container),
    btrim(p_object_key),
    p_object_version_id,
    p_bytes_transferred,
    p_content_sha256,
    v_outcome,
    p_error_code,
    p_client_ip,
    p_correlation_id
  )
  RETURNING portal.storage_access_audit.audit_id, portal.storage_access_audit.recorded_at_utc
  INTO v_audit_id, v_ts;

  RETURN QUERY SELECT v_audit_id, v_ts;
END;
$$;

-- Read-only Meta classes exposing access audit entries in the generic catalog/grid.
DO $audit_meta_classes$
DECLARE
  v_text bigint;
  v_int bigint;
  v_ts bigint;
  v_list bigint;
  v_entity int;
  v_class int;
BEGIN
  SELECT id INTO v_text FROM wf.data_type WHERE name = 'platform/security/Text' AND version = '1.0';
  SELECT id INTO v_int FROM wf.data_type WHERE name = 'platform/security/Integer' AND version = '1.0';
  SELECT id INTO v_ts FROM wf.data_type WHERE name = 'platform/security/Timestamp' AND version = '1.0';
  SELECT id INTO v_list FROM wf.data_type WHERE name = 'platform/security/TextList' AND version = '1.0';
  SELECT c."ID" INTO v_entity FROM "Meta"."Classes" c WHERE c."Name" = 'platform/Entity' LIMIT 1;

  IF v_entity IS NULL OR v_text IS NULL OR v_int IS NULL OR v_ts IS NULL THEN
    RETURN;
  END IF;

  INSERT INTO "Meta"."Classes" ("Name", "ParentID")
  SELECT v.name, v_entity
  FROM (VALUES ('platform/AccessAuditEntry'), ('platform/StorageAccessAuditEntry')) AS v(name)
  WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Classes" c WHERE c."Name" = v.name);

  PERFORM "Meta".sp_backfill_all_class_hierarchies();

  SELECT c."ID" INTO v_class FROM "Meta"."Classes" c WHERE c."Name" = 'platform/AccessAuditEntry';
  IF v_class IS NOT NULL THEN
    INSERT INTO "Meta"."Fields" ("ClassID", "Name", "TypeID", "Required", "Description")
    SELECT v_class, f.name, f.type_id, f.req, f.descr
    FROM (VALUES
      ('Label', v_text, true, 'Display label'),
      ('AuditId', v_int, true, 'Ledger audit id'),
      ('ActorUserId', v_int, true, 'Actor user id'),
      ('SessionId', v_int, true, 'Portal session id'),
      ('ActiveRoleId', v_int, false, 'Active role id'),
      ('ScopeId', v_int, false, 'Tenant scope id'),
      ('ClassName', v_text, true, 'Audited class name'),
      ('AccessRoute', v_text, true, 'Session route or RPC'),
      ('BreakGlassGrantId', v_int, false, 'Active break-glass grant id if any'),
      ('RecordedAtUtc', v_ts, true, 'Recorded UTC timestamp')
    ) AS f(name, type_id, req, descr)
    WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Fields" x WHERE x."ClassID" = v_class AND x."Name" = f.name);
  END IF;

  SELECT c."ID" INTO v_class FROM "Meta"."Classes" c WHERE c."Name" = 'platform/StorageAccessAuditEntry';
  IF v_class IS NOT NULL THEN
    INSERT INTO "Meta"."Fields" ("ClassID", "Name", "TypeID", "Required", "Description")
    SELECT v_class, f.name, f.type_id, f.req, f.descr
    FROM (VALUES
      ('Label', v_text, true, 'Display label'),
      ('AuditId', v_int, true, 'Ledger audit id'),
      ('ActorKind', v_text, true, 'portal_user, worker, or system'),
      ('ActorUserId', v_int, false, 'Actor user id if known'),
      ('WorkerId', v_int, false, 'Worker id if performed by a worker'),
      ('StorageEndpointName', v_text, true, 'Configured storage endpoint name'),
      ('Provider', v_text, true, 'Storage provider type'),
      ('Operation', v_text, true, 'read, write, list, delete, presign, head, or copy'),
      ('BucketOrContainer', v_text, true, 'Cloud bucket or container'),
      ('ObjectKey', v_text, true, 'Cloud object key'),
      ('Outcome', v_text, true, 'allowed, denied, or error'),
      ('BreakGlassGrantId', v_int, false, 'Active break-glass grant id if any'),
      ('RecordedAtUtc', v_ts, true, 'Recorded UTC timestamp')
    ) AS f(name, type_id, req, descr)
    WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Fields" x WHERE x."ClassID" = v_class AND x."Name" = f.name);
  END IF;
END
$audit_meta_classes$;

SELECT portal.sp_platform_god_architect_class_acl_sync();

CREATE OR REPLACE FUNCTION portal.fn_semantic_core_list_access_audit(
  p_user_id integer,
  p_params jsonb,
  p_limit integer
)
RETURNS SETOF portal.core_access_audit_row
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = portal, "RBAC", pg_temp
AS $$
DECLARE
  v_class_name text := NULLIF(btrim(COALESCE(p_params->>'class_name', '')), '');
  v_limit integer := GREATEST(1, LEAST(COALESCE(p_limit, 100), 500));
BEGIN
  IF p_user_id IS NULL THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT
    a.audit_id::integer,
    a.actor_user_id::integer,
    u.email::text,
    a.scope_id::integer,
    a.class_name::text,
    a.access_route::text,
    a.method_name::text,
    a.break_glass_grant_id::integer,
    a.recorded_at_utc
  FROM portal.access_audit a
  LEFT JOIN "RBAC"."Users" u ON u."ID" = a.actor_user_id
  WHERE EXISTS (
      SELECT 1
      FROM "RBAC"."UserRoleGrants" g
      WHERE g."UserID" = p_user_id
        AND COALESCE(g."Active", true)
        AND g."RevokedAtUtc" IS NULL
        AND g."ScopeID" = a.scope_id
    )
    AND (v_class_name IS NULL OR a.class_name = v_class_name)
  ORDER BY a.audit_id DESC
  LIMIT v_limit;
END;
$$;

COMMIT;
