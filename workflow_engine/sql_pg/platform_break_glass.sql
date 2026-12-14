/*
  W9 — Emergency break-glass access grants, review workflow, and tagging.

  Seeds narrow role `break_glass`, protects against escalating `break_glass` with
  `platform.model.architect` or `platform.security.admin`, models
  `platform/BreakGlassGrant` in Meta, tags read audits & Meta history writes with
  the active break-glass grant id, excludes expired break-glass grants from
  selectable session roles immediately on expiry, and enforces non-self review.

  Idempotent: safe to re-run with apply_schema.sh. UTC timestamps only.
*/

BEGIN;

INSERT INTO "RBAC"."Roles" ("Name", "BypassScope")
SELECT 'break_glass', false
WHERE NOT EXISTS (SELECT 1 FROM "RBAC"."Roles" r WHERE r."Name" = 'break_glass');

DO $break_glass_role_perms$
DECLARE
  v_bg_role int;
  v_perm_id int;
  v_perm_name text;
BEGIN
  SELECT r."ID" INTO v_bg_role FROM "RBAC"."Roles" r WHERE r."Name" = 'break_glass' LIMIT 1;
  IF v_bg_role IS NULL THEN
    RETURN;
  END IF;

  FOREACH v_perm_name IN ARRAY ARRAY['meta.schema.read', 'meta.object.read']
  LOOP
    SELECT p."ID" INTO v_perm_id FROM "RBAC"."Permissions" p WHERE p."Name" = v_perm_name LIMIT 1;
    IF v_perm_id IS NOT NULL THEN
      INSERT INTO "RBAC"."Role_Permissions" ("RoleID", "PermissionID")
      VALUES (v_bg_role, v_perm_id)
      ON CONFLICT DO NOTHING;
    END IF;
  END LOOP;
END
$break_glass_role_perms$;

CREATE OR REPLACE FUNCTION portal.fn_guard_break_glass_role_permissions()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "RBAC", pg_temp
AS $$
DECLARE
  v_role_name text;
  v_perm_name text;
BEGIN
  SELECT r."Name" INTO v_role_name FROM "RBAC"."Roles" r WHERE r."ID" = NEW."RoleID";
  SELECT p."Name" INTO v_perm_name FROM "RBAC"."Permissions" p WHERE p."ID" = NEW."PermissionID";
  IF v_role_name = 'break_glass'
     AND v_perm_name IN ('platform.model.architect', 'platform.security.admin') THEN
    RAISE EXCEPTION 'break_glass role may never hold %', v_perm_name USING ERRCODE = 'GS409';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_break_glass_role_permissions ON "RBAC"."Role_Permissions";
CREATE TRIGGER trg_guard_break_glass_role_permissions
  BEFORE INSERT OR UPDATE ON "RBAC"."Role_Permissions"
  FOR EACH ROW EXECUTE FUNCTION portal.fn_guard_break_glass_role_permissions();

INSERT INTO cfg.portal_auth_defaults (key, value_json)
VALUES
  ('portal_break_glass_max_duration_seconds', '14400'::jsonb),
  ('portal_break_glass_review_period_seconds', '86400'::jsonb),
  ('portal_break_glass_min_justification_chars', '20'::jsonb)
ON CONFLICT (key) DO NOTHING;

CREATE TABLE IF NOT EXISTS portal.break_glass_grant (
  grant_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  grantee_user_id integer NOT NULL REFERENCES "RBAC"."Users" ("ID"),
  scope_id integer NOT NULL REFERENCES "RBAC"."Scopes" ("ScopeID"),
  session_id integer NULL,
  role_grant_id integer NULL,
  meta_obj_id integer NULL,
  justification text NOT NULL,
  starts_at_utc timestamptz NOT NULL DEFAULT now(),
  expires_at_utc timestamptz NOT NULL,
  status varchar(24) NOT NULL DEFAULT 'ACTIVE',
  revoked_at_utc timestamptz NULL,
  revoked_by_user_id integer NULL,
  review_outcome varchar(32) NULL,
  reviewer_user_id integer NULL,
  reviewed_at_utc timestamptz NULL,
  review_notes text NULL,
  created_at_utc timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "CK_portal_break_glass_status"
    CHECK (status IN ('ACTIVE', 'REVOKED', 'EXPIRED')),
  CONSTRAINT "CK_portal_break_glass_review_outcome"
    CHECK (review_outcome IS NULL OR review_outcome IN ('approved', 'flagged', 'escalated')),
  CONSTRAINT "CK_portal_break_glass_window"
    CHECK (expires_at_utc > starts_at_utc)
);

