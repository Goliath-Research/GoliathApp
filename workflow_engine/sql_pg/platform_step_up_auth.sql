/*
  W7 — Step-up authentication for sensitive Meta class methods.

  Adds RequiresStepUp and StepUpMaxAgeSeconds to "Meta"."Methods", enforces
  recent/MFA-verified authentication (GS428 on failure), records completed
  step-up events in portal.session_active_role_audit, and provides
  portal.sp_session_record_step_up and portal.sp_session_assert_method_step_up.

  Idempotent: safe to re-run with apply_schema.sh.
*/

BEGIN;

ALTER TABLE "Meta"."Methods"
  ADD COLUMN IF NOT EXISTS "RequiresStepUp" boolean NOT NULL DEFAULT false;

ALTER TABLE "Meta"."Methods"
  ADD COLUMN IF NOT EXISTS "StepUpMaxAgeSeconds" integer NULL;

DO $method_stepup_ck$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'CK_Meta_Methods_StepUpMaxAge'
  ) THEN
    ALTER TABLE "Meta"."Methods"
      ADD CONSTRAINT "CK_Meta_Methods_StepUpMaxAge"
      CHECK ("StepUpMaxAgeSeconds" IS NULL OR "StepUpMaxAgeSeconds" > 0);
  END IF;
END
$method_stepup_ck$;

INSERT INTO cfg.portal_auth_defaults (key, value_json)
VALUES ('portal_step_up_max_age_seconds', '300'::jsonb)
ON CONFLICT (key) DO NOTHING;

CREATE OR REPLACE FUNCTION portal.fn_session_assert_step_up(
  p_session_id integer,
  p_max_age_seconds integer DEFAULT NULL,
  p_require_mfa boolean DEFAULT true
)
RETURNS void
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = portal, "RBAC", cfg, pg_temp
AS $$
DECLARE
  v_sess record;
  v_idp_mode text := 'none';
  v_window int;
  v_now timestamptz := now();
