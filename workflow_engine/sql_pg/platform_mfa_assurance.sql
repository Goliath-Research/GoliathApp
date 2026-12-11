/*
  W6 — Identity-provider MFA assurance policy and claim enforcement.

  Adds assurance metadata columns to "RBAC"."IdentityProviders" and "RBAC"."Sessions",
  models platform/IdentityProvider in Meta, enforces claims/recency in
  portal.sp_session_open_for_scope_identity, and audits policy changes in
  portal.security_admin_audit.

  Idempotent: safe to re-run with apply_schema.sh. UTC timestamps only.
*/

BEGIN;

INSERT INTO wf.data_type (name, version, status, kind, schema_json, content_hash)
SELECT v.name, '1.0', 'published', v.kind, v.schema_json, md5(v.schema_json::text)
FROM (VALUES
  ('platform/security/TextList', 'array', '{"type":"array","items":{"type":"string"}}'::jsonb)
) AS v(name, kind, schema_json)
WHERE NOT EXISTS (
  SELECT 1 FROM wf.data_type t WHERE t.name = v.name AND t.version = '1.0'
);

ALTER TABLE "RBAC"."IdentityProviders"
  ADD COLUMN IF NOT EXISTS "RequiredAmr" text[] NOT NULL DEFAULT '{}';

ALTER TABLE "RBAC"."IdentityProviders"
  ADD COLUMN IF NOT EXISTS "RequiredAcr" text[] NOT NULL DEFAULT '{}';

ALTER TABLE "RBAC"."IdentityProviders"
  ADD COLUMN IF NOT EXISTS "MaxAuthAgeSeconds" integer NULL;

ALTER TABLE "RBAC"."IdentityProviders"
  ADD COLUMN IF NOT EXISTS "AssuranceMode" varchar(32) NOT NULL DEFAULT 'none';

DO $idp_constraints$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'CK_RBAC_IdentityProviders_AssuranceMode'
  ) THEN
    ALTER TABLE "RBAC"."IdentityProviders"
      ADD CONSTRAINT "CK_RBAC_IdentityProviders_AssuranceMode"
      CHECK ("AssuranceMode" IN ('token_claims', 'idp_policy_attested', 'none'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'CK_RBAC_IdentityProviders_MaxAuthAge'
  ) THEN
    ALTER TABLE "RBAC"."IdentityProviders"
      ADD CONSTRAINT "CK_RBAC_IdentityProviders_MaxAuthAge"
      CHECK ("MaxAuthAgeSeconds" IS NULL OR "MaxAuthAgeSeconds" > 0);
  END IF;
END
$idp_constraints$;

ALTER TABLE "RBAC"."Sessions"
  ADD COLUMN IF NOT EXISTS "AuthAmr" text[] NOT NULL DEFAULT '{}';

ALTER TABLE "RBAC"."Sessions"
  ADD COLUMN IF NOT EXISTS "AuthAcr" text NULL;

ALTER TABLE "RBAC"."Sessions"
  ADD COLUMN IF NOT EXISTS "IdpAuthTimeUtc" timestamptz NULL;

ALTER TABLE "RBAC"."Sessions"
  ADD COLUMN IF NOT EXISTS "AssuranceMode" varchar(32) NOT NULL DEFAULT 'none';

ALTER TABLE "RBAC"."Sessions"
  ADD COLUMN IF NOT EXISTS "MfaVerified" boolean NOT NULL DEFAULT false;

DO $sess_constraints$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'CK_RBAC_Sessions_AssuranceMode'
  ) THEN
    ALTER TABLE "RBAC"."Sessions"
      ADD CONSTRAINT "CK_RBAC_Sessions_AssuranceMode"
      CHECK ("AssuranceMode" IN ('token_claims', 'idp_policy_attested', 'none'));
  END IF;
END
$sess_constraints$;

DO $idp_meta_class$
DECLARE
  v_text bigint;
  v_list bigint;
  v_bool bigint;
  v_int bigint;
  v_entity int;
  v_class int;