CREATE INDEX IF NOT EXISTS "IX_portal_break_glass_active"
  ON portal.break_glass_grant (grantee_user_id, scope_id, status, expires_at_utc);
CREATE INDEX IF NOT EXISTS "IX_portal_break_glass_overdue"
  ON portal.break_glass_grant (starts_at_utc)
  WHERE reviewed_at_utc IS NULL;

REVOKE ALL ON portal.break_glass_grant FROM PUBLIC;

CREATE OR REPLACE FUNCTION portal.fn_active_break_glass_grant_id(
  p_user_id integer,
  p_scope_id integer
)
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = portal, pg_temp
AS $$
  SELECT bg.grant_id
  FROM portal.break_glass_grant bg
  WHERE bg.grantee_user_id = p_user_id
    AND bg.scope_id = p_scope_id
    AND bg.status = 'ACTIVE'
    AND bg.starts_at_utc <= now()
    AND bg.expires_at_utc > now()
  ORDER BY bg.grant_id DESC
  LIMIT 1;
$$;

-- Exclude expired break-glass grants immediately from selectable roles (even pre-ExpireDue).
CREATE OR REPLACE FUNCTION portal.fn_session_user_selectable_role_ids(
  p_user_id integer,
  p_scope_id integer
)
RETURNS TABLE (role_id integer)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = portal, "RBAC", pg_temp
AS $$
  SELECT DISTINCT g."RoleID"
  FROM "RBAC"."UserRoleGrants" g
  INNER JOIN "RBAC"."Roles" r ON r."ID" = g."RoleID"
  WHERE g."UserID" = p_user_id
    AND g."Active"
    AND g."RevokedAtUtc" IS NULL
    AND p_scope_id IS NOT NULL
    AND (
      COALESCE(r."BypassScope", false)
      OR g."ScopeID" = p_scope_id
    )
    AND (
      r."Name" <> 'break_glass'
      OR EXISTS (
        SELECT 1
        FROM portal.break_glass_grant bg
        WHERE bg.role_grant_id = g."ID"
          AND bg.status = 'ACTIVE'
          AND bg.starts_at_utc <= now()
          AND bg.expires_at_utc > now()
      )
    );
$$;

-- Tag Meta history writes during an active break-glass window (column appended nullable so hash chains preserve null-stripped baseline).
ALTER TABLE "Meta"."ObjValuesHistory"
  ADD COLUMN IF NOT EXISTS "BreakGlassGrantID" integer NULL;

CREATE OR REPLACE FUNCTION "Meta".fn_history_capture()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = "Meta", portal, pg_temp
AS $$
DECLARE
  v_kind text;
  v_uid integer := "Meta".fn_history_actor_user_id();
  v_sid integer := "Meta".fn_history_actor_session_id();
  v_class integer;
  v_obj integer;
  v_scope integer;
  v_bg integer;