BEGIN
  SELECT
    s."ID",
    s."AuthenticatedAtUtc",
    s."IdpAuthTimeUtc",
    COALESCE(s."MfaVerified", false) AS mfa_verified,
    COALESCE(s."AssuranceMode", 'none') AS assurance_mode,
    s."AuthProviderID"
  INTO v_sess
  FROM "RBAC"."Sessions" s
  WHERE s."ID" = p_session_id;

  IF NOT FOUND THEN
    PERFORM portal.fn_semantic_raise('GS401', 'session denied');
  END IF;

  v_window := COALESCE(
    NULLIF(p_max_age_seconds, 0),
    cfg.fn_portal_auth_int(
      'portal_step_up_max_age_seconds',
      cfg.fn_portal_auth_int('portal_signature_reauth_seconds', 300)
    )
  );
  IF v_window <= 0 THEN
    v_window := 300;
  END IF;

  IF v_sess."AuthenticatedAtUtc" IS NULL
     OR v_sess."AuthenticatedAtUtc" < v_now - make_interval(secs => v_window) THEN
    PERFORM portal.fn_semantic_raise('GS428', 'step_up_required: recent authentication required');
  END IF;

  IF v_sess."IdpAuthTimeUtc" IS NOT NULL
     AND v_sess."IdpAuthTimeUtc" < v_now - make_interval(secs => v_window) THEN
    PERFORM portal.fn_semantic_raise('GS428', 'step_up_required: identity provider auth_time expired');
  END IF;

  IF v_sess."AuthProviderID" IS NOT NULL THEN
    SELECT ip."AssuranceMode"
    INTO v_idp_mode
    FROM "RBAC"."IdentityProviders" ip
    WHERE ip."ProviderID" = v_sess."AuthProviderID";
    v_idp_mode := COALESCE(v_idp_mode, 'none');
  END IF;

  IF COALESCE(p_require_mfa, true) AND v_idp_mode <> 'none' AND NOT v_sess.mfa_verified THEN
    PERFORM portal.fn_semantic_raise('GS428', 'step_up_required: MFA verification required');
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_record_step_up(
  p_session_token text,
  p_auth_amr text[] DEFAULT '{}',
  p_auth_acr text DEFAULT NULL,
  p_idp_auth_time_utc timestamptz DEFAULT NULL
)
RETURNS TABLE (
  session_id integer,
  authenticated_at_utc timestamptz,
  mfa_verified boolean,
  assurance_mode text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "RBAC", cfg, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_ctx record;
  v_provider_id int;
  v_eval record;
  v_amr text[];
  v_now timestamptz := now();
  v_mfa boolean := false;
  v_mode text := 'none';
  v_active_role int;
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_resolve(p_session_token) LIMIT 1;
  IF v_ctx.session_id IS NULL OR COALESCE(v_ctx.revoked, false) THEN
    PERFORM portal.fn_semantic_raise('GS401', 'session denied');
  END IF;

  SELECT s."AuthProviderID"
  INTO v_provider_id
  FROM "RBAC"."Sessions" s
  WHERE s."ID" = v_ctx.session_id;

  SELECT COALESCE(array_agg(btrim(x)), '{}')
  INTO v_amr
  FROM unnest(COALESCE(p_auth_amr, '{}')) AS x
  WHERE NULLIF(btrim(x), '') IS NOT NULL;

  IF v_provider_id IS NOT NULL THEN
    SELECT *
    INTO v_eval
    FROM portal.fn_evaluate_idp_assurance(
      v_provider_id,
      v_amr,
      p_auth_acr,
      COALESCE(p_idp_auth_time_utc, v_now),
      v_now
    )
    LIMIT 1;
    IF NOT COALESCE(v_eval.accepted, false) THEN
      PERFORM portal.fn_semantic_raise(
        'GS403',
        'step_up_failed: ' || COALESCE(v_eval.failure_reason, 'MFA claims rejected')
      );
    END IF;
    v_mfa := COALESCE(v_eval.mfa_verified, false);
    v_mode := COALESCE(v_eval.assurance_mode, 'none');
  ELSE
    v_mfa := v_amr && ARRAY['mfa', 'hwk', 'otp', 'sms', 'swk', 'webauthn']::text[];
  END IF;

  UPDATE "RBAC"."Sessions"
  SET "AuthenticatedAtUtc" = v_now,
      "AuthAmr" = v_amr,
      "AuthAcr" = NULLIF(btrim(COALESCE(p_auth_acr, '')), ''),
      "IdpAuthTimeUtc" = COALESCE(p_idp_auth_time_utc, v_now),
      "AssuranceMode" = v_mode,
      "MfaVerified" = v_mfa
  WHERE "ID" = v_ctx.session_id;

  v_active_role := portal.fn_session_active_role_id(v_ctx.session_id);
  PERFORM portal.fn_session_audit_active_role(
    v_ctx.session_id,
    v_ctx.user_id,
    v_ctx.active_scope_id,
    v_active_role,
    v_active_role,
    'step_up.completed'
  );

  RETURN QUERY SELECT v_ctx.session_id, v_now, v_mfa, v_mode;
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_assert_method_step_up(
  p_session_token text,
  p_class_name text,
  p_method_name text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "Meta", "RBAC", cfg, pg_temp
AS $$
DECLARE
  v_ctx record;
  v_class_id int;
  v_method record;
  v_active_role int;
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_resolve(p_session_token) LIMIT 1;
  IF v_ctx.session_id IS NULL OR COALESCE(v_ctx.revoked, false) THEN
    PERFORM portal.fn_semantic_raise('GS401', 'session denied');
  END IF;

  SELECT c."ID"
  INTO v_class_id
  FROM "Meta"."Classes" c
  WHERE c."Name" = btrim(COALESCE(p_class_name, ''))
  LIMIT 1;
  IF v_class_id IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS404', 'meta class not found');
  END IF;

  SELECT m."ID", m."RequiresStepUp", m."StepUpMaxAgeSeconds"
  INTO v_method
  FROM "Meta"."ClassClosure" cc
  JOIN "Meta"."Methods" m ON m."ClassID" = cc."AncestorID"
  WHERE cc."DescendantID" = v_class_id
    AND m."Name" = btrim(COALESCE(p_method_name, ''))
  ORDER BY cc."Depth" DESC
  LIMIT 1;

  IF NOT FOUND THEN
    PERFORM portal.fn_semantic_raise('GS404', 'meta method not found');
  END IF;

  IF COALESCE(v_method."RequiresStepUp", false) THEN
    PERFORM portal.fn_session_assert_step_up(
      v_ctx.session_id,
      v_method."StepUpMaxAgeSeconds",
      true
    );
    v_active_role := portal.fn_session_active_role_id(v_ctx.session_id);
    PERFORM portal.fn_session_audit_active_role(
      v_ctx.session_id,
      v_ctx.user_id,
      v_ctx.active_scope_id,
      v_active_role,
      v_active_role,
      format('method.step_up.verified:%s.%s', p_class_name, p_method_name)
    );
  END IF;

  RETURN true;
END;
$$;

-- Flag sensitive platform methods for step-up authentication when declared.
DO $seed_step_up_methods$
DECLARE
  v_role_grant_class int;
  v_retention_class int;
BEGIN
  SELECT c."ID" INTO v_role_grant_class FROM "Meta"."Classes" c WHERE c."Name" = 'platform/RoleGrant' LIMIT 1;
  IF v_role_grant_class IS NOT NULL THEN
    INSERT INTO "Meta"."Methods" ("ClassID", "Name", "Description", "ImplKind", "ImplRef", "IsAbstract", "RequiresStepUp", "StepUpMaxAgeSeconds")
    SELECT v_role_grant_class, 'Grant', 'Grant role assignment (step-up required)', 'sql', 'portal.sp_session_grant_user_role_admin', false, true, 300
    WHERE NOT EXISTS (
      SELECT 1 FROM "Meta"."Methods" m WHERE m."ClassID" = v_role_grant_class AND m."Name" = 'Grant'
    );

    UPDATE "Meta"."Methods"
    SET "RequiresStepUp" = true,
        "StepUpMaxAgeSeconds" = COALESCE("StepUpMaxAgeSeconds", 300)
    WHERE "ClassID" = v_role_grant_class
      AND "Name" = 'Grant'
      AND NOT "RequiresStepUp";
  END IF;

  SELECT c."ID" INTO v_retention_class FROM "Meta"."Classes" c WHERE c."Name" = 'platform/RetentionPolicy' LIMIT 1;
  IF v_retention_class IS NOT NULL THEN
    UPDATE "Meta"."Methods"
    SET "RequiresStepUp" = true,
        "StepUpMaxAgeSeconds" = COALESCE("StepUpMaxAgeSeconds", 300)
    WHERE "ClassID" = v_retention_class
      AND "Name" IN ('PurgeExpiredRuns', 'PurgeExpiredObjects', 'ShredSubject')
      AND NOT "RequiresStepUp";
  END IF;
END
$seed_step_up_methods$;

COMMIT;
