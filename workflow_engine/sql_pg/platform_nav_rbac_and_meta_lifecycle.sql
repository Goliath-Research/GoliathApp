/*
  Inheritable NavTree RBAC, Multi-Scope Meta Security Fixes, and
  Typed-Enum Meta Delete-Locking / Soft-Delete Lifecycle.

  Design invariants:
    - All policy/status/access/effect values stored in columns OR passed as SQL parameters
      use native PostgreSQL ENUM types in schema portal (never raw text/varchar strings).
    - Meta.Classes."DeletePolicy" inherits parent -> child using strictest-wins semantics
      ('no_delete' > 'soft_delete' > 'hard_delete'); subclasses cannot weaken it.
    - Physical DELETE on "Meta"."Objs" is blocked at the database trigger layer for
      'no_delete' classes (always) and 'soft_delete' classes (unless explicitly authorized
      inside portal.sp_session_purge_expired_objects).
    - Soft-delete, restore, and archive transitions are recorded in "Meta"."ObjValuesHistory"
      and preserve all append-only hash-chained ledger invariants.
    - NavTree permissions ("RequiredReadPermission", "RequiredWritePermission", "InheritPermissions")
      and Role2Node grants ("AccessLevel", "Effect", "Inheritable") evaluate top-down from branch
      to leaf; nearest-node wins and 'deny' beats 'allow' at the same depth.
    - Upward structural ancestors needed to connect the visible tree have access_level = 'none',
      can_read = false, can_write = false, and cannot satisfy route/operator authorization gates.
    - Both platform/% and portal/% Meta classes are editable by god_architect only across ALL
      active scopes (fixing Scope 2+ bypass); non-platform org classes carry OwnerOrganizationID.
*/

BEGIN;

-- ── 1. Native PostgreSQL ENUM types (in portal schema so goliath_portal holds USAGE) ─────

DO $enums$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'portal' AND t.typname = 'meta_delete_policy'
  ) THEN
    -- Ordered by strictness so MAX() over ancestor closure computes strictest-wins.
    CREATE TYPE portal.meta_delete_policy AS ENUM ('hard_delete', 'soft_delete', 'no_delete');
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'portal' AND t.typname = 'meta_object_status'
  ) THEN
    CREATE TYPE portal.meta_object_status AS ENUM ('active', 'deleted', 'archived');
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'portal' AND t.typname = 'nav_access_level'
  ) THEN
    -- Ordered so MAX() and >= compare privilege levels directly.
    CREATE TYPE portal.nav_access_level AS ENUM ('none', 'read', 'write');
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'portal' AND t.typname = 'access_effect'
  ) THEN
    CREATE TYPE portal.access_effect AS ENUM ('allow', 'deny');
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'goliath_portal') THEN
    GRANT USAGE ON TYPE portal.meta_delete_policy TO goliath_portal;
    GRANT USAGE ON TYPE portal.meta_object_status TO goliath_portal;
    GRANT USAGE ON TYPE portal.nav_access_level TO goliath_portal;
    GRANT USAGE ON TYPE portal.access_effect TO goliath_portal;
  END IF;
END
$enums$;

-- ── 2. Schema extensions: Meta class ownership/delete-policy, Meta.Objs status, NavTree RBAC ─

ALTER TABLE "Meta"."Classes"
  ADD COLUMN IF NOT EXISTS "DeletePolicy" portal.meta_delete_policy NULL;

ALTER TABLE "Meta"."Classes"
  ADD COLUMN IF NOT EXISTS "OwnerOrganizationID" integer NULL
    REFERENCES portal."Organizations" ("ID") ON DELETE RESTRICT;

CREATE INDEX IF NOT EXISTS "IX_Meta_Classes_OwnerOrg"
  ON "Meta"."Classes" ("OwnerOrganizationID")
  WHERE "OwnerOrganizationID" IS NOT NULL;

ALTER TABLE "Meta"."Objs"
  ADD COLUMN IF NOT EXISTS "Status" portal.meta_object_status NOT NULL DEFAULT 'active'::portal.meta_object_status;

ALTER TABLE "Meta"."Objs"
  ADD COLUMN IF NOT EXISTS "DeletedAtUtc" timestamptz NULL;

ALTER TABLE "Meta"."Objs"
  ADD COLUMN IF NOT EXISTS "DeletedByUserID" integer NULL
    REFERENCES "RBAC"."Users" ("ID") ON DELETE SET NULL;

ALTER TABLE "Meta"."Objs"
  ADD COLUMN IF NOT EXISTS "DeleteReason" text NULL;

CREATE INDEX IF NOT EXISTS "IX_Meta_Objs_Class_Status"
  ON "Meta"."Objs" ("ClassID", "Status");

ALTER TABLE portal."NavTree"
  ADD COLUMN IF NOT EXISTS "RequiredReadPermission" text NULL;

ALTER TABLE portal."NavTree"
  ADD COLUMN IF NOT EXISTS "RequiredWritePermission" text NULL;

ALTER TABLE portal."NavTree"
  ADD COLUMN IF NOT EXISTS "InheritPermissions" boolean NOT NULL DEFAULT true;

ALTER TABLE portal."Role2Node"
  ADD COLUMN IF NOT EXISTS "AccessLevel" portal.nav_access_level NOT NULL DEFAULT 'write'::portal.nav_access_level;

ALTER TABLE portal."Role2Node"
  ADD COLUMN IF NOT EXISTS "Effect" portal.access_effect NOT NULL DEFAULT 'allow'::portal.access_effect;

ALTER TABLE portal."Role2Node"
  ADD COLUMN IF NOT EXISTS "Inheritable" boolean NOT NULL DEFAULT false;

-- ── 3. Meta DeletePolicy inheritance + database-level physical DELETE guard + history ────────

CREATE OR REPLACE FUNCTION "Meta".fn_class_effective_delete_policy(p_class_id integer)
RETURNS portal.meta_delete_policy
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = "Meta", portal, pg_temp
AS $$
  SELECT COALESCE(
    MAX(anc."DeletePolicy"),
    'hard_delete'::portal.meta_delete_policy
  )
  FROM "Meta"."ClassClosure" cc
  JOIN "Meta"."Classes" anc ON anc."ID" = cc."AncestorID"
  WHERE cc."DescendantID" = p_class_id;
$$;

CREATE OR REPLACE FUNCTION "Meta".fn_trg_classes_delete_policy_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = "Meta", portal, pg_temp
AS $$
DECLARE
  v_parent_pol portal.meta_delete_policy;
BEGIN
  IF NEW."ParentID" IS NOT NULL AND NEW."DeletePolicy" IS NOT NULL THEN
    v_parent_pol := "Meta".fn_class_effective_delete_policy(NEW."ParentID");
    IF NEW."DeletePolicy" < v_parent_pol THEN
      PERFORM portal.fn_semantic_raise(
        'GS409',
        format(
          'cannot weaken inherited DeletePolicy from %s to %s on class %s',
          v_parent_pol::text,
          NEW."DeletePolicy"::text,
          COALESCE(NEW."Name", '')
        )
      );
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_meta_classes_delete_policy_guard ON "Meta"."Classes";
CREATE TRIGGER trg_meta_classes_delete_policy_guard
  BEFORE INSERT OR UPDATE OF "DeletePolicy", "ParentID"
  ON "Meta"."Classes"
  FOR EACH ROW
  EXECUTE FUNCTION "Meta".fn_trg_classes_delete_policy_guard();

CREATE OR REPLACE FUNCTION "Meta".fn_trg_objs_delete_policy_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = "Meta", portal, pg_temp
AS $$
DECLARE
  v_pol portal.meta_delete_policy;
BEGIN
  v_pol := "Meta".fn_class_effective_delete_policy(OLD."ClassID");
  IF v_pol = 'no_delete'::portal.meta_delete_policy THEN
    PERFORM portal.fn_semantic_raise(
      'GS409',
      format('class delete policy is no_delete; object %s cannot be deleted', OLD."ID")
    );
  END IF;

  IF v_pol = 'soft_delete'::portal.meta_delete_policy
     AND COALESCE(current_setting('goliath.meta_retention_purge_authorized', true), '') <> 'on' THEN
    PERFORM portal.fn_semantic_raise(
      'GS409',
      format(
        'class delete policy is soft_delete; use sp_session_meta_obj_delete or authorized retention purge for object %s',
        OLD."ID"
      )
    );
  END IF;

  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS trg_meta_objs_delete_policy_guard ON "Meta"."Objs";
CREATE TRIGGER trg_meta_objs_delete_policy_guard
  BEFORE DELETE
  ON "Meta"."Objs"
  FOR EACH ROW
  EXECUTE FUNCTION "Meta".fn_trg_objs_delete_policy_guard();

-- Extend "Meta"."ObjValuesHistory" allowed kinds without mutating existing ledger rows.
DO $history_ck_upgrade$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = '"Meta"."ObjValuesHistory"'::regclass
      AND conname = 'CK_Meta_ObjValuesHistory_Kind'
      AND pg_get_constraintdef(oid) NOT LIKE '%object.soft_delete%'
  ) THEN
    ALTER TABLE "Meta"."ObjValuesHistory" DROP CONSTRAINT "CK_Meta_ObjValuesHistory_Kind";
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = '"Meta"."ObjValuesHistory"'::regclass
      AND conname = 'CK_Meta_ObjValuesHistory_Kind'
  ) THEN
    ALTER TABLE "Meta"."ObjValuesHistory"
      ADD CONSTRAINT "CK_Meta_ObjValuesHistory_Kind" CHECK ("ChangeKind" IN (
        'object.create', 'object.delete', 'object.reclass', 'object.baseline',
        'object.soft_delete', 'object.restore', 'object.archive',
        'values.insert', 'values.update', 'values.delete', 'values.baseline',
        'link.create', 'link.update', 'link.delete', 'link.baseline',
        'object.scope', 'object.unscope', 'scope.baseline'
      ));
  END IF;