BEGIN
  IF TG_TABLE_NAME = 'Objs' THEN
    v_obj := CASE WHEN TG_OP = 'DELETE' THEN OLD."ID" ELSE NEW."ID" END;
    SELECT s."ScopeID" INTO v_scope FROM portal."ScopedMetaObjects" s WHERE s."ObjID" = v_obj;
    IF v_uid IS NOT NULL AND v_scope IS NOT NULL THEN
      v_bg := portal.fn_active_break_glass_grant_id(v_uid, v_scope);
    END IF;
    IF TG_OP = 'INSERT' THEN
      INSERT INTO "Meta"."ObjValuesHistory" ("ChangeKind", "ObjID", "ClassID", "ActorUserID", "ActorSessionID", "BreakGlassGrantID")
      VALUES ('object.create', NEW."ID", NEW."ClassID", v_uid, v_sid, v_bg);
    ELSIF TG_OP = 'DELETE' THEN
      INSERT INTO "Meta"."ObjValuesHistory" ("ChangeKind", "ObjID", "ClassID", "ActorUserID", "ActorSessionID", "BreakGlassGrantID")
      VALUES ('object.delete', OLD."ID", OLD."ClassID", v_uid, v_sid, v_bg);
    ELSIF NEW."ClassID" IS DISTINCT FROM OLD."ClassID" THEN
      INSERT INTO "Meta"."ObjValuesHistory" (
        "ChangeKind", "ObjID", "ClassID", "DataBefore", "DataAfter", "ActorUserID", "ActorSessionID", "BreakGlassGrantID"
      ) VALUES (
        'object.reclass', NEW."ID", NEW."ClassID",
        jsonb_build_object('ClassID', OLD."ClassID"), jsonb_build_object('ClassID', NEW."ClassID"),
        v_uid, v_sid, v_bg
      );
    END IF;
    RETURN NULL;
  END IF;

  IF TG_TABLE_NAME = 'ObjValues' THEN
    IF TG_OP = 'UPDATE' AND NEW."Data" IS NOT DISTINCT FROM OLD."Data"
       AND NEW."ClassID" IS NOT DISTINCT FROM OLD."ClassID" THEN
      RETURN NULL;
    END IF;
    v_obj := CASE WHEN TG_OP = 'DELETE' THEN OLD."ObjID" ELSE NEW."ObjID" END;
    SELECT s."ScopeID" INTO v_scope FROM portal."ScopedMetaObjects" s WHERE s."ObjID" = v_obj;
    IF v_uid IS NOT NULL AND v_scope IS NOT NULL THEN
      v_bg := portal.fn_active_break_glass_grant_id(v_uid, v_scope);
    END IF;
    v_kind := CASE TG_OP WHEN 'INSERT' THEN 'values.insert' WHEN 'UPDATE' THEN 'values.update' ELSE 'values.delete' END;
    SELECT o."ClassID" INTO v_class
    FROM "Meta"."Objs" o
    WHERE o."ID" = v_obj;
    INSERT INTO "Meta"."ObjValuesHistory" (
      "ChangeKind", "ObjID", "ClassID", "LevelClassID", "DataBefore", "DataAfter", "ActorUserID", "ActorSessionID", "BreakGlassGrantID"
    ) VALUES (
      v_kind,
      v_obj,
      v_class,
      CASE WHEN TG_OP = 'DELETE' THEN OLD."ClassID" ELSE NEW."ClassID" END,
      CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE OLD."Data" END,
      CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE NEW."Data" END,
      v_uid, v_sid, v_bg
    );
    RETURN NULL;
  END IF;

  IF TG_TABLE_NAME = 'Links' THEN
    IF (TG_OP = 'DELETE' AND OLD."ObjID1" IS NULL) OR (TG_OP <> 'DELETE' AND NEW."ObjID1" IS NULL) THEN
      RETURN NULL;
    END IF;
    IF TG_OP = 'UPDATE' AND to_jsonb(NEW) IS NOT DISTINCT FROM to_jsonb(OLD) THEN
      RETURN NULL;
    END IF;
    v_obj := CASE WHEN TG_OP = 'DELETE' THEN OLD."ObjID1" ELSE NEW."ObjID1" END;
    SELECT s."ScopeID" INTO v_scope FROM portal."ScopedMetaObjects" s WHERE s."ObjID" = v_obj;
    IF v_uid IS NOT NULL AND v_scope IS NOT NULL THEN
      v_bg := portal.fn_active_break_glass_grant_id(v_uid, v_scope);
    END IF;
    v_kind := CASE TG_OP WHEN 'INSERT' THEN 'link.create' WHEN 'UPDATE' THEN 'link.update' ELSE 'link.delete' END;
    INSERT INTO "Meta"."ObjValuesHistory" (
      "ChangeKind", "ObjID", "LinkID", "MetaLinkID", "ObjID2", "DataBefore", "DataAfter", "ActorUserID", "ActorSessionID", "BreakGlassGrantID"
    ) VALUES (
      v_kind,
      v_obj,
      CASE WHEN TG_OP = 'DELETE' THEN OLD."ID" ELSE NEW."ID" END,
      CASE WHEN TG_OP = 'DELETE' THEN OLD."MetaLinkID" ELSE NEW."MetaLinkID" END,
      CASE WHEN TG_OP = 'DELETE' THEN OLD."ObjID2" ELSE NEW."ObjID2" END,
      CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE to_jsonb(OLD) END,
      CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE to_jsonb(NEW) END,
      v_uid, v_sid, v_bg
    );
    RETURN NULL;
  END IF;

  IF TG_TABLE_NAME = 'ScopedMetaObjects' THEN
    IF TG_OP = 'UPDATE' AND NEW."ScopeID" IS NOT DISTINCT FROM OLD."ScopeID" THEN
      RETURN NULL;
    END IF;
    v_scope := COALESCE(CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE NEW."ScopeID" END, CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE OLD."ScopeID" END);
    IF v_uid IS NOT NULL AND v_scope IS NOT NULL THEN
      v_bg := portal.fn_active_break_glass_grant_id(v_uid, v_scope);
    END IF;
    IF TG_OP IN ('UPDATE', 'DELETE') THEN
      INSERT INTO "Meta"."ObjValuesHistory" ("ChangeKind", "ObjID", "ScopeID", "ActorUserID", "ActorSessionID", "BreakGlassGrantID")
      VALUES ('object.unscope', OLD."ObjID", OLD."ScopeID", v_uid, v_sid, v_bg);
    END IF;
    IF TG_OP IN ('INSERT', 'UPDATE') THEN
      INSERT INTO "Meta"."ObjValuesHistory" ("ChangeKind", "ObjID", "ScopeID", "ActorUserID", "ActorSessionID", "BreakGlassGrantID")
      VALUES ('object.scope', NEW."ObjID", NEW."ScopeID", v_uid, v_sid, v_bg);
    END IF;
    RETURN NULL;
  END IF;

  RETURN NULL;