BEGIN
  SELECT id INTO v_text FROM wf.data_type WHERE name = 'platform/security/Text' AND version = '1.0';
  SELECT id INTO v_list FROM wf.data_type WHERE name = 'platform/security/TextList' AND version = '1.0';
  SELECT id INTO v_bool FROM wf.data_type WHERE name = 'platform/security/Boolean' AND version = '1.0';
  SELECT id INTO v_int FROM wf.data_type WHERE name = 'platform/security/Integer' AND version = '1.0';
  SELECT c."ID" INTO v_entity FROM "Meta"."Classes" c WHERE c."Name" = 'platform/Entity' LIMIT 1;

  IF v_entity IS NULL OR v_text IS NULL OR v_bool IS NULL OR v_int IS NULL THEN
    RETURN;
  END IF;

  INSERT INTO "Meta"."Classes" ("Name", "ParentID")
  SELECT 'platform/IdentityProvider', v_entity
  WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Classes" c WHERE c."Name" = 'platform/IdentityProvider');

  PERFORM "Meta".sp_backfill_all_class_hierarchies();

  SELECT c."ID" INTO v_class FROM "Meta"."Classes" c WHERE c."Name" = 'platform/IdentityProvider';
  IF v_class IS NOT NULL THEN
    INSERT INTO "Meta"."Fields" ("ClassID", "Name", "TypeID", "Required", "Description")
    SELECT v_class, f.name, f.type_id, f.req, f.descr
    FROM (VALUES
      ('Label', v_text, true, 'Display label'),
      ('ProviderName', v_text, true, 'Identity provider name'),
      ('ProviderType', v_text, true, 'Identity provider type'),
      ('Issuer', v_text, true, 'OIDC issuer URI'),
      ('AllowedDomainPattern', v_text, false, 'Optional email domain constraint'),
      ('Active', v_bool, true, 'Provider active flag'),
      ('AssuranceMode', v_text, true, 'MFA assurance mode: token_claims, idp_policy_attested, or none'),
      ('RequiredAmr', v_list, false, 'Required Authentication Methods References (e.g. mfa)'),
      ('RequiredAcr', v_list, false, 'Required Authentication Context Class References'),
      ('MaxAuthAgeSeconds', v_int, false, 'Maximum permitted OIDC auth_time age in seconds'),
      ('LegacyProviderId', v_int, true, 'RBAC IdentityProviders id')
    ) AS f(name, type_id, req, descr)
    WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Fields" x WHERE x."ClassID" = v_class AND x."Name" = f.name);
  END IF;
END
$idp_meta_class$;

SELECT portal.sp_platform_god_architect_class_acl_sync();