END
$history_ck_upgrade$;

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
BEGIN
  IF TG_TABLE_NAME = 'Objs' THEN
    IF TG_OP = 'INSERT' THEN
      INSERT INTO "Meta"."ObjValuesHistory" ("ChangeKind", "ObjID", "ClassID", "ActorUserID", "ActorSessionID")
      VALUES ('object.create', NEW."ID", NEW."ClassID", v_uid, v_sid);
    ELSIF TG_OP = 'DELETE' THEN
      INSERT INTO "Meta"."ObjValuesHistory" ("ChangeKind", "ObjID", "ClassID", "ActorUserID", "ActorSessionID")
      VALUES ('object.delete', OLD."ID", OLD."ClassID", v_uid, v_sid);
    ELSE
      IF NEW."ClassID" IS DISTINCT FROM OLD."ClassID" THEN
        INSERT INTO "Meta"."ObjValuesHistory" (
          "ChangeKind", "ObjID", "ClassID", "DataBefore", "DataAfter", "ActorUserID", "ActorSessionID"
        ) VALUES (
          'object.reclass', NEW."ID", NEW."ClassID",
          jsonb_build_object('ClassID', OLD."ClassID"), jsonb_build_object('ClassID', NEW."ClassID"),
          v_uid, v_sid
        );
      END IF;
      IF NEW."Status" IS DISTINCT FROM OLD."Status" THEN
        v_kind := CASE NEW."Status"
          WHEN 'deleted'::portal.meta_object_status THEN 'object.soft_delete'
          WHEN 'active'::portal.meta_object_status THEN 'object.restore'
          ELSE 'object.archive'
        END;
        INSERT INTO "Meta"."ObjValuesHistory" (
          "ChangeKind", "ObjID", "ClassID", "DataBefore", "DataAfter", "ActorUserID", "ActorSessionID"
        ) VALUES (
          v_kind,
          NEW."ID",
          NEW."ClassID",
          jsonb_build_object(
            'Status', OLD."Status"::text,
            'DeletedAtUtc', OLD."DeletedAtUtc",
            'DeletedByUserID', OLD."DeletedByUserID",
            'DeleteReason', OLD."DeleteReason"
          ),
          jsonb_build_object(
            'Status', NEW."Status"::text,
            'DeletedAtUtc', NEW."DeletedAtUtc",
            'DeletedByUserID', NEW."DeletedByUserID",
            'DeleteReason', NEW."DeleteReason"
          ),
          v_uid,
          v_sid
        );
      END IF;
    END IF;
    RETURN NULL;
  END IF;

  IF TG_TABLE_NAME = 'ObjValues' THEN
    IF TG_OP = 'UPDATE' AND NEW."Data" IS NOT DISTINCT FROM OLD."Data"
       AND NEW."ClassID" IS NOT DISTINCT FROM OLD."ClassID" THEN
      RETURN NULL;
    END IF;
    v_kind := CASE TG_OP WHEN 'INSERT' THEN 'values.insert' WHEN 'UPDATE' THEN 'values.update' ELSE 'values.delete' END;
    SELECT o."ClassID" INTO v_class
    FROM "Meta"."Objs" o
    WHERE o."ID" = CASE WHEN TG_OP = 'DELETE' THEN OLD."ObjID" ELSE NEW."ObjID" END;
    INSERT INTO "Meta"."ObjValuesHistory" (
      "ChangeKind", "ObjID", "ClassID", "LevelClassID", "DataBefore", "DataAfter", "ActorUserID", "ActorSessionID"
    ) VALUES (
      v_kind,
      CASE WHEN TG_OP = 'DELETE' THEN OLD."ObjID" ELSE NEW."ObjID" END,
      v_class,
      CASE WHEN TG_OP = 'DELETE' THEN OLD."ClassID" ELSE NEW."ClassID" END,
      CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE OLD."Data" END,
      CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE NEW."Data" END,
      v_uid, v_sid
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
    v_kind := CASE TG_OP WHEN 'INSERT' THEN 'link.create' WHEN 'UPDATE' THEN 'link.update' ELSE 'link.delete' END;
    INSERT INTO "Meta"."ObjValuesHistory" (
      "ChangeKind", "ObjID", "LinkID", "MetaLinkID", "ObjID2", "DataBefore", "DataAfter", "ActorUserID", "ActorSessionID"
    ) VALUES (
      v_kind,
      CASE WHEN TG_OP = 'DELETE' THEN OLD."ObjID1" ELSE NEW."ObjID1" END,
      CASE WHEN TG_OP = 'DELETE' THEN OLD."ID" ELSE NEW."ID" END,
      CASE WHEN TG_OP = 'DELETE' THEN OLD."MetaLinkID" ELSE NEW."MetaLinkID" END,
      CASE WHEN TG_OP = 'DELETE' THEN OLD."ObjID2" ELSE NEW."ObjID2" END,
      CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE to_jsonb(OLD) END,
      CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE to_jsonb(NEW) END,
      v_uid, v_sid
    );
    RETURN NULL;
  END IF;

  IF TG_TABLE_NAME = 'ScopedMetaObjects' THEN
    IF TG_OP = 'UPDATE' AND NEW."ScopeID" IS NOT DISTINCT FROM OLD."ScopeID" THEN
      RETURN NULL;
    END IF;
    IF TG_OP IN ('UPDATE', 'DELETE') THEN
      INSERT INTO "Meta"."ObjValuesHistory" ("ChangeKind", "ObjID", "ScopeID", "ActorUserID", "ActorSessionID")
      VALUES ('object.unscope', OLD."ObjID", OLD."ScopeID", v_uid, v_sid);
    END IF;
    IF TG_OP IN ('INSERT', 'UPDATE') THEN
      INSERT INTO "Meta"."ObjValuesHistory" ("ChangeKind", "ObjID", "ScopeID", "ActorUserID", "ActorSessionID")
      VALUES ('object.scope', NEW."ObjID", NEW."ScopeID", v_uid, v_sid);
    END IF;
    RETURN NULL;
  END IF;

  RETURN NULL;
END;
$$;

-- Baseline DeletePolicy locks on sensitive platform classes.
UPDATE "Meta"."Classes"
SET "DeletePolicy" = 'no_delete'::portal.meta_delete_policy
WHERE "Name" IN ('platform/SecurityIncident', 'platform/ElectronicSignature')
  AND ("DeletePolicy" IS NULL OR "DeletePolicy" <> 'no_delete'::portal.meta_delete_policy);

UPDATE "Meta"."Classes"
SET "DeletePolicy" = 'soft_delete'::portal.meta_delete_policy
WHERE "Name" = 'platform/RetentionPolicy'
  AND "DeletePolicy" IS NULL;

-- Update sp_session_purge_expired_objects to honor DeletePolicy and authorize soft_delete purges.
CREATE OR REPLACE FUNCTION portal.sp_session_purge_expired_objects(
  p_session_token text,
  p_policy_obj_id integer,
  p_obj_ids integer[],
  p_reason text DEFAULT NULL
)
RETURNS TABLE (
  obj_id integer,
  purged boolean,
  reason text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "Meta", "RBAC", cfg, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_ctx record;
  v_policy_doc jsonb;
  v_ret_days int;
  v_legal_hold boolean := false;
  v_applies_class text;
  v_id int;
  v_cls_id int;
  v_cls_name text;
  v_del_pol portal.meta_delete_policy;
  v_created timestamptz;
  v_last timestamptz;
  v_ref timestamptz;
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_security_admin_require(p_session_token, NULL) LIMIT 1;
  PERFORM portal.fn_session_assert_step_up(v_ctx.session_id, 300, true);

  IF p_policy_obj_id IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS400', 'policy_obj_id is required');
  END IF;

  SELECT "Meta".fn_merged_obj_document(o."ID")
  INTO v_policy_doc
  FROM "Meta"."Objs" o
  JOIN "Meta"."Classes" c ON c."ID" = o."ClassID"
  WHERE o."ID" = p_policy_obj_id AND c."Name" = 'platform/RetentionPolicy';

  IF v_policy_doc IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS404', 'retention policy not found');
  END IF;

  v_ret_days := (v_policy_doc ->> 'RetentionDays')::integer;
  v_legal_hold := COALESCE((v_policy_doc ->> 'LegalHold')::boolean, false);
  v_applies_class := NULLIF(btrim(COALESCE(v_policy_doc ->> 'AppliesToClass', '')), '');

  PERFORM set_config('goliath.actor_user_id', v_ctx.user_id::text, true);
  PERFORM set_config('goliath.actor_session_id', v_ctx.session_id::text, true);

  FOREACH v_id IN ARRAY COALESCE(p_obj_ids, ARRAY[]::integer[]) LOOP
    SELECT o."ClassID", c."Name", sm."CreatedAtUtc"
    INTO v_cls_id, v_cls_name, v_created
    FROM portal."ScopedMetaObjects" sm
    JOIN "Meta"."Objs" o ON o."ID" = sm."ObjID"
    JOIN "Meta"."Classes" c ON c."ID" = o."ClassID"
    WHERE sm."ObjID" = v_id AND sm."ScopeID" = v_ctx.active_scope_id;

    IF v_cls_name IS NULL THEN
      obj_id := v_id; purged := false; reason := 'object not found in active scope';
      RETURN NEXT; CONTINUE;
    END IF;

    IF v_applies_class IS NOT NULL AND v_cls_name <> v_applies_class THEN
      obj_id := v_id; purged := false; reason := format('policy applies to %s, not %s', v_applies_class, v_cls_name);
      RETURN NEXT; CONTINUE;
    END IF;

    IF v_legal_hold THEN
      obj_id := v_id; purged := false; reason := 'legal hold';
      RETURN NEXT; CONTINUE;
    END IF;

    IF portal.fn_signature_exists_for_target('meta.object', v_id::text) THEN
      obj_id := v_id; purged := false; reason := 'electronically signed';
      RETURN NEXT; CONTINUE;
    END IF;

    IF v_cls_name = 'platform/SecurityIncident' THEN
      obj_id := v_id; purged := false; reason := 'security incident records cannot be purged';
      RETURN NEXT; CONTINUE;
    END IF;

    v_del_pol := "Meta".fn_class_effective_delete_policy(v_cls_id);
    IF v_del_pol = 'no_delete'::portal.meta_delete_policy THEN
      obj_id := v_id; purged := false; reason := 'class delete policy is no_delete';
      RETURN NEXT; CONTINUE;
    END IF;

    IF v_ret_days IS NULL OR v_ret_days < 0 THEN
      obj_id := v_id; purged := false; reason := 'retention policy missing valid RetentionDays';
      RETURN NEXT; CONTINUE;
    END IF;

    SELECT max(h."ChangedAtUtc") INTO v_last FROM "Meta"."ObjValuesHistory" h WHERE h."ObjID" = v_id;
    v_ref := CASE COALESCE(v_policy_doc ->> 'Basis', 'age_since_last_change')
      WHEN 'age_since_creation' THEN v_created
      ELSE COALESCE(v_last, v_created)
    END;

    IF v_ret_days > 0 AND v_ref IS NOT NULL AND v_ref > now() - make_interval(days => v_ret_days) THEN
      obj_id := v_id; purged := false; reason := format('retention period of %s days has not passed', v_ret_days);
      RETURN NEXT; CONTINUE;
    END IF;

    PERFORM set_config('goliath.meta_retention_purge_authorized', 'on', true);
    BEGIN
      DELETE FROM portal."ScopedMetaObjects" WHERE "ObjID" = v_id;
      DELETE FROM "Meta"."Links" WHERE "ObjID1" = v_id OR "ObjID2" = v_id;
      DELETE FROM "Meta"."Objs" WHERE "ID" = v_id;
    EXCEPTION WHEN OTHERS THEN
      PERFORM set_config('goliath.meta_retention_purge_authorized', 'off', true);
      RAISE;
    END;
    PERFORM set_config('goliath.meta_retention_purge_authorized', 'off', true);

    PERFORM portal.fn_session_security_admin_audit(
      v_ctx.session_id,
      v_ctx.user_id,
      v_ctx.active_scope_id,
      'retention.purge_object',
      jsonb_build_object('obj_id', v_id, 'policy_obj_id', p_policy_obj_id, 'reason', p_reason)
    );

    obj_id := v_id; purged := true; reason := COALESCE(NULLIF(btrim(p_reason), ''), 'retention purge');
    RETURN NEXT;
  END LOOP;
END;
$$;

-- ── 4. Multi-Scope & Namespace Security Fixes (platform/% + portal/% + OwnerOrg + Roles) ─

CREATE OR REPLACE FUNCTION portal.fn_meta_platform_god_architect_class(p_class_name text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT (
    COALESCE(p_class_name, '') LIKE 'platform/%'
    OR COALESCE(p_class_name, '') LIKE 'portal/%'
  )
  AND NOT portal.fn_meta_platform_security_data_class(p_class_name);
$$;

-- Fix Scope 2+ bypass: mirror fn_meta_effective_class_action_explicit God Architect check here too.
CREATE OR REPLACE FUNCTION portal.fn_meta_effective_class_action(
  p_user_id integer,
  p_scope_id integer,
  p_class_id integer,
  p_action text,
  p_session_id integer DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = portal, "Meta", "RBAC", public, pg_temp
AS $$
DECLARE
  v_role_id integer;
  v_effect text;
  v_global text;
  v_any_allow boolean := false;
  v_class_name text;
  v_active_role integer;
BEGIN
  IF p_scope_id IS NULL THEN
    RETURN false;
  END IF;

  SELECT c."Name" INTO v_class_name
  FROM "Meta"."Classes" c
  WHERE c."ID" = p_class_id;

  IF portal.fn_meta_platform_god_architect_class(v_class_name)
     AND lower(btrim(COALESCE(p_action, ''))) IN ('create', 'update', 'delete') THEN
    v_active_role := CASE
      WHEN p_session_id IS NULL THEN NULL
      ELSE portal.fn_session_active_role_id(p_session_id)
    END;
    RETURN portal.fn_session_is_god_architect_role(v_active_role);
  END IF;

  v_global := portal.fn_meta_action_global_permission(p_action);

  FOR v_role_id IN
    SELECT r.role_id FROM portal.fn_meta_role_ids_in_scope(p_user_id, p_scope_id, p_session_id) r
  LOOP
    v_effect := portal.fn_meta_class_role_effect(p_scope_id, v_role_id, p_class_id, p_action);
    IF v_effect = 'deny' THEN
      CONTINUE;
    ELSIF v_effect = 'allow' THEN
      v_any_allow := true;
    ELSIF v_global IS NOT NULL
      AND p_session_id IS NOT NULL
      AND portal.fn_session_meta_permission_in_active_scope(
        p_session_id, p_user_id, v_global, p_scope_id
      ) THEN
      v_any_allow := true;
    ELSIF v_global IS NOT NULL AND p_session_id IS NULL THEN
      IF EXISTS (
        SELECT 1
        FROM "RBAC"."UserRoleGrants" g
        INNER JOIN "RBAC"."Roles" r ON r."ID" = g."RoleID"
        INNER JOIN "RBAC"."Role_Permissions" rp ON rp."RoleID" = g."RoleID"
        INNER JOIN "RBAC"."Permissions" p ON p."ID" = rp."PermissionID"
        WHERE g."UserID" = p_user_id
          AND g."Active"
          AND p."Name" = v_global
          AND (
            COALESCE(r."BypassScope", false)
            OR g."ScopeID" = p_scope_id
          )
      ) THEN
        v_any_allow := true;
      END IF;
    END IF;
  END LOOP;

  RETURN v_any_allow;
END;
$$;

-- Sync God Architect + organization_admin class ACLs across ALL active scopes (not MIN(ScopeID)).
CREATE OR REPLACE FUNCTION portal.sp_platform_god_architect_class_acl_sync()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "Meta", "RBAC", pg_temp
AS $god_acl$
DECLARE
  v_scope int;
  v_god_role int;
  v_admin_role int;
  v_class record;
  v_cls record;
BEGIN
  v_god_role := portal.fn_god_architect_role_id();
  SELECT r."ID" INTO v_admin_role FROM "RBAC"."Roles" r WHERE r."Name" = 'organization_admin' LIMIT 1;

  IF v_god_role IS NULL THEN
    RETURN;
  END IF;

  FOR v_scope IN
    SELECT s."ScopeID"
    FROM "RBAC"."Scopes" s
    WHERE COALESCE(s."Active", true)
    ORDER BY s."ScopeID"
  LOOP
    FOR v_class IN
      SELECT c."ID" AS class_id, c."Name" AS class_name
      FROM "Meta"."Classes" c
      WHERE c."Name" LIKE 'platform/%'
         OR c."Name" LIKE 'portal/%'
    LOOP
      IF portal.fn_meta_platform_security_data_class(v_class.class_name) THEN
        CONTINUE;
      END IF;

      INSERT INTO portal."MetaClassRoleAccess" ("ScopeID", "RoleID", "ClassID", "Action", "Effect")
      SELECT v_scope, v_god_role, v_class.class_id, act, 'allow'
      FROM unnest(ARRAY['create', 'update', 'delete', 'read']::text[]) AS act
      ON CONFLICT ON CONSTRAINT "UQ_MetaClassRoleAccess"
      DO UPDATE SET "Effect" = 'allow';

      IF v_admin_role IS NOT NULL THEN
        INSERT INTO portal."MetaClassRoleAccess" ("ScopeID", "RoleID", "ClassID", "Action", "Effect")
        SELECT v_scope, v_admin_role, v_class.class_id, act, 'deny'
        FROM unnest(ARRAY['create', 'update', 'delete']::text[]) AS act
        ON CONFLICT ON CONSTRAINT "UQ_MetaClassRoleAccess"
        DO UPDATE SET "Effect" = 'deny';

        INSERT INTO portal."MetaClassRoleAccess" ("ScopeID", "RoleID", "ClassID", "Action", "Effect")
        VALUES (v_scope, v_admin_role, v_class.class_id, 'read', 'allow')
        ON CONFLICT ON CONSTRAINT "UQ_MetaClassRoleAccess"
        DO NOTHING;
      END IF;
    END LOOP;

    IF v_admin_role IS NOT NULL AND to_regprocedure('portal.fn_security_meta_class_ids()') IS NOT NULL THEN
      FOR v_cls IN SELECT class_id FROM portal.fn_security_meta_class_ids()
      LOOP
        INSERT INTO portal."MetaClassRoleAccess" ("ScopeID", "RoleID", "ClassID", "Action", "Effect")
        SELECT v_scope, v_admin_role, v_cls.class_id, act, 'allow'
        FROM unnest(ARRAY['create', 'update', 'delete', 'read']::text[]) AS act
        ON CONFLICT ON CONSTRAINT "UQ_MetaClassRoleAccess"
        DO UPDATE SET "Effect" = 'allow';
      END LOOP;
    END IF;
  END LOOP;
END;
$god_acl$;

SELECT portal.sp_platform_god_architect_class_acl_sync();

-- Internal helper: resolve the organization ID for an active scope.
CREATE OR REPLACE FUNCTION portal.fn_scope_organization_id(p_scope_id integer)
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = portal, "RBAC", pg_temp
AS $$
  SELECT s."OrganizationID"
  FROM "RBAC"."Scopes" s
  WHERE s."ScopeID" = p_scope_id
  LIMIT 1;
$$;

-- Internal helper: assert caller can mutate class metadata (enforces platform/% + portal/% + OwnerOrganizationID).
CREATE OR REPLACE FUNCTION portal.fn_meta_class_assert_editable(
  p_session_id integer,
  p_user_id integer,
  p_active_scope_id integer,
  p_class_name text
)
RETURNS void
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = portal, "Meta", "RBAC", pg_temp
AS $$
DECLARE
  v_name text := btrim(COALESCE(p_class_name, ''));
  v_is_god boolean;
  v_owner_org integer;
  v_caller_org integer;
BEGIN
  v_is_god := portal.fn_session_is_god_architect(p_session_id, p_user_id, p_active_scope_id);

  IF (v_name LIKE 'platform/%' OR v_name LIKE 'portal/%') AND NOT v_is_god THEN
    PERFORM portal.fn_semantic_raise('GS403', 'God Architect role required for platform or portal Meta classes');
  END IF;

  SELECT c."OwnerOrganizationID" INTO v_owner_org
  FROM "Meta"."Classes" c
  WHERE c."Name" = v_name;

  IF v_owner_org IS NOT NULL AND NOT v_is_god THEN
    v_caller_org := portal.fn_scope_organization_id(p_active_scope_id);
    IF v_caller_org IS NULL OR v_caller_org <> v_owner_org THEN
      PERFORM portal.fn_semantic_raise('GS403', 'meta class belongs to another organization');
    END IF;
  END IF;
END;
$$;

-- Protect both platform/% and portal/% and enforce OwnerOrganizationID in fn_meta_editor_require.
CREATE OR REPLACE FUNCTION portal.fn_meta_editor_require(
  p_session_token text,
  p_node_path text,
  p_class_name text
)
RETURNS TABLE (session_id integer, user_id integer, active_scope_id integer)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = portal, "Meta", "RBAC", pg_temp
AS $$
DECLARE
  v_ctx record;
BEGIN
  SELECT * INTO v_ctx
  FROM portal.fn_session_record_editor_require(p_session_token, ARRAY[p_node_path])
  LIMIT 1;

  PERFORM portal.fn_meta_class_assert_editable(
    v_ctx.session_id, v_ctx.user_id, v_ctx.active_scope_id, p_class_name
  );

  RETURN QUERY SELECT v_ctx.session_id, v_ctx.user_id, v_ctx.active_scope_id;
END;
$$;

-- Stamp OwnerOrganizationID when non-God org authors create classes; block portal/% for non-God.
CREATE OR REPLACE FUNCTION portal.sp_session_meta_class_create(
  p_session_token text,
  p_class_name text,
  p_parent_class_name text DEFAULT NULL
)
RETURNS TABLE (class_id integer, class_name text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "Meta", wf, "RBAC", public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_ctx record;
  v_parent_id int;
  v_new_id int;
  v_name text := btrim(p_class_name);
  v_is_platform boolean := (v_name LIKE 'platform/%' OR v_name LIKE 'portal/%');
  v_is_god boolean;
  v_owner_org int;
BEGIN
  IF v_is_platform THEN
    SELECT * INTO v_ctx FROM portal.fn_session_model_author_require_god(p_session_token, '/app/meta/classes') LIMIT 1;
  ELSE
    SELECT * INTO v_ctx FROM portal.fn_session_model_author_require(p_session_token, '/app/meta/classes') LIMIT 1;
  END IF;

  IF v_name IS NULL OR v_name = '' THEN
    PERFORM portal.fn_semantic_raise('GS400', 'class_name required');
  END IF;
  IF EXISTS (SELECT 1 FROM "Meta"."Classes" c WHERE c."Name" = v_name) THEN
    PERFORM portal.fn_semantic_raise('GS409', 'meta class already exists');
  END IF;

  v_parent_id := NULL;
  IF p_parent_class_name IS NOT NULL AND btrim(p_parent_class_name) <> '' THEN
    SELECT c."ID" INTO v_parent_id
    FROM "Meta"."Classes" c
    WHERE c."Name" = btrim(p_parent_class_name);
    IF v_parent_id IS NULL THEN
      PERFORM portal.fn_semantic_raise('GS404', 'parent meta class not found');
    END IF;
  END IF;

  v_is_god := portal.fn_session_is_god_architect(v_ctx.session_id, v_ctx.user_id, v_ctx.active_scope_id);
  v_owner_org := CASE
    WHEN v_is_god OR v_is_platform THEN NULL
    ELSE portal.fn_scope_organization_id(v_ctx.active_scope_id)
  END;

  INSERT INTO "Meta"."Classes" ("Name", "ParentID", "OwnerOrganizationID")
  VALUES (v_name, v_parent_id, v_owner_org)
  RETURNING "ID" INTO v_new_id;

  PERFORM "Meta".sp_refresh_class_hierarchy(v_new_id);
  PERFORM "Meta".sp_meta_publish_class_type(v_new_id, false);
  PERFORM "Meta".sp_class_regenerate_views(v_new_id);

  IF v_is_platform THEN
    PERFORM portal.fn_session_god_architect_audit(
      v_ctx.session_id, v_ctx.user_id, 'platform.class.create',
      jsonb_build_object('class_name', v_name, 'parent', p_parent_class_name)
    );
  ELSE
    PERFORM portal.fn_session_model_author_audit(
      v_ctx.session_id, v_ctx.user_id, v_ctx.active_scope_id,
      'meta.class.create',
      jsonb_build_object('class_name', v_name, 'parent', p_parent_class_name, 'owner_org_id', v_owner_org)
    );
  END IF;

  RETURN QUERY SELECT v_new_id, v_name::text;
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_meta_field_upsert(
  p_session_token text,
  p_class_name text,
  p_field_name text,
  p_type_name text,
  p_type_version text DEFAULT '1.0',
  p_required boolean DEFAULT false
)
RETURNS TABLE (field_id integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "Meta", wf, "RBAC", public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_ctx record;
  v_class_id int;
  v_type_id bigint;
  v_field_id int;
  v_class text := btrim(p_class_name);
BEGIN
  IF portal.fn_meta_platform_god_architect_class(v_class)
     OR v_class LIKE 'platform/%'
     OR v_class LIKE 'portal/%' THEN
    SELECT * INTO v_ctx FROM portal.fn_session_model_author_require_god(p_session_token, '/app/meta/classes') LIMIT 1;
  ELSE
    SELECT * INTO v_ctx FROM portal.fn_session_model_author_require(p_session_token, '/app/meta/classes') LIMIT 1;
  END IF;

  PERFORM portal.fn_meta_class_assert_editable(
    v_ctx.session_id, v_ctx.user_id, v_ctx.active_scope_id, v_class
  );

  SELECT c."ID" INTO v_class_id FROM "Meta"."Classes" c WHERE c."Name" = v_class;
  IF v_class_id IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS404', 'meta class not found');
  END IF;

  SELECT t.id INTO v_type_id
  FROM wf.data_type t
  WHERE t.name = btrim(p_type_name) AND t.version = COALESCE(NULLIF(btrim(p_type_version), ''), '1.0')
  ORDER BY t.id DESC
  LIMIT 1;
  IF v_type_id IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS404', 'wf.data_type not found');
  END IF;

  INSERT INTO "Meta"."Fields" ("ClassID", "Name", "TypeID", "Required")
  VALUES (v_class_id, btrim(p_field_name), v_type_id, COALESCE(p_required, false))
  ON CONFLICT ON CONSTRAINT "UQ_Meta_Fields_Class_Name"
  DO UPDATE SET "TypeID" = EXCLUDED."TypeID", "Required" = EXCLUDED."Required"
  RETURNING "ID" INTO v_field_id;

  PERFORM "Meta".sp_meta_publish_class_type(v_class_id, false);
  PERFORM "Meta".sp_class_regenerate_views(v_class_id);

  IF v_class LIKE 'platform/%' OR v_class LIKE 'portal/%' THEN
    PERFORM portal.fn_session_god_architect_audit(
      v_ctx.session_id, v_ctx.user_id, 'platform.field.upsert',
      jsonb_build_object('class_name', v_class, 'field_name', p_field_name)
    );
  ELSE
    PERFORM portal.fn_session_model_author_audit(
      v_ctx.session_id, v_ctx.user_id, v_ctx.active_scope_id,
      'meta.field.upsert',
      jsonb_build_object('class_name', v_class, 'field_name', p_field_name)
    );
  END IF;

  RETURN QUERY SELECT v_field_id;
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_meta_field_retire(
  p_session_token text,
  p_class_name text,
  p_field_name text
)
RETURNS TABLE (ok boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "Meta", wf, "RBAC", public, pg_temp
AS $$
DECLARE
  v_ctx record;
  v_class_id int;
  v_class text := btrim(COALESCE(p_class_name, ''));
BEGIN
  IF v_class LIKE 'platform/%' OR v_class LIKE 'portal/%' THEN
    SELECT * INTO v_ctx FROM portal.fn_session_model_author_require_god(p_session_token, '/app/meta/classes') LIMIT 1;
  ELSE
    SELECT * INTO v_ctx FROM portal.fn_session_model_author_require(p_session_token, '/app/meta/classes') LIMIT 1;
  END IF;

  PERFORM portal.fn_meta_class_assert_editable(
    v_ctx.session_id, v_ctx.user_id, v_ctx.active_scope_id, v_class
  );

  SELECT c."ID" INTO v_class_id FROM "Meta"."Classes" c WHERE c."Name" = v_class;
  IF v_class_id IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS404', 'meta class not found');
  END IF;

  DELETE FROM "Meta"."Fields" f
  WHERE f."ClassID" = v_class_id AND f."Name" = btrim(p_field_name);

  PERFORM "Meta".sp_meta_publish_class_type(v_class_id, false);
  PERFORM "Meta".sp_class_regenerate_views(v_class_id);
  PERFORM portal.fn_session_model_author_audit(
    v_ctx.session_id,
    v_ctx.user_id,
    v_ctx.active_scope_id,
    'meta.field.retire',
    jsonb_build_object('class_name', p_class_name, 'field_name', p_field_name)
  );
  RETURN QUERY SELECT true;
END;
$$;

-- Scope meta_editor class/field/link readers to shared (OwnerOrganizationID IS NULL) + active org classes.
CREATE OR REPLACE FUNCTION portal.sp_session_meta_editor_list_classes(p_session_token text)
RETURNS TABLE (
  class_id integer, class_name text, parent_class_name text, is_abstract boolean, depth integer,
  field_count integer, method_count integer, link_count integer, subclass_count integer,
  object_count integer, is_platform boolean
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = portal, "Meta", "RBAC", pg_temp
AS $$
DECLARE
  v_ctx record;
  v_is_god boolean;
  v_org_id integer;
BEGIN
  PERFORM portal.fn_session_require_any_nav(p_session_token, ARRAY['/app/meta/classes']);
  SELECT r.session_id, r.user_id, r.active_scope_id INTO v_ctx
  FROM portal.fn_session_resolve(p_session_token) r LIMIT 1;
  v_is_god := portal.fn_session_is_god_architect(v_ctx.session_id, v_ctx.user_id, v_ctx.active_scope_id);
  v_org_id := portal.fn_scope_organization_id(v_ctx.active_scope_id);

  RETURN QUERY
  SELECT c."ID", c."Name"::text, p."Name"::text, c."IsAbstract", c."Depth",
         (SELECT count(*)::int FROM "Meta"."Fields" f WHERE f."ClassID" = c."ID"),
         (SELECT count(*)::int FROM "Meta"."Methods" m WHERE m."ClassID" = c."ID"),
         (SELECT count(*)::int FROM "Meta"."MetaLinks" l WHERE l."ClassID" = c."ID" OR l."TargetClassID" = c."ID"),
         (SELECT count(*)::int FROM "Meta"."Classes" s WHERE s."ParentID" = c."ID"),
         (SELECT count(*)::int FROM "Meta"."Objs" o WHERE o."ClassID" = c."ID" AND o."Status" = 'active'::portal.meta_object_status),
         (c."Name" LIKE 'platform/%' OR c."Name" LIKE 'portal/%')
  FROM "Meta"."Classes" c
  LEFT JOIN "Meta"."Classes" p ON p."ID" = c."ParentID"
  WHERE v_is_god
     OR c."OwnerOrganizationID" IS NULL
     OR c."OwnerOrganizationID" = v_org_id
  ORDER BY c."Name";
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_meta_editor_get_class(p_session_token text, p_class_name text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = portal, "Meta", "RBAC", pg_temp
AS $$
DECLARE
  v jsonb;
  v_ctx record;
  v_is_god boolean;
  v_org_id integer;
BEGIN
  PERFORM portal.fn_session_require_any_nav(p_session_token, ARRAY['/app/meta/classes']);
  SELECT r.session_id, r.user_id, r.active_scope_id INTO v_ctx
  FROM portal.fn_session_resolve(p_session_token) r LIMIT 1;
  v_is_god := portal.fn_session_is_god_architect(v_ctx.session_id, v_ctx.user_id, v_ctx.active_scope_id);
  v_org_id := portal.fn_scope_organization_id(v_ctx.active_scope_id);

  SELECT jsonb_strip_nulls(jsonb_build_object(
    'class_name', c."Name",
    'parent_class_name', p."Name",
    'is_abstract', c."IsAbstract",
    'delete_policy', "Meta".fn_class_effective_delete_policy(c."ID")::text,
    'own_delete_policy', c."DeletePolicy"::text
  ))
  INTO v
  FROM "Meta"."Classes" c
  LEFT JOIN "Meta"."Classes" p ON p."ID" = c."ParentID"
  WHERE c."Name" = p_class_name
    AND (v_is_god OR c."OwnerOrganizationID" IS NULL OR c."OwnerOrganizationID" = v_org_id);
  IF v IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS404', 'meta class not found');
  END IF;
  RETURN v;
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_meta_editor_list_fields(p_session_token text)
RETURNS TABLE (
  field_id integer, class_name text, field_name text, type_id bigint, type_name text,
  required boolean, description text, value_count integer, is_platform boolean
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = portal, "Meta", wf, "RBAC", pg_temp
AS $$
DECLARE
  v_ctx record;
  v_is_god boolean;
  v_org_id integer;
BEGIN
  PERFORM portal.fn_session_require_any_nav(p_session_token, ARRAY['/app/meta/fields']);
  SELECT r.session_id, r.user_id, r.active_scope_id INTO v_ctx
  FROM portal.fn_session_resolve(p_session_token) r LIMIT 1;
  v_is_god := portal.fn_session_is_god_architect(v_ctx.session_id, v_ctx.user_id, v_ctx.active_scope_id);
  v_org_id := portal.fn_scope_organization_id(v_ctx.active_scope_id);

  RETURN QUERY
  SELECT f."ID", c."Name"::text, f."Name", f."TypeID", t.name || '@' || t.version, f."Required", f."Description",
         (SELECT count(*)::int FROM "Meta"."ObjValues" ov WHERE ov."ClassID" = c."ID" AND ov."Data" ? f."Name"),
         (c."Name" LIKE 'platform/%' OR c."Name" LIKE 'portal/%')
  FROM "Meta"."Fields" f
  JOIN "Meta"."Classes" c ON c."ID" = f."ClassID"
  JOIN wf.data_type t ON t.id = f."TypeID"
  WHERE v_is_god OR c."OwnerOrganizationID" IS NULL OR c."OwnerOrganizationID" = v_org_id
  ORDER BY c."Name", f."Name";
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_meta_editor_list_links(p_session_token text)
RETURNS TABLE (
  link_id integer, class_name text, link_name text, target_class_name text, min_card integer,
  max_card integer, is_hierarchical boolean, inverse_name text, instance_count integer, is_platform boolean
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = portal, "Meta", "RBAC", pg_temp
AS $$
DECLARE
  v_ctx record;
  v_is_god boolean;
  v_org_id integer;
BEGIN
  PERFORM portal.fn_session_require_any_nav(p_session_token, ARRAY['/app/meta/relations']);
  SELECT r.session_id, r.user_id, r.active_scope_id INTO v_ctx
  FROM portal.fn_session_resolve(p_session_token) r LIMIT 1;
  v_is_god := portal.fn_session_is_god_architect(v_ctx.session_id, v_ctx.user_id, v_ctx.active_scope_id);
  v_org_id := portal.fn_scope_organization_id(v_ctx.active_scope_id);

  RETURN QUERY
  SELECT l."ID", c."Name"::text, l."Name", t."Name"::text, l."MinCard", l."MaxCard", l."IsHierarchical",
         i."Name",
         (SELECT count(*)::int FROM "Meta"."Links" x WHERE x."MetaLinkID" = l."ID")
           + (SELECT count(*)::int FROM "Meta"."TreeNodes" n WHERE n."MetaLinkID" = l."ID"),
         (c."Name" LIKE 'platform/%' OR c."Name" LIKE 'portal/%')
  FROM "Meta"."MetaLinks" l
  JOIN "Meta"."Classes" c ON c."ID" = l."ClassID"
  JOIN "Meta"."Classes" t ON t."ID" = l."TargetClassID"
  LEFT JOIN "Meta"."MetaLinks" i ON i."ID" = l."InverseID"
  WHERE (v_is_god OR c."OwnerOrganizationID" IS NULL OR c."OwnerOrganizationID" = v_org_id)
    AND (v_is_god OR t."OwnerOrganizationID" IS NULL OR t."OwnerOrganizationID" = v_org_id)
  ORDER BY c."Name", l."Name";
END;
$$;

-- Scope sp_session_list_roles and harden sp_session_grant_user_role_admin against cross-org role use.
CREATE OR REPLACE FUNCTION portal.sp_session_list_roles(p_session_token text)
RETURNS TABLE (
  role_id int,
  name text,
  bypass_scope boolean
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = portal, "RBAC", pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_ctx record;
  v_is_god boolean;
  v_org_id integer;
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM portal.sp_session_operator_nav_tree(p_session_token) nt
    WHERE nt.node_path IN ('/app/admin/roles', '/app/admin/navigation')
      AND nt.can_read = true
  ) THEN
    PERFORM portal.fn_semantic_raise('GS403', 'operator nav entitlement denied');
  END IF;

  SELECT r.session_id, r.user_id, r.active_scope_id INTO v_ctx
  FROM portal.fn_session_resolve(p_session_token) r LIMIT 1;
  v_is_god := portal.fn_session_is_god_architect(v_ctx.session_id, v_ctx.user_id, v_ctx.active_scope_id);
  v_org_id := portal.fn_scope_organization_id(v_ctx.active_scope_id);

  RETURN QUERY
  SELECT lr.role_id, lr.name, lr.bypass_scope
  FROM portal.sp_list_roles() lr
  LEFT JOIN portal.role_organization ro ON ro.role_id = lr.role_id
  WHERE v_is_god
     OR ro.organization_id IS NULL
     OR ro.organization_id = v_org_id
  ORDER BY lr.name;
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_grant_user_role_admin(
  p_session_token text,
  p_target_user_id integer,
  p_role_id integer
)
RETURNS TABLE (inserted boolean, grant_id bigint)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "RBAC", public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_ctx record;
  v_is_god boolean;
  v_role_org integer;
  v_caller_org integer;
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_security_admin_require(p_session_token, '/app/admin/users') LIMIT 1;

  v_is_god := portal.fn_session_is_god_architect(v_ctx.session_id, v_ctx.user_id, v_ctx.active_scope_id);
  IF NOT v_is_god THEN
    IF portal.fn_session_is_god_architect_role(p_role_id) THEN
      PERFORM portal.fn_semantic_raise('GS403', 'only God Architect can grant god_architect');
    END IF;
    SELECT ro.organization_id INTO v_role_org
    FROM portal.role_organization ro
    WHERE ro.role_id = p_role_id;
    IF v_role_org IS NOT NULL THEN
      v_caller_org := portal.fn_scope_organization_id(v_ctx.active_scope_id);
      IF v_caller_org IS NULL OR v_caller_org <> v_role_org THEN
        PERFORM portal.fn_semantic_raise('GS403', 'role belongs to another organization');
      END IF;
    END IF;
  END IF;

  RETURN QUERY
  SELECT g.inserted, g.grant_id
  FROM portal.sp_grant_user_role(p_target_user_id, p_role_id, 'SCOPED', v_ctx.active_scope_id, NULL) g;

  PERFORM portal.fn_session_security_admin_audit(
    v_ctx.session_id, v_ctx.user_id, v_ctx.active_scope_id, 'user.grant_role',
    jsonb_build_object('target_user_id', p_target_user_id, 'role_id', p_role_id)
  );
END;
$$;

-- Sync MetaClassRoleAccess and God Architect /app branch nav when creating a new organization.
CREATE OR REPLACE FUNCTION portal.sp_organization_create(
  p_name text,
  OUT organization_id integer,
  OUT scope_id integer
)
LANGUAGE plpgsql
AS $$
DECLARE
  v_god_role int;
  v_app_node int;
BEGIN
  IF p_name IS NULL OR btrim(p_name) = '' THEN
    RAISE EXCEPTION 'name is required';
  END IF;

  INSERT INTO portal."Organizations" ("Name", "Active", "CreatedAtUtc")
  VALUES (btrim(p_name), true, now())
  RETURNING "ID" INTO organization_id;

  INSERT INTO "RBAC"."Scopes" (
    "ScopeType", "Name", "OrganizationID", "OwnerUserID", "Active", "CreatedAtUtc"
  )
  VALUES (
    'organization',
    btrim(p_name),
    organization_id,
    NULL,
    true,
    now()
  )
  RETURNING "ScopeID" INTO scope_id;

  PERFORM portal.sp_ensure_org_scope_default_contract(organization_id, scope_id);
  PERFORM portal.sp_platform_god_architect_class_acl_sync();

  v_god_role := portal.fn_god_architect_role_id();
  SELECT n."ID" INTO v_app_node
  FROM portal."NavTree" n
  WHERE n."NodePath" = '/app'
  LIMIT 1;
  IF v_god_role IS NOT NULL AND v_app_node IS NOT NULL THEN
    INSERT INTO portal."Role2Node" ("RoleId", "NodeId", "ScopeId", "AccessLevel", "Effect", "Inheritable")
    VALUES (
      v_god_role,
      v_app_node,
      scope_id,
      'write'::portal.nav_access_level,
      'allow'::portal.access_effect,
      true
    )
    ON CONFLICT ("ScopeId", "RoleId", "NodeId")
    DO UPDATE SET
      "AccessLevel" = 'write'::portal.nav_access_level,
      "Effect" = 'allow'::portal.access_effect,
      "Inheritable" = true;
  END IF;
END;
$$;

-- ── 5. Inheritable NavTree RBAC + Operator Nav Tree Evaluation (Typed Enums) ─────────────

-- Schema/seed helper: attach read/write RBAC permissions & inheritance behavior to a NavTree node.
CREATE OR REPLACE FUNCTION portal.sp_nav_set_node_permissions(
  p_node_path text,
  p_required_read_permission text,
  p_required_write_permission text DEFAULT NULL,
  p_inherit_permissions boolean DEFAULT true
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, pg_temp
AS $$
DECLARE
  v_node_id integer;
BEGIN
  IF p_node_path IS NULL OR btrim(p_node_path) = '' THEN
    PERFORM portal.fn_semantic_raise('GS400', 'node_path is required');
  END IF;

  UPDATE portal."NavTree" n
  SET "RequiredReadPermission" = NULLIF(btrim(COALESCE(p_required_read_permission, '')), ''),
      "RequiredWritePermission" = NULLIF(btrim(COALESCE(p_required_write_permission, '')), ''),
      "InheritPermissions" = COALESCE(p_inherit_permissions, true)
  WHERE n."NodePath" = btrim(p_node_path)
  RETURNING n."ID" INTO v_node_id;

  IF v_node_id IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS404', format('nav node %s not found', p_node_path));
  END IF;

  RETURN v_node_id;
END;
$$;

-- Schema/seed helper: upsert typed-enum Role2Node rule (inheritable branch or leaf allow/deny/read/write).
CREATE OR REPLACE FUNCTION portal.sp_set_role_nav_access(
  p_role_id integer,
  p_node_id integer,
  p_scope_id integer,
  p_access_level portal.nav_access_level DEFAULT 'read'::portal.nav_access_level,
  p_effect portal.access_effect DEFAULT 'allow'::portal.access_effect,
  p_inheritable boolean DEFAULT true
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "RBAC", pg_temp
AS $$
BEGIN
  IF p_role_id IS NULL OR p_node_id IS NULL OR p_scope_id IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS400', 'role_id, node_id, and scope_id are required');
  END IF;

  INSERT INTO portal."Role2Node" (
    "RoleId", "NodeId", "ScopeId", "AccessLevel", "Effect", "Inheritable"
  )
  VALUES (
    p_role_id,
    p_node_id,
    p_scope_id,
    COALESCE(p_access_level, 'read'::portal.nav_access_level),
    COALESCE(p_effect, 'allow'::portal.access_effect),
    COALESCE(p_inheritable, true)
  )
  ON CONFLICT ("ScopeId", "RoleId", "NodeId")
  DO UPDATE SET
    "AccessLevel" = EXCLUDED."AccessLevel",
    "Effect" = EXCLUDED."Effect",
    "Inheritable" = EXCLUDED."Inheritable";
END;
$$;

DROP FUNCTION IF EXISTS portal.sp_session_operator_nav_tree(text);

CREATE OR REPLACE FUNCTION portal.sp_session_operator_nav_tree(p_session_token text)
RETURNS TABLE (
  node_id integer,
  parent_id integer,
  caption text,
  seq smallint,
  presentation_kind text,
  node_path text,
  nav_info_name text,
  access_level portal.nav_access_level,
  can_read boolean,
  can_write boolean
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = portal, "Meta", "RBAC", cfg, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_sess record;
  v_role_id integer;
  v_is_god boolean := false;
BEGIN
  SELECT *
  INTO v_sess
  FROM portal.fn_session_resolve(p_session_token)
  LIMIT 1;

  IF v_sess.session_id IS NULL OR COALESCE(v_sess.revoked, false) THEN
    PERFORM portal.fn_semantic_raise('GS401', 'session denied');
  END IF;

  IF v_sess.active_scope_id IS NULL THEN
    RETURN;
  END IF;

  v_role_id := portal.fn_session_active_role_id(v_sess.session_id);
  IF v_role_id IS NULL THEN
    RETURN;
  END IF;

  IF NOT portal.fn_session_role_grant_valid(v_sess.user_id, v_sess.active_scope_id, v_role_id) THEN
    RETURN;
  END IF;

  v_is_god := portal.fn_session_is_god_architect(
    v_sess.session_id, v_sess.user_id, v_sess.active_scope_id
  );

  IF v_is_god THEN
    RETURN QUERY
    SELECT
      n."ID"::integer AS node_id,
      n."ParentID"::integer AS parent_id,
      n."Caption"::text AS caption,
      n."Seq"::smallint AS seq,
      COALESCE(NULLIF(btrim(ni."FrameKey"), ''), 'view')::text AS presentation_kind,
      n."NodePath"::text AS node_path,
      ni."Name"::text AS nav_info_name,
      'write'::portal.nav_access_level AS access_level,
      true AS can_read,
      true AS can_write
    FROM portal."NavTree" n
    LEFT JOIN portal."NodeInfos" ni ON ni."Id" = n."InfoID"
    ORDER BY n."SortPath" NULLS LAST, n."Seq", n."Caption", n."ID";
    RETURN;
  END IF;

  RETURN QUERY
  WITH RECURSIVE
  -- Effective ancestor lineage per node following ParentID while InheritPermissions = true.
  perm_lineage AS (
    SELECT
      n."ID"::integer AS node_id,
      n."ID"::integer AS ancestor_id,
      0 AS depth,
      COALESCE(n."InheritPermissions", true) AS step_up,
      ARRAY[n."ID"]::integer[] AS visited
    FROM portal."NavTree" n
    UNION ALL
    SELECT
      pl.node_id,
      p."ID"::integer AS ancestor_id,
      pl.depth + 1,
      COALESCE(p."InheritPermissions", true) AS step_up,
      pl.visited || p."ID"
    FROM perm_lineage pl
    JOIN portal."NavTree" cur ON cur."ID" = pl.ancestor_id
    JOIN portal."NavTree" p ON p."ID" = cur."ParentID"
    WHERE pl.step_up = true
      AND NOT (p."ID" = ANY(pl.visited))
  ),
  eff_node_perms AS (
    SELECT
      n."ID"::integer AS node_id,
      (
        SELECT anc."RequiredReadPermission"
        FROM perm_lineage pl
        JOIN portal."NavTree" anc ON anc."ID" = pl.ancestor_id
        WHERE pl.node_id = n."ID"
          AND anc."RequiredReadPermission" IS NOT NULL
        ORDER BY pl.depth ASC
        LIMIT 1
      ) AS req_read_perm,
      (
        SELECT anc."RequiredWritePermission"
        FROM perm_lineage pl
        JOIN portal."NavTree" anc ON anc."ID" = pl.ancestor_id
        WHERE pl.node_id = n."ID"
          AND anc."RequiredWritePermission" IS NOT NULL
        ORDER BY pl.depth ASC
        LIMIT 1
      ) AS req_write_perm
    FROM portal."NavTree" n
  ),
  role_rules AS (
    SELECT
      pl.node_id,
      pl.depth,
      rn."AccessLevel",
      rn."Effect"
    FROM perm_lineage pl
    JOIN portal."Role2Node" rn
      ON rn."NodeId" = pl.ancestor_id
     AND rn."RoleId" = v_role_id
     AND rn."ScopeId" = v_sess.active_scope_id
    WHERE pl.depth = 0 OR COALESCE(rn."Inheritable", false) = true
  ),
  nearest_depth_per_node AS (
    SELECT rr.node_id, MIN(rr.depth) AS min_depth
    FROM role_rules rr
    GROUP BY rr.node_id
  ),
  resolved_role_access AS (
    SELECT
      nd.node_id,
      CASE
        WHEN bool_or(rr."Effect" = 'deny'::portal.access_effect) THEN 'none'::portal.nav_access_level
        ELSE COALESCE(
          MAX(rr."AccessLevel") FILTER (WHERE rr."Effect" = 'allow'::portal.access_effect),
          'none'::portal.nav_access_level
        )
      END AS raw_level
    FROM nearest_depth_per_node nd
    JOIN role_rules rr
      ON rr.node_id = nd.node_id
     AND rr.depth = nd.min_depth
    GROUP BY nd.node_id
  ),
  gated_access AS (
    SELECT
      rra.node_id,
      CASE
        WHEN rra.raw_level = 'none'::portal.nav_access_level THEN 'none'::portal.nav_access_level
        WHEN enp.req_read_perm IS NOT NULL
         AND NOT portal.fn_session_has_permission(
           v_sess.session_id, v_sess.user_id, v_sess.active_scope_id, enp.req_read_perm
         ) THEN 'none'::portal.nav_access_level
        WHEN rra.raw_level = 'write'::portal.nav_access_level
         AND enp.req_write_perm IS NOT NULL
         AND NOT portal.fn_session_has_permission(
           v_sess.session_id, v_sess.user_id, v_sess.active_scope_id, enp.req_write_perm
         ) THEN 'read'::portal.nav_access_level
        ELSE rra.raw_level
      END AS eff_level
    FROM resolved_role_access rra
    JOIN eff_node_perms enp ON enp.node_id = rra.node_id
  ),
  accessible_nodes AS (
    SELECT ga.node_id, ga.eff_level
    FROM gated_access ga
    WHERE ga.eff_level >= 'read'::portal.nav_access_level
  ),
  upward_structural AS (
    SELECT
      n."ParentID"::integer AS node_id,
      ARRAY[n."ID"]::integer[] AS visited
    FROM portal."NavTree" n
    JOIN accessible_nodes an ON an.node_id = n."ID"
    WHERE n."ParentID" IS NOT NULL
    UNION ALL
    SELECT
      p."ParentID"::integer AS node_id,
      us.visited || p."ID"
    FROM upward_structural us
    JOIN portal."NavTree" p ON p."ID" = us.node_id
    WHERE p."ParentID" IS NOT NULL
      AND NOT (p."ID" = ANY(us.visited))
  ),
  visible_nodes AS (
    SELECT n."ID"::integer AS node_id
    FROM accessible_nodes an
    JOIN portal."NavTree" n ON n."ID" = an.node_id
    UNION
    SELECT DISTINCT us.node_id
    FROM upward_structural us
    UNION
    SELECT DISTINCT n."ID"::integer AS node_id
    FROM portal."NavTree" n
    JOIN accessible_nodes an ON true
    JOIN portal."NavTree" child ON child."ID" = an.node_id
    WHERE n."NodePath" IS NOT NULL
      AND child."NodePath" IS NOT NULL
      AND child."NodePath" LIKE n."NodePath" || '/%'
  )
  SELECT
    n."ID"::integer AS node_id,
    n."ParentID"::integer AS parent_id,
    n."Caption"::text AS caption,
    n."Seq"::smallint AS seq,
    COALESCE(NULLIF(btrim(ni."FrameKey"), ''), 'view')::text AS presentation_kind,
    n."NodePath"::text AS node_path,
    ni."Name"::text AS nav_info_name,
    COALESCE(an.eff_level, 'none'::portal.nav_access_level) AS access_level,
    COALESCE(an.eff_level >= 'read'::portal.nav_access_level, false) AS can_read,
    COALESCE(an.eff_level >= 'write'::portal.nav_access_level, false) AS can_write
  FROM visible_nodes vn
  JOIN portal."NavTree" n ON n."ID" = vn.node_id
  LEFT JOIN accessible_nodes an ON an.node_id = n."ID"
  LEFT JOIN portal."NodeInfos" ni ON ni."Id" = n."InfoID"
  ORDER BY n."SortPath" NULLS LAST, n."Seq", n."Caption", n."ID";
END;
$$;

-- Structural ancestors returned for UI parent links have can_read = false and MUST NOT pass route checks.
CREATE OR REPLACE FUNCTION portal.fn_session_operator_require(
  p_session_token text,
  p_node_path text DEFAULT NULL
)
RETURNS TABLE (
  session_id integer,
  user_id integer,
  active_scope_id integer
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = portal, "RBAC", pg_temp
AS $$
DECLARE
  v_sess record;
BEGIN
  SELECT *
  INTO v_sess
  FROM portal.fn_session_resolve(p_session_token)
  LIMIT 1;

  IF v_sess.session_id IS NULL OR COALESCE(v_sess.revoked, false) THEN
    PERFORM portal.fn_semantic_raise('GS401', 'session denied');
  END IF;

  IF v_sess.active_scope_id IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS403', 'session active scope required');
  END IF;

  IF NOT portal.fn_session_has_active_role_selected(v_sess.session_id) THEN
    PERFORM portal.fn_semantic_raise('GS403', 'portal active role required');
  END IF;

  IF p_node_path IS NOT NULL AND btrim(p_node_path) <> '' THEN
    IF NOT EXISTS (
      SELECT 1
      FROM portal.sp_session_operator_nav_tree(p_session_token) nt
      WHERE nt.node_path = p_node_path
        AND nt.can_read = true
    ) THEN
      PERFORM portal.fn_semantic_raise('GS403', 'operator navigation denied');
    END IF;
  END IF;

  RETURN QUERY
  SELECT v_sess.session_id, v_sess.user_id, v_sess.active_scope_id;
END;
$$;

CREATE OR REPLACE FUNCTION portal.fn_session_require_any_nav(
  p_session_token text,
  p_node_paths text[]
)
RETURNS void
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = portal, pg_temp
AS $$
BEGIN
  PERFORM portal.fn_session_operator_require(p_session_token, NULL);
  IF NOT EXISTS (
    SELECT 1
    FROM portal.sp_session_operator_nav_tree(p_session_token) nt
    WHERE nt.node_path = ANY (p_node_paths)
      AND nt.can_read = true
  ) THEN
    PERFORM portal.fn_semantic_raise('GS403', 'operator nav entitlement denied');
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION portal.fn_session_require_nav_write(
  p_session_token text,
  p_node_paths text[]
)
RETURNS TABLE (
  session_id integer,
  user_id integer,
  active_scope_id integer
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = portal, pg_temp
AS $$
DECLARE
  v_sess record;
BEGIN
  SELECT * INTO v_sess FROM portal.fn_session_operator_require(p_session_token, NULL) LIMIT 1;
  IF NOT EXISTS (
    SELECT 1
    FROM portal.sp_session_operator_nav_tree(p_session_token) nt
    WHERE nt.node_path = ANY (p_node_paths)
      AND nt.can_write = true
  ) THEN
    PERFORM portal.fn_semantic_raise('GS403', 'operator nav write entitlement denied');
  END IF;
  RETURN QUERY SELECT v_sess.session_id, v_sess.user_id, v_sess.active_scope_id;
END;
$$;

-- Session-bound typed-enum nav delegation with security.admin, org-role check, and anti-escalation.
CREATE OR REPLACE FUNCTION portal.sp_session_set_role_nav_access(
  p_session_token text,
  p_role_id integer,
  p_node_id integer,
  p_access_level portal.nav_access_level,
  p_effect portal.access_effect DEFAULT 'allow'::portal.access_effect,
  p_inheritable boolean DEFAULT true
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "Meta", wf, "RBAC", public, pg_temp
AS $$
DECLARE
  v_ctx record;
  v_is_god boolean;
  v_caller_level portal.nav_access_level;
BEGIN
  SELECT * INTO v_ctx
  FROM portal.fn_session_security_admin_require(p_session_token, '/app/admin/navigation')
  LIMIT 1;

  IF NOT EXISTS (SELECT 1 FROM portal."NavTree" n WHERE n."ID" = p_node_id) THEN
    PERFORM portal.fn_semantic_raise('GS404', format('nav node %s not found', p_node_id));
  END IF;

  PERFORM portal.fn_session_role_permission_assert_editable(
    v_ctx.session_id, v_ctx.user_id, v_ctx.active_scope_id, p_role_id, NULL
  );

  v_is_god := portal.fn_session_is_god_architect(
    v_ctx.session_id, v_ctx.user_id, v_ctx.active_scope_id
  );

  IF NOT v_is_god AND COALESCE(p_effect, 'allow'::portal.access_effect) = 'allow'::portal.access_effect THEN
    SELECT COALESCE(nt.access_level, 'none'::portal.nav_access_level)
    INTO v_caller_level
    FROM portal.sp_session_operator_nav_tree(p_session_token) nt
    WHERE nt.node_id = p_node_id;

    IF v_caller_level IS NULL OR v_caller_level < COALESCE(p_access_level, 'read'::portal.nav_access_level) THEN
      PERFORM portal.fn_semantic_raise(
        'GS403',
        format(
          'cannot grant nav access_level %s exceeding your own access (%s)',
          p_access_level::text,
          COALESCE(v_caller_level::text, 'none')
        )
      );
    END IF;
  END IF;

  PERFORM portal.sp_set_role_nav_access(
    p_role_id,
    p_node_id,
    v_ctx.active_scope_id,
    p_access_level,
    p_effect,
    p_inheritable
  );

  PERFORM portal.fn_session_security_admin_audit(
    v_ctx.session_id,
    v_ctx.user_id,
    v_ctx.active_scope_id,
    'rbac.set_role_nav_access',
    jsonb_build_object(
      'role_id', p_role_id,
      'node_id', p_node_id,
      'access_level', p_access_level::text,
      'effect', p_effect::text,
      'inheritable', p_inheritable
    )
  );
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_grant_role_nav_node(
  p_session_token text,
  p_role_id integer,
  p_node_id integer
)
RETURNS TABLE (ok boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "Meta", wf, "RBAC", public, pg_temp
AS $$
DECLARE
  v_ctx record;
BEGIN
  SELECT * INTO v_ctx
  FROM portal.fn_session_model_author_require(p_session_token, '/app/admin/navigation')
  LIMIT 1;

  PERFORM portal.sp_session_set_role_nav_access(
    p_session_token,
    p_role_id,
    p_node_id,
    'write'::portal.nav_access_level,
    'allow'::portal.access_effect,
    false
  );

  RETURN QUERY SELECT true;
END;
$$;

-- ── 6. Meta Class Delete Policy + Object Soft-Delete/Restore + Read/List/Update Filters ───

CREATE OR REPLACE FUNCTION portal.sp_session_meta_class_set_delete_policy(
  p_session_token text,
  p_class_name text,
  p_policy portal.meta_delete_policy
)
RETURNS TABLE (
  class_id integer,
  class_name text,
  own_delete_policy portal.meta_delete_policy,
  effective_delete_policy portal.meta_delete_policy
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "Meta", "RBAC", pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_ctx record;
  v_class_id integer;
  v_name text := btrim(COALESCE(p_class_name, ''));
BEGIN
  IF p_policy IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS400', 'delete policy is required');
  END IF;

  SELECT * INTO v_ctx
  FROM portal.fn_meta_editor_require(p_session_token, '/app/meta/classes', v_name)
  LIMIT 1;

  v_class_id := portal.fn_meta_editor_class_id(v_name);

  UPDATE "Meta"."Classes" c
  SET "DeletePolicy" = p_policy
  WHERE c."ID" = v_class_id;

  PERFORM portal.fn_record_editor_audit(
    v_ctx.session_id,
    v_ctx.user_id,
    v_ctx.active_scope_id,
    'meta_class',
    'set_delete_policy',
    v_name,
    jsonb_build_object('delete_policy', p_policy::text)
  );

  RETURN QUERY
  SELECT
    c."ID",
    c."Name"::text,
    c."DeletePolicy",
    "Meta".fn_class_effective_delete_policy(c."ID")
  FROM "Meta"."Classes" c
  WHERE c."ID" = v_class_id;
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_meta_obj_delete(
  p_session_token text,
  p_obj_id integer,
  p_reason text DEFAULT NULL
)
RETURNS TABLE (
  obj_id integer,
  applied_policy portal.meta_delete_policy,
  status portal.meta_object_status
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "Meta", wf, "RBAC", public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_ctx record;
  v_class_id integer;
  v_class_name text;
  v_cur_status portal.meta_object_status;
  v_pol portal.meta_delete_policy;
  v_clean_reason text := NULLIF(btrim(COALESCE(p_reason, '')), '');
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
    v_ctx.user_id, v_ctx.active_scope_id, p_obj_id, 'delete', v_ctx.session_id
  );

  SELECT o."ClassID", c."Name"::text, o."Status"
  INTO v_class_id, v_class_name, v_cur_status
  FROM "Meta"."Objs" o
  JOIN "Meta"."Classes" c ON c."ID" = o."ClassID"
  WHERE o."ID" = p_obj_id
  FOR UPDATE OF o;

  IF v_class_id IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS404', format('object %s not found', p_obj_id));
  END IF;

  IF v_cur_status = 'deleted'::portal.meta_object_status THEN
    PERFORM portal.fn_semantic_raise('GS409', format('object %s is already deleted', p_obj_id));
  END IF;

  IF to_regprocedure('portal.fn_signature_exists_for_target(text,text)') IS NOT NULL
     AND portal.fn_signature_exists_for_target('meta.object', p_obj_id::text) THEN
    PERFORM portal.fn_semantic_raise('GS409', 'electronically signed object cannot be deleted');
  END IF;

  PERFORM set_config('goliath.actor_user_id', v_ctx.user_id::text, true);
  PERFORM set_config('goliath.actor_session_id', v_ctx.session_id::text, true);

  v_pol := "Meta".fn_class_effective_delete_policy(v_class_id);

  IF v_pol = 'no_delete'::portal.meta_delete_policy THEN
    PERFORM portal.fn_semantic_raise(
      'GS409',
      format('class %s delete policy is no_delete; object %s cannot be deleted', v_class_name, p_obj_id)
    );
  ELSIF v_pol = 'soft_delete'::portal.meta_delete_policy THEN
    UPDATE "Meta"."Objs" o
    SET "Status" = 'deleted'::portal.meta_object_status,
        "DeletedAtUtc" = now(),
        "DeletedByUserID" = v_ctx.user_id,
        "DeleteReason" = v_clean_reason
    WHERE o."ID" = p_obj_id;
  ELSE
    DELETE FROM portal."ScopedMetaObjects" sm WHERE sm."ObjID" = p_obj_id;
    DELETE FROM "Meta"."Links" l WHERE l."ObjID1" = p_obj_id OR l."ObjID2" = p_obj_id;
    DELETE FROM "Meta"."ObjValues" ov WHERE ov."ObjID" = p_obj_id;
    DELETE FROM "Meta"."Objs" o WHERE o."ID" = p_obj_id;
  END IF;

  IF to_regprocedure('portal.fn_access_audit_append(integer,integer,integer,integer,text,integer[],text,text)') IS NOT NULL THEN
    PERFORM portal.fn_access_audit_append(
      v_ctx.user_id,
      v_ctx.session_id,
      v_ctx.active_scope_id,
      v_class_id,
      v_class_name,
      ARRAY[p_obj_id],
      'meta.obj.delete',
      v_pol::text
    );
  END IF;

  RETURN QUERY SELECT p_obj_id, v_pol, 'deleted'::portal.meta_object_status;
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_meta_obj_restore(
  p_session_token text,
  p_obj_id integer,
  p_reason text DEFAULT NULL
)
RETURNS TABLE (
  obj_id integer,
  status portal.meta_object_status
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "Meta", wf, "RBAC", public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_ctx record;
  v_class_id integer;
  v_class_name text;
  v_cur_status portal.meta_object_status;
  v_clean_reason text := NULLIF(btrim(COALESCE(p_reason, '')), '');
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
    v_ctx.user_id, v_ctx.active_scope_id, p_obj_id, 'delete', v_ctx.session_id
  );

  SELECT o."ClassID", c."Name"::text, o."Status"
  INTO v_class_id, v_class_name, v_cur_status
  FROM "Meta"."Objs" o
  JOIN "Meta"."Classes" c ON c."ID" = o."ClassID"
  WHERE o."ID" = p_obj_id
  FOR UPDATE OF o;

  IF v_class_id IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS404', format('object %s not found', p_obj_id));
  END IF;

  IF v_cur_status <> 'deleted'::portal.meta_object_status THEN
    PERFORM portal.fn_semantic_raise('GS409', format('object %s is not deleted (status: %s)', p_obj_id, v_cur_status::text));
  END IF;

  PERFORM set_config('goliath.actor_user_id', v_ctx.user_id::text, true);
  PERFORM set_config('goliath.actor_session_id', v_ctx.session_id::text, true);

  UPDATE "Meta"."Objs" o
  SET "Status" = 'active'::portal.meta_object_status,
      "DeletedAtUtc" = NULL,
      "DeletedByUserID" = NULL,
      "DeleteReason" = v_clean_reason
  WHERE o."ID" = p_obj_id;

  IF to_regprocedure('portal.fn_access_audit_append(integer,integer,integer,integer,text,integer[],text,text)') IS NOT NULL THEN
    PERFORM portal.fn_access_audit_append(
      v_ctx.user_id,
      v_ctx.session_id,
      v_ctx.active_scope_id,
      v_class_id,
      v_class_name,
      ARRAY[p_obj_id],
      'meta.obj.restore',
      NULL
    );
  END IF;

  RETURN QUERY SELECT p_obj_id, 'active'::portal.meta_object_status;
END;
$$;

-- Drop older overloads before recreating with p_include_deleted boolean DEFAULT false.
DROP FUNCTION IF EXISTS portal.sp_session_meta_obj_get(text, integer);
DROP FUNCTION IF EXISTS portal.sp_session_meta_obj_get(text, integer, boolean);

CREATE OR REPLACE FUNCTION portal.sp_session_meta_obj_get(
  p_session_token text,
  p_obj_id integer,
  p_include_deleted boolean DEFAULT false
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
  v_status portal.meta_object_status;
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
    "Meta".fn_merged_obj_document(o."ID"),
    o."Status"
  INTO v_class_id, v_class_name, v_doc, v_status
  FROM "Meta"."Objs" o
  JOIN "Meta"."Classes" c ON c."ID" = o."ClassID"
  WHERE o."ID" = p_obj_id;

  IF v_class_id IS NULL OR (NOT COALESCE(p_include_deleted, false) AND v_status <> 'active'::portal.meta_object_status) THEN
    PERFORM portal.fn_semantic_raise('GS404', format('object %s not found', p_obj_id));
  END IF;

  IF (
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

  RETURN QUERY SELECT p_obj_id, v_class_id, v_class_name, v_doc;
END;
$$;

DROP FUNCTION IF EXISTS portal.sp_session_meta_obj_list(text, text, boolean, integer, integer);
DROP FUNCTION IF EXISTS portal.sp_session_meta_obj_list(text, text, boolean, integer, integer, boolean);

CREATE OR REPLACE FUNCTION portal.sp_session_meta_obj_list(
  p_session_token text,
  p_class_name text,
  p_include_subclasses boolean DEFAULT false,
  p_limit integer DEFAULT 50,
  p_offset integer DEFAULT 0,
  p_include_deleted boolean DEFAULT false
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
      AND (COALESCE(p_include_deleted, false) OR o."Status" = 'active'::portal.meta_object_status)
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

CREATE OR REPLACE FUNCTION portal.sp_session_meta_obj_update(
  p_session_token text,
  p_obj_id integer,
  p_document jsonb
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "Meta", wf, "RBAC", public, pg_temp
AS $$
DECLARE
  v_ctx record;
  v_class_id int;
  v_status portal.meta_object_status;
  v_doc jsonb;
  v_target_uid int;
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
    v_ctx.session_id, v_ctx.user_id, 'meta.object.write', v_ctx.active_scope_id
  ) THEN
    PERFORM portal.fn_semantic_raise('GS403', 'meta permission denied for active scope');
  END IF;
  IF NOT portal.fn_session_has_permission(
    v_ctx.session_id, v_ctx.user_id, v_ctx.active_scope_id, 'meta.schema.read'
  ) THEN
    PERFORM portal.fn_semantic_raise('GS403', 'meta permission denied');
  END IF;

  PERFORM portal.fn_session_meta_assert_obj_in_active_scope(p_obj_id, v_ctx.active_scope_id);
  PERFORM portal.fn_meta_assert_object_action(
    v_ctx.user_id, v_ctx.active_scope_id, p_obj_id, 'update', v_ctx.session_id
  );

  SELECT o."ClassID", o."Status" INTO v_class_id, v_status
  FROM "Meta"."Objs" o
  WHERE o."ID" = p_obj_id;

  IF v_status <> 'active'::portal.meta_object_status THEN
    PERFORM portal.fn_semantic_raise('GS409', 'cannot update deleted or archived object; restore it first');
  END IF;

  v_target_uid := NULLIF((p_document->>'LegacyUserId')::int, 0);
  PERFORM portal.fn_security_meta_gate_mutation(p_session_token, v_class_id, v_target_uid);

  v_doc := portal.fn_session_meta_strip_tenancy_keys(p_document);
  PERFORM "Meta".sp_obj_update(p_obj_id, COALESCE(v_doc, '{}'::jsonb));
END;
$$;

-- Exclude soft-deleted objects from active tree views unless physically purged.
CREATE OR REPLACE FUNCTION portal.fn_meta_tree_members(p_class_id integer, p_scope_id integer)
RETURNS TABLE (obj_id integer)
LANGUAGE sql
STABLE
SET search_path = portal, "Meta", pg_temp
AS $$
  SELECT o."ID"
  FROM "Meta"."Objs" o
  JOIN "Meta"."ClassClosure" cc ON cc."DescendantID" = o."ClassID" AND cc."AncestorID" = p_class_id
  WHERE o."Status" = 'active'::portal.meta_object_status
    AND (
      EXISTS (SELECT 1 FROM portal."ScopedMetaObjects" s WHERE s."ObjID" = o."ID" AND s."ScopeID" = p_scope_id)
      OR NOT EXISTS (SELECT 1 FROM portal."ScopedMetaObjects" s WHERE s."ObjID" = o."ID")
    );
$$;

-- Fix inherited MetaLinks on subclasses in tree child-type resolution.
CREATE OR REPLACE FUNCTION portal.fn_meta_tree_allowed_child_classes(p_parent_class_id integer)
RETURNS TABLE (
  class_id integer,
  link_name text,
  branch_kind text,
  min_card integer,
  max_card integer
)
LANGUAGE sql
STABLE
SET search_path = portal, "Meta", pg_temp
AS $$
  SELECT DISTINCT
    cc_tgt."DescendantID",
    ml."Name"::text,
    ml.branch_kind::text,
    ml."MinCard",
    ml."MaxCard"
  FROM "Meta"."ClassClosure" cc_src
  JOIN "Meta"."MetaLinks" ml ON ml."ClassID" = cc_src."AncestorID"
  JOIN "Meta"."ClassClosure" cc_tgt ON cc_tgt."AncestorID" = ml."TargetClassID"
  WHERE cc_src."DescendantID" = p_parent_class_id
    AND ml."IsHierarchical"
    AND (ml."MaxCard" IS NULL OR ml."MaxCard" > 0);
$$;

-- ── 7. Session-gated Meta Instance Links CRUD ───────────────────────────────────────────

CREATE OR REPLACE FUNCTION portal.sp_session_meta_link_list(
  p_session_token text,
  p_obj_id integer
)
RETURNS TABLE (
  link_id integer,
  meta_link_id integer,
  link_name text,
  obj_id1 integer,
  obj_id2 integer,
  target_class_name text,
  target_status portal.meta_object_status
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = portal, "Meta", "RBAC", pg_temp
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
    PERFORM portal.fn_semantic_raise('GS403', 'active scope required for meta instance access');
  END IF;
  IF NOT portal.fn_session_has_active_role_selected(v_ctx.session_id) THEN
    PERFORM portal.fn_semantic_raise('GS403', 'portal active role required');
  END IF;

  PERFORM portal.fn_session_meta_assert_obj_in_active_scope(p_obj_id, v_ctx.active_scope_id);
  PERFORM portal.fn_meta_assert_object_action(
    v_ctx.user_id, v_ctx.active_scope_id, p_obj_id, 'read', v_ctx.session_id
  );

  RETURN QUERY
  SELECT
    l."ID"::integer,
    l."MetaLinkID"::integer,
    COALESCE(ml."Name", l."Name")::text,
    l."ObjID1"::integer,
    l."ObjID2"::integer,
    tc."Name"::text,
    tobj."Status"
  FROM "Meta"."Links" l
  JOIN "Meta"."MetaLinks" ml ON ml."ID" = l."MetaLinkID"
  JOIN "Meta"."Objs" tobj ON tobj."ID" = l."ObjID2"
  JOIN "Meta"."Classes" tc ON tc."ID" = tobj."ClassID"
  WHERE l."ObjID1" = p_obj_id
    AND tobj."Status" = 'active'::portal.meta_object_status
    AND EXISTS (
      SELECT 1
      FROM portal."ScopedMetaObjects" sm
      WHERE sm."ObjID" = tobj."ID" AND sm."ScopeID" = v_ctx.active_scope_id
    )
    AND portal.fn_meta_effective_object_action(
      v_ctx.user_id, v_ctx.active_scope_id, tobj."ID", 'read', v_ctx.session_id
    )
  ORDER BY l."ID";
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_meta_link_create(
  p_session_token text,
  p_obj_id1 integer,
  p_meta_link_id integer,
  p_obj_id2 integer
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "Meta", "RBAC", pg_temp
AS $$
DECLARE
  v_ctx record;
  v_src_class integer;
  v_src_status portal.meta_object_status;
  v_tgt_class integer;
  v_tgt_status portal.meta_object_status;
  v_ml "Meta"."MetaLinks"%ROWTYPE;
  v_link_type smallint;
  v_link_type_name text;
  v_count integer;
  v_link_id integer;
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

  PERFORM portal.fn_session_meta_assert_obj_in_active_scope(p_obj_id1, v_ctx.active_scope_id);
  PERFORM portal.fn_session_meta_assert_obj_in_active_scope(p_obj_id2, v_ctx.active_scope_id);
  PERFORM portal.fn_meta_assert_object_action(
    v_ctx.user_id, v_ctx.active_scope_id, p_obj_id1, 'update', v_ctx.session_id
  );
  PERFORM portal.fn_meta_assert_object_action(
    v_ctx.user_id, v_ctx.active_scope_id, p_obj_id2, 'read', v_ctx.session_id
  );

  SELECT o."ClassID", o."Status" INTO v_src_class, v_src_status
  FROM "Meta"."Objs" o WHERE o."ID" = p_obj_id1;
  SELECT o."ClassID", o."Status" INTO v_tgt_class, v_tgt_status
  FROM "Meta"."Objs" o WHERE o."ID" = p_obj_id2;

  IF v_src_status <> 'active'::portal.meta_object_status
     OR v_tgt_status <> 'active'::portal.meta_object_status THEN
    PERFORM portal.fn_semantic_raise('GS409', 'cannot link deleted or archived objects');
  END IF;

  SELECT * INTO v_ml FROM "Meta"."MetaLinks" ml WHERE ml."ID" = p_meta_link_id;
  IF NOT FOUND THEN
    PERFORM portal.fn_semantic_raise('GS404', format('MetaLink %s not found', p_meta_link_id));
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM "Meta"."ClassClosure" cc_src
    JOIN "Meta"."ClassClosure" cc_tgt ON cc_tgt."AncestorID" = v_ml."TargetClassID"
    WHERE cc_src."DescendantID" = v_src_class
      AND cc_src."AncestorID" = v_ml."ClassID"
      AND cc_tgt."DescendantID" = v_tgt_class
  ) THEN
    PERFORM portal.fn_semantic_raise('GS409', 'objects do not match MetaLink source/target class hierarchy');
  END IF;

  IF v_ml."MaxCard" IS NOT NULL THEN
    SELECT count(*) INTO v_count
    FROM "Meta"."Links" l
    WHERE l."MetaLinkID" = p_meta_link_id
      AND l."ObjID1" = p_obj_id1;
    IF v_count >= v_ml."MaxCard" THEN
      PERFORM portal.fn_semantic_raise('GS409', format('MaxCard %s exceeded for MetaLink %s', v_ml."MaxCard", v_ml."Name"));
    END IF;
  END IF;

  v_link_type_name := CASE WHEN v_ml."IsHierarchical" THEN 'meta.TreeHierarchy' ELSE 'meta.Association' END;
  SELECT lt."ID" INTO v_link_type
  FROM "Meta"."LinkTypes" lt
  WHERE lt."Name" = v_link_type_name
  LIMIT 1;
  IF v_link_type IS NULL THEN
    INSERT INTO "Meta"."LinkTypes" ("Name")
    VALUES (v_link_type_name)
    RETURNING "ID" INTO v_link_type;
  END IF;

  PERFORM set_config('goliath.actor_user_id', v_ctx.user_id::text, true);
  PERFORM set_config('goliath.actor_session_id', v_ctx.session_id::text, true);

  INSERT INTO "Meta"."Links" (
    "Name", "ClassID1", "ClassID2", "LinkTypeID", "MetaLinkID", "ObjID1", "ObjID2"
  )
  VALUES (
    v_ml."Name",
    v_src_class,
    v_tgt_class,
    v_link_type,
    p_meta_link_id,
    p_obj_id1,
    p_obj_id2
  )
  RETURNING "ID" INTO v_link_id;

  RETURN v_link_id;
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_meta_link_delete(
  p_session_token text,
  p_link_id integer
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "Meta", "RBAC", pg_temp
AS $$
DECLARE
  v_ctx record;
  v_obj1 integer;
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

  SELECT l."ObjID1" INTO v_obj1
  FROM "Meta"."Links" l
  WHERE l."ID" = p_link_id AND l."ObjID1" IS NOT NULL;
  IF v_obj1 IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS404', format('instance link %s not found', p_link_id));
  END IF;

  PERFORM portal.fn_session_meta_assert_obj_in_active_scope(v_obj1, v_ctx.active_scope_id);
  PERFORM portal.fn_meta_assert_object_action(
    v_ctx.user_id, v_ctx.active_scope_id, v_obj1, 'update', v_ctx.session_id
  );

  PERFORM set_config('goliath.actor_user_id', v_ctx.user_id::text, true);
  PERFORM set_config('goliath.actor_session_id', v_ctx.session_id::text, true);

  DELETE FROM "Meta"."Links" l
  WHERE l."ID" = p_link_id AND l."ObjID1" IS NOT NULL;
END;
$$;

COMMIT;