END;
$$;

DO $break_glass_meta$
DECLARE
  v_text bigint;
  v_int bigint;
  v_ts bigint;
  v_entity int;
  v_class int;
BEGIN
  SELECT id INTO v_text FROM wf.data_type WHERE name = 'platform/security/Text' AND version = '1.0';
  SELECT id INTO v_int FROM wf.data_type WHERE name = 'platform/security/Integer' AND version = '1.0';
  SELECT id INTO v_ts FROM wf.data_type WHERE name = 'platform/security/Timestamp' AND version = '1.0';
  SELECT c."ID" INTO v_entity FROM "Meta"."Classes" c WHERE c."Name" = 'platform/Entity' LIMIT 1;

  IF v_entity IS NULL OR v_text IS NULL OR v_int IS NULL OR v_ts IS NULL THEN
    RETURN;
  END IF;

  INSERT INTO "Meta"."Classes" ("Name", "ParentID")
  SELECT 'platform/BreakGlassGrant', v_entity
  WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Classes" c WHERE c."Name" = 'platform/BreakGlassGrant');

  PERFORM "Meta".sp_backfill_all_class_hierarchies();

  SELECT c."ID" INTO v_class FROM "Meta"."Classes" c WHERE c."Name" = 'platform/BreakGlassGrant';
  IF v_class IS NOT NULL THEN
    INSERT INTO "Meta"."Fields" ("ClassID", "Name", "TypeID", "Required", "Description")
    SELECT v_class, f.name, f.type_id, f.req, f.descr
    FROM (VALUES
      ('Label', v_text, true, 'Display label'),
      ('GrantId', v_int, true, 'Break-glass grant id'),
      ('Grantee', v_int, true, 'Grantee user id'),
      ('Scope', v_int, true, 'Tenant scope id'),
      ('Justification', v_text, true, 'Emergency justification'),
      ('StartsAtUtc', v_ts, true, 'Activation timestamp (UTC)'),
      ('ExpiresAtUtc', v_ts, true, 'Expiration timestamp (UTC)'),
      ('Status', v_text, true, 'ACTIVE, REVOKED, or EXPIRED'),
      ('ReviewOutcome', v_text, false, 'approved, flagged, or escalated'),
      ('Reviewer', v_int, false, 'Reviewing security admin user id'),
      ('ReviewedAtUtc', v_ts, false, 'Review timestamp (UTC)')
    ) AS f(name, type_id, req, descr)
    WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Fields" x WHERE x."ClassID" = v_class AND x."Name" = f.name);

    INSERT INTO "Meta"."Methods" ("ClassID", "Name", "Description", "ImplKind", "ImplRef", "IsAbstract", "RequiresStepUp", "StepUpMaxAgeSeconds")
    SELECT v_class, m.name, m.descr, 'sql', m.impl_ref, false, m.step_up, m.max_age
    FROM (VALUES
      ('Activate', 'Activate time-boxed break-glass access (step-up required)', 'portal.sp_session_break_glass_activate', true, 300),
      ('Revoke', 'Revoke an active break-glass grant early', 'portal.sp_session_break_glass_revoke', false, NULL::int),
      ('Review', 'Mandatory post-incident review by a different security admin', 'portal.sp_session_break_glass_review', false, NULL::int),
      ('ExpireDue', 'Expire elapsed break-glass grants', 'portal.sp_session_break_glass_expire_due', false, NULL::int)
    ) AS m(name, descr, impl_ref, step_up, max_age)
    WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Methods" x WHERE x."ClassID" = v_class AND x."Name" = m.name);
  END IF;