CREATE OR REPLACE FUNCTION portal.fn_evaluate_idp_assurance(
  p_provider_id int,
  p_amr text[] DEFAULT NULL,
  p_acr text DEFAULT NULL,
  p_auth_time_utc timestamptz DEFAULT NULL,
  p_now_utc timestamptz DEFAULT now()
)
RETURNS TABLE (
  accepted boolean,
  mfa_verified boolean,
  assurance_mode text,
  failure_reason text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = portal, "RBAC", pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_mode text;
  v_req_amr text[];
  v_req_acr text[];
  v_max_age int;
  v_amr text[];
  v_acr text := NULLIF(btrim(COALESCE(p_acr, '')), '');
  v_now timestamptz := COALESCE(p_now_utc, now());
  v_has_mfa_amr boolean := false;
BEGIN
  SELECT
    ip."AssuranceMode",
    COALESCE(ip."RequiredAmr", '{}'),
    COALESCE(ip."RequiredAcr", '{}'),
    ip."MaxAuthAgeSeconds"
  INTO v_mode, v_req_amr, v_req_acr, v_max_age
  FROM "RBAC"."IdentityProviders" ip
  WHERE ip."ProviderID" = p_provider_id;

  IF NOT FOUND THEN
    RETURN QUERY SELECT false, false, 'none'::text, 'identity provider not found'::text;
    RETURN;
  END IF;

  SELECT COALESCE(array_agg(btrim(x)), '{}')
  INTO v_amr
  FROM unnest(COALESCE(p_amr, '{}')) AS x
  WHERE NULLIF(btrim(x), '') IS NOT NULL;

  v_has_mfa_amr := v_amr && ARRAY['mfa', 'hwk', 'otp', 'sms', 'swk', 'webauthn']::text[];

  IF v_max_age IS NOT NULL AND v_max_age > 0 AND v_mode <> 'none' THEN
    IF p_auth_time_utc IS NULL THEN
      RETURN QUERY SELECT false, false, v_mode, 'id_token missing auth_time required by MaxAuthAgeSeconds'::text;
      RETURN;
    END IF;
    IF p_auth_time_utc < v_now - make_interval(secs => v_max_age) THEN
      RETURN QUERY SELECT false, false, v_mode, 'id_token auth_time exceeds MaxAuthAgeSeconds'::text;
      RETURN;
    END IF;
  END IF;

  IF v_mode = 'none' THEN
    RETURN QUERY SELECT true, v_has_mfa_amr, 'none'::text, NULL::text;
    RETURN;
  END IF;

  IF v_mode = 'idp_policy_attested' THEN
    RETURN QUERY SELECT true, true, 'idp_policy_attested'::text, NULL::text;
    RETURN;
  END IF;

  IF v_mode = 'token_claims' THEN
    IF cardinality(v_req_amr) > 0 THEN
      IF NOT (v_amr && v_req_amr) THEN
        RETURN QUERY SELECT false, false, 'token_claims'::text, 'id_token missing required amr claim'::text;
        RETURN;
      END IF;
    ELSIF cardinality(v_req_acr) = 0 THEN
      IF NOT v_has_mfa_amr THEN
        RETURN QUERY SELECT false, false, 'token_claims'::text, 'id_token missing MFA amr claim'::text;
        RETURN;
      END IF;
    END IF;

    IF cardinality(v_req_acr) > 0 THEN
      IF v_acr IS NULL OR NOT (v_acr = ANY (v_req_acr)) THEN
        RETURN QUERY SELECT false, false, 'token_claims'::text, 'id_token missing required acr claim'::text;
        RETURN;
      END IF;
    END IF;

    RETURN QUERY SELECT true, true, 'token_claims'::text, NULL::text;
    RETURN;
  END IF;

  RETURN QUERY SELECT false, false, COALESCE(v_mode, 'none'), 'unsupported assurance mode'::text;
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_get_scope_idp_policy(
  p_scope_id int,
  p_issuer text
)
RETURNS TABLE (
  provider_id int,
  assurance_mode text,
  required_amr text[],
  required_acr text[],
  max_auth_age_seconds int
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = portal, "RBAC", pg_temp
AS $$
#variable_conflict use_column
BEGIN
  RETURN QUERY
  SELECT
    ip."ProviderID",
    ip."AssuranceMode"::text,
    COALESCE(ip."RequiredAmr", '{}'),
    COALESCE(ip."RequiredAcr", '{}'),
    ip."MaxAuthAgeSeconds"
  FROM "RBAC"."ScopeIdentityProviders" sip
  JOIN "RBAC"."IdentityProviders" ip ON ip."ProviderID" = sip."ProviderID"
  WHERE sip."ScopeID" = p_scope_id
    AND sip."Active"
    AND ip."Active"
    AND ip."Issuer" = btrim(COALESCE(p_issuer, ''))
  ORDER BY ip."ProviderID"
  LIMIT 1;
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_update_idp_assurance_policy(
  p_session_token text,
  p_provider_id int,
  p_assurance_mode text,
  p_required_amr text[] DEFAULT '{}',
  p_required_acr text[] DEFAULT '{}',
  p_max_auth_age_seconds int DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "RBAC", pg_temp
AS $$
DECLARE
  v_ctx record;
  v_mode text := lower(btrim(COALESCE(p_assurance_mode, '')));
  v_amr text[];
  v_acr text[];
  v_old jsonb;
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_security_admin_require(p_session_token, NULL) LIMIT 1;

  IF v_mode NOT IN ('token_claims', 'idp_policy_attested', 'none') THEN
    PERFORM portal.fn_semantic_raise('GS400', 'invalid assurance mode');
  END IF;

  IF p_max_auth_age_seconds IS NOT NULL AND p_max_auth_age_seconds <= 0 THEN
    PERFORM portal.fn_semantic_raise('GS400', 'max_auth_age_seconds must be positive');
  END IF;

  SELECT COALESCE(array_agg(btrim(x)), '{}')
  INTO v_amr
  FROM unnest(COALESCE(p_required_amr, '{}')) AS x
  WHERE NULLIF(btrim(x), '') IS NOT NULL;

  SELECT COALESCE(array_agg(btrim(x)), '{}')
  INTO v_acr
  FROM unnest(COALESCE(p_required_acr, '{}')) AS x
  WHERE NULLIF(btrim(x), '') IS NOT NULL;

  SELECT jsonb_build_object(
    'assurance_mode', ip."AssuranceMode",
    'required_amr', ip."RequiredAmr",
    'required_acr', ip."RequiredAcr",
    'max_auth_age_seconds', ip."MaxAuthAgeSeconds"
  )
  INTO v_old
  FROM "RBAC"."IdentityProviders" ip
  JOIN "RBAC"."ScopeIdentityProviders" sip ON sip."ProviderID" = ip."ProviderID"
  WHERE ip."ProviderID" = p_provider_id
    AND sip."ScopeID" = v_ctx.active_scope_id
  LIMIT 1;

  IF v_old IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS404', 'identity provider not found in active scope');
  END IF;

  UPDATE "RBAC"."IdentityProviders"
  SET "AssuranceMode" = v_mode,
      "RequiredAmr" = v_amr,
      "RequiredAcr" = v_acr,
      "MaxAuthAgeSeconds" = p_max_auth_age_seconds
  WHERE "ProviderID" = p_provider_id;

  PERFORM portal.fn_session_security_admin_audit(
    v_ctx.session_id,
    v_ctx.user_id,
    v_ctx.active_scope_id,
    'idp.assurance_policy.update',
    jsonb_build_object(
      'provider_id', p_provider_id,
      'before', v_old,
      'after', jsonb_build_object(
        'assurance_mode', v_mode,
        'required_amr', v_amr,
        'required_acr', v_acr,
        'max_auth_age_seconds', p_max_auth_age_seconds
      )
    )
  );
END;
$$;

DROP FUNCTION IF EXISTS portal.sp_session_open_for_scope_identity(int, text, text, text);
DROP FUNCTION IF EXISTS portal.sp_session_open_for_scope_identity(int, text, text, text, text[], text, timestamptz);

CREATE OR REPLACE FUNCTION portal.sp_session_open_for_scope_identity(
  p_scope_id int,
  p_issuer text,
  p_subject text,
  p_auth_subject_snapshot text DEFAULT NULL,
  p_auth_amr text[] DEFAULT NULL,
  p_auth_acr text DEFAULT NULL,
  p_idp_auth_time_utc timestamptz DEFAULT NULL
)
RETURNS TABLE (
  session_token text,
  session_id int,
  expires_at_utc timestamptz,
  user_id int,
  auth_provider_id int
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "RBAC", "Onboarding", cfg, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_provider_id int;
  v_user_id int;
  v_open record;
  v_eval record;
  v_amr text[];
BEGIN
  IF p_scope_id IS NULL OR p_scope_id <= 0 THEN
    PERFORM portal.fn_semantic_raise('GS403', 'scope is required for external login');
  END IF;
  IF NULLIF(btrim(p_issuer), '') IS NULL OR NULLIF(btrim(p_subject), '') IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS403', 'issuer and subject are required');
  END IF;

  BEGIN
    SELECT r.provider_id, r.user_id
    INTO v_provider_id, v_user_id
    FROM "RBAC".spresolveuserbyscopeidentity(p_scope_id, btrim(p_issuer), btrim(p_subject)) r
    LIMIT 1;
  EXCEPTION
    WHEN OTHERS THEN
      IF SQLERRM LIKE '%Scope is not configured for the provided issuer%' THEN
        PERFORM portal.fn_semantic_raise('GS403', 'scope is not configured for the provided issuer');
      END IF;
      RAISE;
  END;

  IF v_user_id IS NULL OR v_provider_id IS NULL THEN
    PERFORM portal.sp_scope_login_provision_identity(
      p_scope_id, p_issuer, p_subject, p_auth_subject_snapshot
    );
    SELECT r.provider_id, r.user_id
    INTO v_provider_id, v_user_id
    FROM "RBAC".spresolveuserbyscopeidentity(p_scope_id, btrim(p_issuer), btrim(p_subject)) r
    LIMIT 1;
  END IF;

  IF v_user_id IS NULL OR v_provider_id IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS403', 'external identity is not linked to a user for this scope');
  END IF;

  SELECT *
  INTO v_eval
  FROM portal.fn_evaluate_idp_assurance(
    v_provider_id,
    p_auth_amr,
    p_auth_acr,
    p_idp_auth_time_utc,
    now()
  )
  LIMIT 1;

  IF NOT COALESCE(v_eval.accepted, false) THEN
    PERFORM portal.fn_semantic_raise(
      'GS403',
      'mfa_assurance_failed: ' || COALESCE(v_eval.failure_reason, 'assurance policy rejected sign-in')
    );
  END IF;

  SELECT COALESCE(array_agg(btrim(x)), '{}')
  INTO v_amr
  FROM unnest(COALESCE(p_auth_amr, '{}')) AS x
  WHERE NULLIF(btrim(x), '') IS NOT NULL;

  SELECT o.session_token, o.session_id, o.expires_at_utc
  INTO v_open
  FROM portal.sp_session_open(
    v_user_id,
    p_scope_id,
    v_provider_id,
    COALESCE(NULLIF(btrim(p_auth_subject_snapshot), ''), btrim(p_subject))
  ) o
  LIMIT 1;

  UPDATE "RBAC"."Sessions"
  SET "AuthAmr" = v_amr,
      "AuthAcr" = NULLIF(btrim(COALESCE(p_auth_acr, '')), ''),
      "IdpAuthTimeUtc" = p_idp_auth_time_utc,
      "AssuranceMode" = v_eval.assurance_mode,
      "MfaVerified" = COALESCE(v_eval.mfa_verified, false),
      "AuthenticatedAtUtc" = LEAST(now(), COALESCE(p_idp_auth_time_utc, now()))
  WHERE "ID" = v_open.session_id;

  RETURN QUERY
  SELECT v_open.session_token, v_open.session_id, v_open.expires_at_utc, v_user_id, v_provider_id;
END;
$$;

COMMIT;