END
$break_glass_meta$;

SELECT portal.sp_platform_god_architect_class_acl_sync();

CREATE OR REPLACE FUNCTION portal.sp_session_break_glass_activate(
  p_session_token text,
  p_justification text,
  p_duration_seconds integer DEFAULT 3600
)
RETURNS TABLE (
  grant_id integer,
  role_grant_id integer,
  meta_obj_id integer,
  starts_at_utc timestamptz,
  expires_at_utc timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "Meta", "RBAC", cfg, pg_temp
SET "TimeZone" = 'UTC'
AS $$
#variable_conflict use_column
DECLARE
  v_ctx record;
  v_just text := btrim(COALESCE(p_justification, ''));
  v_min_chars int := cfg.fn_portal_auth_int('portal_break_glass_min_justification_chars', 20);
  v_max_dur int := cfg.fn_portal_auth_int('portal_break_glass_max_duration_seconds', 14400);
  v_dur int := COALESCE(p_duration_seconds, 3600);
  v_bg_role_id int;
  v_starts timestamptz := now();
  v_expires timestamptz;
  v_role_grant_id int;
  v_grant_id int;
  v_bg_class_id int;
  v_obj_id int;
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_resolve(p_session_token) LIMIT 1;
  IF v_ctx.session_id IS NULL OR COALESCE(v_ctx.revoked, false) THEN
    PERFORM portal.fn_semantic_raise('GS401', 'session denied');
  END IF;
  IF v_ctx.active_scope_id IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS403', 'active scope required for break-glass access');
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM "RBAC"."UserRoleGrants" g
    JOIN "RBAC"."Roles" r ON r."ID" = g."RoleID"
    WHERE g."UserID" = v_ctx.user_id
      AND g."Active"
      AND g."RevokedAtUtc" IS NULL
      AND (COALESCE(r."BypassScope", false) OR g."ScopeID" = v_ctx.active_scope_id)
  ) THEN
    PERFORM portal.fn_semantic_raise('GS403', 'user lacks an active membership in this scope');
  END IF;

  PERFORM portal.fn_session_assert_step_up(v_ctx.session_id, 300, true);

  IF char_length(v_just) < v_min_chars THEN
    PERFORM portal.fn_semantic_raise(
      'GS400',
      format('break-glass justification must be at least %s characters', v_min_chars)
    );
  END IF;
  IF v_dur <= 0 OR v_dur > v_max_dur THEN
    PERFORM portal.fn_semantic_raise(
      'GS400',
      format('break-glass duration must be between 1 and %s seconds', v_max_dur)
    );
  END IF;

  SELECT r."ID" INTO v_bg_role_id FROM "RBAC"."Roles" r WHERE r."Name" = 'break_glass' LIMIT 1;
  IF v_bg_role_id IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS404', 'break_glass role not seeded');
  END IF;

  v_expires := v_starts + make_interval(secs => v_dur);

  INSERT INTO "RBAC"."UserRoleGrants" ("UserID", "RoleID", "GrantType", "ScopeID", "Active", "GrantedAtUtc")
  VALUES (v_ctx.user_id, v_bg_role_id, 'BREAK_GLASS', v_ctx.active_scope_id, true, v_starts)
  RETURNING "ID" INTO v_role_grant_id;

  INSERT INTO portal.break_glass_grant (
    grantee_user_id, scope_id, session_id, role_grant_id, justification, starts_at_utc, expires_at_utc, status
  ) VALUES (
    v_ctx.user_id, v_ctx.active_scope_id, v_ctx.session_id, v_role_grant_id, v_just, v_starts, v_expires, 'ACTIVE'
  )
  RETURNING portal.break_glass_grant.grant_id INTO v_grant_id;

  PERFORM set_config('goliath.actor_user_id', v_ctx.user_id::text, true);
  PERFORM set_config('goliath.actor_session_id', v_ctx.session_id::text, true);

  SELECT c."ID" INTO v_bg_class_id FROM "Meta"."Classes" c WHERE c."Name" = 'platform/BreakGlassGrant' LIMIT 1;
  IF v_bg_class_id IS NOT NULL THEN
    v_obj_id := "Meta".sp_obj_insert(
      v_bg_class_id,
      jsonb_build_object(
        'Label', format('Break-glass #%s', v_grant_id),
        'GrantId', v_grant_id,
        'Grantee', v_ctx.user_id,
        'Scope', v_ctx.active_scope_id,
        'Justification', v_just,
        'StartsAtUtc', to_char(v_starts, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'ExpiresAtUtc', to_char(v_expires, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'Status', 'ACTIVE'
      )
    );
    INSERT INTO portal."ScopedMetaObjects" ("ObjID", "ScopeID")
    VALUES (v_obj_id, v_ctx.active_scope_id);

    UPDATE portal.break_glass_grant
    SET meta_obj_id = v_obj_id
    WHERE portal.break_glass_grant.grant_id = v_grant_id;
  END IF;

  INSERT INTO "RBAC"."Session_Roles" ("SessionID", "RoleID")
  VALUES (v_ctx.session_id, v_bg_role_id)
  ON CONFLICT DO NOTHING;

  DELETE FROM "RBAC"."Session_Roles"
  WHERE "SessionID" = v_ctx.session_id AND "RoleID" <> v_bg_role_id;

  PERFORM portal.fn_session_security_admin_audit(
    v_ctx.session_id,
    v_ctx.user_id,
    v_ctx.active_scope_id,
    'break_glass.activate',
    jsonb_build_object(
      'grant_id', v_grant_id,
      'role_grant_id', v_role_grant_id,
      'meta_obj_id', v_obj_id,
      'expires_at_utc', v_expires
    )
  );

  RETURN QUERY SELECT v_grant_id, v_role_grant_id, v_obj_id, v_starts, v_expires;
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_break_glass_revoke(
  p_session_token text,
  p_grant_id integer
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "Meta", "RBAC", pg_temp
AS $$
DECLARE
  v_ctx record;
  v_bg portal.break_glass_grant%ROWTYPE;
  v_now timestamptz := now();
  v_is_sec_admin boolean;
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_resolve(p_session_token) LIMIT 1;
  IF v_ctx.session_id IS NULL OR COALESCE(v_ctx.revoked, false) THEN
    PERFORM portal.fn_semantic_raise('GS401', 'session denied');
  END IF;

  SELECT * INTO v_bg FROM portal.break_glass_grant bg WHERE bg.grant_id = p_grant_id;
  IF NOT FOUND THEN
    PERFORM portal.fn_semantic_raise('GS404', 'break-glass grant not found');
  END IF;

  IF v_bg.scope_id IS DISTINCT FROM v_ctx.active_scope_id THEN
    PERFORM portal.fn_semantic_raise('GS404', 'break-glass grant not found in active scope');
  END IF;

  v_is_sec_admin := portal.fn_semantic_session_has_permission(v_ctx.user_id, 'platform.security.admin');
  IF NOT v_is_sec_admin AND v_bg.grantee_user_id IS DISTINCT FROM v_ctx.user_id THEN
    PERFORM portal.fn_semantic_raise('GS403', 'not authorized to revoke break-glass grant');
  END IF;

  IF v_bg.status <> 'ACTIVE' THEN
    RETURN false;
  END IF;

  PERFORM set_config('goliath.actor_user_id', v_ctx.user_id::text, true);
  PERFORM set_config('goliath.actor_session_id', v_ctx.session_id::text, true);

  UPDATE portal.break_glass_grant
  SET status = 'REVOKED',
      revoked_at_utc = v_now,
      revoked_by_user_id = v_ctx.user_id
  WHERE grant_id = p_grant_id;

  IF v_bg.role_grant_id IS NOT NULL THEN
    UPDATE "RBAC"."UserRoleGrants"
    SET "Active" = false,
        "RevokedAtUtc" = v_now
    WHERE "ID" = v_bg.role_grant_id;
  END IF;

  DELETE FROM "RBAC"."Session_Roles" sr
  USING "RBAC"."Roles" r
  WHERE sr."RoleID" = r."ID"
    AND r."Name" = 'break_glass'
    AND sr."SessionID" IN (
      SELECT s."ID" FROM "RBAC"."Sessions" s
      WHERE s."UserID" = v_bg.grantee_user_id AND s."ActiveScopeID" = v_bg.scope_id
    );

  IF v_bg.meta_obj_id IS NOT NULL THEN
    PERFORM "Meta".sp_obj_update(
      v_bg.meta_obj_id,
      "Meta".fn_merged_obj_document(v_bg.meta_obj_id) || jsonb_build_object('Status', 'REVOKED')
    );
  END IF;

  PERFORM portal.fn_session_security_admin_audit(
    v_ctx.session_id,
    v_ctx.user_id,
    v_ctx.active_scope_id,
    'break_glass.revoke',
    jsonb_build_object('grant_id', p_grant_id)
  );

  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_break_glass_review(
  p_session_token text,
  p_grant_id integer,
  p_review_outcome text,
  p_review_notes text DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "Meta", "RBAC", pg_temp
SET "TimeZone" = 'UTC'
AS $$
DECLARE
  v_ctx record;
  v_bg portal.break_glass_grant%ROWTYPE;
  v_outcome text := lower(btrim(COALESCE(p_review_outcome, '')));
  v_now timestamptz := now();
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_security_admin_require(p_session_token, NULL) LIMIT 1;

  IF v_outcome NOT IN ('approved', 'flagged', 'escalated') THEN
    PERFORM portal.fn_semantic_raise('GS400', 'invalid review outcome');
  END IF;

  SELECT * INTO v_bg FROM portal.break_glass_grant bg WHERE bg.grant_id = p_grant_id;
  IF NOT FOUND OR v_bg.scope_id IS DISTINCT FROM v_ctx.active_scope_id THEN
    PERFORM portal.fn_semantic_raise('GS404', 'break-glass grant not found in active scope');
  END IF;

  IF v_bg.grantee_user_id = v_ctx.user_id THEN
    PERFORM portal.fn_semantic_raise('GS403', 'break-glass grantee cannot review their own grant');
  END IF;

  PERFORM set_config('goliath.actor_user_id', v_ctx.user_id::text, true);
  PERFORM set_config('goliath.actor_session_id', v_ctx.session_id::text, true);

  UPDATE portal.break_glass_grant
  SET review_outcome = v_outcome,
      reviewer_user_id = v_ctx.user_id,
      reviewed_at_utc = v_now,
      review_notes = NULLIF(btrim(COALESCE(p_review_notes, '')), '')
  WHERE grant_id = p_grant_id;

  IF v_bg.meta_obj_id IS NOT NULL THEN
    PERFORM "Meta".sp_obj_update(
      v_bg.meta_obj_id,
      "Meta".fn_merged_obj_document(v_bg.meta_obj_id) || jsonb_build_object(
        'ReviewOutcome', v_outcome,
        'Reviewer', v_ctx.user_id,
        'ReviewedAtUtc', to_char(v_now, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
      )
    );
  END IF;

  PERFORM portal.fn_session_security_admin_audit(
    v_ctx.session_id,
    v_ctx.user_id,
    v_ctx.active_scope_id,
    'break_glass.review',
    jsonb_build_object('grant_id', p_grant_id, 'review_outcome', v_outcome)
  );
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_break_glass_expire_due()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "Meta", "RBAC", pg_temp
AS $$
DECLARE
  v_bg record;
  v_now timestamptz := now();
  v_count int := 0;
BEGIN
  FOR v_bg IN
    SELECT *
    FROM portal.break_glass_grant bg
    WHERE bg.status = 'ACTIVE'
      AND bg.expires_at_utc <= v_now
  LOOP
    UPDATE portal.break_glass_grant
    SET status = 'EXPIRED'
    WHERE grant_id = v_bg.grant_id;

    IF v_bg.role_grant_id IS NOT NULL THEN
      UPDATE "RBAC"."UserRoleGrants"
      SET "Active" = false,
          "RevokedAtUtc" = v_now
      WHERE "ID" = v_bg.role_grant_id;
    END IF;

    DELETE FROM "RBAC"."Session_Roles" sr
    USING "RBAC"."Roles" r
    WHERE sr."RoleID" = r."ID"
      AND r."Name" = 'break_glass'
      AND sr."SessionID" IN (
        SELECT s."ID" FROM "RBAC"."Sessions" s
        WHERE s."UserID" = v_bg.grantee_user_id AND s."ActiveScopeID" = v_bg.scope_id
      );

    IF v_bg.meta_obj_id IS NOT NULL THEN
      PERFORM "Meta".sp_obj_update(
        v_bg.meta_obj_id,
        "Meta".fn_merged_obj_document(v_bg.meta_obj_id) || jsonb_build_object('Status', 'EXPIRED')
      );
    END IF;

    v_count := v_count + 1;
  END LOOP;

  RETURN v_count;
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_break_glass_expire_due(p_session_token text)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "RBAC", pg_temp
AS $$
DECLARE
  v_ctx record;
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_security_admin_require(p_session_token, NULL) LIMIT 1;
  RETURN portal.sp_break_glass_expire_due();
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_break_glass_overdue_list(p_session_token text)
RETURNS TABLE (
  grant_id integer,
  grantee_user_id integer,
  grantee_email text,
  justification text,
  starts_at_utc timestamptz,
  expires_at_utc timestamptz,
  status text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = portal, "RBAC", cfg, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_ctx record;
  v_period int := cfg.fn_portal_auth_int('portal_break_glass_review_period_seconds', 86400);
  v_now timestamptz := now();
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_security_admin_require(p_session_token, NULL) LIMIT 1;

  RETURN QUERY
  SELECT
    bg.grant_id,
    bg.grantee_user_id,
    u.email::text,
    bg.justification,
    bg.starts_at_utc,
    bg.expires_at_utc,
    bg.status::text
  FROM portal.break_glass_grant bg
  JOIN "RBAC"."Users" u ON u."ID" = bg.grantee_user_id
  WHERE bg.scope_id = v_ctx.active_scope_id
    AND bg.reviewed_at_utc IS NULL
    AND bg.starts_at_utc <= v_now - make_interval(secs => v_period)
  ORDER BY bg.starts_at_utc ASC;
END;
$$;

CREATE OR REPLACE FUNCTION portal.fn_semantic_core_list_break_glass_grants(
  p_user_id integer,
  p_params jsonb,
  p_limit integer
)
RETURNS SETOF portal.core_break_glass_grant_row
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = portal, "RBAC", pg_temp
AS $$
DECLARE
  v_status text := NULLIF(btrim(COALESCE(p_params->>'status', '')), '');
  v_limit integer := GREATEST(1, LEAST(COALESCE(p_limit, 100), 500));
BEGIN
  IF p_user_id IS NULL THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT
    bg.grant_id::integer,
    bg.grantee_user_id::integer,
    u.email::text,
    bg.justification::text,
    bg.starts_at_utc,
    bg.expires_at_utc,
    bg.status::text,
    bg.reviewed_at_utc
  FROM portal.break_glass_grant bg
  JOIN "RBAC"."Users" u ON u."ID" = bg.grantee_user_id
  WHERE EXISTS (
      SELECT 1
      FROM "RBAC"."UserRoleGrants" g
      WHERE g."UserID" = p_user_id
        AND COALESCE(g."Active", true)
        AND g."RevokedAtUtc" IS NULL
        AND g."ScopeID" = bg.scope_id
    )
    AND (v_status IS NULL OR bg.status::text = v_status)
  ORDER BY bg.starts_at_utc DESC, bg.grant_id DESC
  LIMIT v_limit;
END;
$$;

COMMIT;
